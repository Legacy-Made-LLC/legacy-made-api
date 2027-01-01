#!/usr/bin/env node
/**
 * Starts, checks and removes this checkout's development stack. Needs only
 * Docker and Node, not `npm ci`. Run it with `npm run stack -- <command>`.
 *
 * Exit codes: 0 done, 1 failed, 2 wrong usage or missing settings.
 */
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { check } from './check.mjs';
import {
  CHECK_EMAIL,
  createToken,
  DEFAULT_TEST_EMAIL,
  getOrCreateTestUser,
  requireDevKey,
  TEST_CODE,
  UsageError,
} from './helper/clerk.mjs';

const USAGE = `Usage: npm run stack -- <command> [options]

  up       Start the stack, or apply changes to a running one. Succeeds only
           once a test user can sign in, save an entry and upload a file.
             --port <n>          port on this machine (default: a free one)
             --public-url <url>  address clients use, if not http://localhost:<port>
  status   Show this checkout's stack, and every other one on this machine
  check    Repeat the test that "up" ends with
  token    Print a session token for API calls, valid for an hour
             --email <address>   sign in as another +clerk_test user
  seed     Replace a test user's plan with the sample data
             --email <address>   --tier free|individual|family|lifetime
  reset    Start over with an empty database and storage, then seed
  down     Remove the stack and everything it stored
  compose  Run any docker compose command on it, e.g. compose logs api

  --json   Print the result as JSON (up, status, check, seed, reset)`;

const TIERS = ['free', 'individual', 'family', 'lifetime'];
const STACK_DIR = fileURLToPath(new URL('.', import.meta.url));
const STATE_FILE = `${STACK_DIR}.state.json`;
const SETTINGS_FILE = `${STACK_DIR}.env`;

/** Where the API listens. It shares a network with Caddy, so Caddy can't. */
const API_PORT = '39000';

const log = (message) => console.error(message);

// ---------------------------------------------------------------------------
// Settings and state
// ---------------------------------------------------------------------------

/** Unique per checkout, so stacks side by side never share anything. */
const STACK_NAME = `lm-stack-${createHash('sha256').update(STACK_DIR).digest('hex').slice(0, 8)}`;

/**
 * What the person running the stack supplies, from stack/.env or the
 * environment. Nothing is read from the repo's own .env: a real key there must
 * not end up in a stack.
 */
function readSettings({ requireKeys = true } = {}) {
  if (existsSync(SETTINGS_FILE)) process.loadEnvFile(SETTINGS_FILE);
  const { env } = process;
  if (requireKeys && !(env.CLERK_SECRET_KEY && env.CLERK_PUBLIC_KEY)) {
    throw new UsageError(
      'Set CLERK_PUBLIC_KEY and CLERK_SECRET_KEY in stack/.env (copy stack/.env.example) or the environment',
    );
  }
  if (env.CLERK_SECRET_KEY) requireDevKey(env.CLERK_SECRET_KEY);
  return {
    CLERK_PUBLIC_KEY: env.CLERK_PUBLIC_KEY ?? '',
    CLERK_SECRET_KEY: env.CLERK_SECRET_KEY ?? '',
    RESEND_API_KEY: env.STACK_RESEND_API_KEY ?? '',
    RESEND_FROM_EMAIL: env.STACK_RESEND_FROM_EMAIL || 'stack@example.com',
    RESEND_ALLOWED_RECIPIENTS: env.STACK_RESEND_ALLOWED_RECIPIENTS ?? '',
    REVENUECAT_REST_API_KEY: env.REVENUECAT_REST_API_KEY || 'unused',
    REVENUECAT_API_BASE_URL: env.REVENUECAT_REST_API_KEY
      ? 'https://api.revenuecat.com/v1'
      : 'http://helper:4001/revenuecat',
  };
}

const readState = () =>
  existsSync(STATE_FILE)
    ? JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    : undefined;

const writeState = (state) =>
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });

function requireState() {
  const state = readState();
  if (!state) {
    throw new UsageError('No stack here yet. Start one: npm run stack -- up');
  }
  return state;
}

const secret = () => randomBytes(32).toString('base64');

const newState = () => ({
  seeded: false,
  secrets: {
    SIGNING_SECRET: `whsec_${secret()}`,
    INVITATION_TOKEN_SECRET: secret(),
    REVENUECAT_WEBHOOK_AUTH_HEADER: secret(),
    KMS_LOCAL_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 4096 })
      .privateKey.export({ format: 'der', type: 'pkcs8' })
      .toString('base64'),
  },
});

const isFree = (port) =>
  new Promise((resolve) => {
    const server = createServer()
      .once('error', () => resolve(false))
      .listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });

async function findPort() {
  for (let port = 4300; port < 4400; port++) {
    if (await isFree(port)) return port;
  }
  throw new Error('No free port from 4300 to 4399; pass --port');
}

// ---------------------------------------------------------------------------
// Docker
// ---------------------------------------------------------------------------

/**
 * Runs docker compose on this checkout's stack. Its output goes to stderr, so
 * that stdout holds only a command's result.
 * @param stdio - overrides where the output goes
 */
function compose(state, args, stdio = ['ignore', 2, 2]) {
  const result = spawnSync(
    'docker',
    ['compose', '-p', STACK_NAME, '-f', `${STACK_DIR}compose.yml`, ...args],
    {
      stdio,
      encoding: 'utf8',
      env: {
        ...process.env,
        // Removing a stack or reading its logs must work without the keys.
        ...readSettings({ requireKeys: false }),
        ...state.secrets,
        STACK_NAME,
        API_PORT,
        STACK_PORT: String(state.port),
        PUBLIC_URL: state.publicUrl,
      },
    },
  );
  if (result.error) throw result.error;
  return result;
}

function composeOrThrow(state, args) {
  const { status } = compose(state, args);
  if (status !== 0) {
    throw new Error(
      `docker compose ${args.join(' ')} failed. See the output above, or: npm run stack -- compose logs`,
    );
  }
}

/** Deletes the containers and their data. */
const removeContainers = (state) =>
  composeOrThrow(state, [
    // Named, or an interrupted migration's container would stay.
    ...['--profile', 'migrate'],
    ...['down', '--volumes', '--remove-orphans'],
  ]);

/**
 * Deletes this stack's images: the ones a rebuild replaced, or with `--all`
 * every one no container uses. Each is about 2 GB.
 */
const removeImages = (...flags) =>
  spawnSync('docker', [
    ...['image', 'prune', '--force', ...flags],
    ...['--filter', `label=com.docker.compose.project=${STACK_NAME}`],
  ]);

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** Waits for the helper to pass a new Clerk user on to the API. */
async function waitForUser(state, token) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const response = await fetch(`${state.publicUrl}/plans/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.ok) return;
    if (Date.now() > deadline) {
      throw new Error(`The test user can't sign in: ${response.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function signIn(state, email, seconds = 600) {
  const user = await getOrCreateTestUser(email);
  const token = await createToken(user.id, seconds);
  await waitForUser(state, token);
  return { user, token };
}

async function seed(state, email, tier) {
  if (!TIERS.includes(tier)) {
    throw new UsageError(`--tier must be one of ${TIERS.join(', ')}`);
  }
  const { user } = await signIn(state, email);
  composeOrThrow(state, [
    ...['exec', '-T', 'helper'],
    ...['npx', 'ts-node', '-T', 'stack/helper/seed.ts', user.id, tier],
  ]);
  return { email, tier };
}

async function runCheck(state) {
  // On the free tier, saving and uploading would hit its limits.
  await seed(state, CHECK_EMAIL, 'individual');
  const { token } = await signIn(state, CHECK_EMAIL);
  await check(state.publicUrl, token);
  return {
    url: state.publicUrl,
    emails: `${state.publicUrl}/_dev/emails`,
    testUser: { email: DEFAULT_TEST_EMAIL, code: TEST_CODE },
  };
}

/** Everything that can be wrong before a command changes something. */
function requireValid({ port, 'public-url': publicUrl }) {
  readSettings();
  if (
    port &&
    !(/^\d+$/.test(port) && port >= 1 && port <= 65535 && port !== API_PORT)
  ) {
    throw new UsageError(`--port must be from 1 to 65535, and not ${API_PORT}`);
  }
  if (publicUrl && !/^https?:\/\/[^/]+$/.test(publicUrl)) {
    throw new UsageError(
      '--public-url must look like https://host, with no path',
    );
  }
}

async function up(options) {
  requireValid(options);
  const { 'public-url': publicUrl } = options;
  const newPort = options.port && Number(options.port);
  const state = readState() ?? newState();
  const oldPort = state.port;
  if (newPort && newPort !== oldPort && !(await isFree(newPort))) {
    throw new Error(`Port ${newPort} is in use`);
  }
  state.port = newPort ?? oldPort ?? (await findPort());
  if (publicUrl) state.publicUrl = publicUrl;
  // Follow a port change, unless the address was given.
  else if (
    !state.publicUrl ||
    state.publicUrl === `http://localhost:${oldPort}`
  )
    state.publicUrl = `http://localhost:${state.port}`;
  // Saved first, so that "down" can clean up after a failed start.
  writeState(state);

  log('Starting the containers (a few minutes the first time)…');
  composeOrThrow(state, ['run', '--rm', '--build', 'migrate']);
  composeOrThrow(state, ['up', '--detach', '--wait']);
  removeImages();
  if (!state.seeded) {
    log('Adding sample data…');
    await seed(state, DEFAULT_TEST_EMAIL, 'individual');
    writeState({ ...state, seeded: true });
  }
  log('Checking sign-in, saving and file storage…');
  return runCheck(state);
}

async function reset(options) {
  const state = requireState();
  requireValid(options);
  removeContainers(state);
  writeState({ ...state, seeded: false });
  return up(options);
}

function down() {
  const state = requireState();
  removeContainers(state);
  removeImages('--all');
  rmSync(STATE_FILE);
}

/** Every stack on this machine, so forgotten ones can be found. */
function listStacks() {
  const { status, stdout, stderr, error } = spawnSync(
    'docker',
    [
      'compose',
      'ls',
      '--all',
      '--format',
      'json',
      '--filter',
      'name=lm-stack-',
    ],
    { encoding: 'utf8' },
  );
  if (status !== 0)
    throw new Error(`Can't ask Docker: ${error?.message ?? stderr}`);
  return JSON.parse(stdout).map(({ Name, Status, ConfigFiles }) => ({
    name: Name,
    status: Status.includes('running') ? 'running' : 'stopped',
    directory: ConfigFiles.replace(/\/stack\/compose\.yml$/, ''),
  }));
}

function status() {
  const state = readState();
  const stacks = listStacks();
  return {
    url: state?.publicUrl ?? null,
    status: stacks.find(({ name }) => name === STACK_NAME)?.status ?? 'none',
    others: stacks.filter(({ name }) => name !== STACK_NAME),
  };
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

/** Indented `key: value` lines. */
const format = (value, indent = '') =>
  Object.entries(value)
    .map(([key, item]) =>
      item && typeof item === 'object'
        ? `${indent}${key}:\n${format(item, `${indent}  `)}`
        : `${indent}${key}: ${item}`,
    )
    .join('\n');

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  // Passed through whole, so its options aren't mistaken for ours.
  if (command === 'compose') {
    process.exitCode = compose(requireState(), rest, 'inherit').status ?? 1;
    return;
  }

  let options;
  try {
    options = parseArgs({
      args: rest,
      options: {
        port: { type: 'string' },
        'public-url': { type: 'string' },
        email: { type: 'string', default: DEFAULT_TEST_EMAIL },
        tier: { type: 'string', default: 'individual' },
        json: { type: 'boolean', default: false },
      },
    }).values;
  } catch (error) {
    throw new UsageError(`${error.message}\n\n${USAGE}`);
  }

  const commands = {
    up: () => up(options),
    status,
    check: () => {
      readSettings();
      return runCheck(requireState());
    },
    token: async () => {
      readSettings();
      const { token } = await signIn(requireState(), options.email, 3600);
      return token;
    },
    seed: () => {
      readSettings();
      return seed(requireState(), options.email, options.tier);
    },
    reset: () => reset(options),
    down,
  };
  if (!Object.hasOwn(commands, command ?? '')) throw new UsageError(USAGE);

  const result = await commands[command]();
  if (typeof result === 'string') console.log(result);
  else if (result) {
    console.log(
      options.json ? JSON.stringify(result, null, 2) : format(result),
    );
  }
}

main().catch((error) => {
  log(error.message);
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
