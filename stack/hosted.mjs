#!/usr/bin/env node
/**
 * Runs stacks in Railway sandboxes, so that a phone or another agent can reach
 * them. Each is one virtual machine holding a copy of this checkout, where the
 * same `npm run stack` commands run. Needs the Railway CLI.
 *
 * Exit codes: 0 done, 1 failed, 2 wrong usage or missing settings.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { requireDevKey, UsageError } from './helper/clerk.mjs';

const USAGE = `Usage: npm run stack:hosted -- <command>

  up <name>    Start a stack from this checkout, or send it your latest changes.
               Restores the saved one of that name, if there is one.
                 --hours <n>  delete it after this long, 1 to 24 (default: 8).
                              Run "up" again to extend it
                 --variable <name>  use your own value of this setting, from
                              stack/.env or the environment, in this stack only.
                              Repeatable, and only as it is created or restored
  list         Show every hosted and saved stack
  run <name> <command>
               Run an "npm run stack" command there, e.g. run <name> token
  save <name>  Keep its data, and stop paying for it. "up" restores it at a new
               address
  down <name>  Delete it, and what was saved

  <name> says whose it is and what for: <owner>-<purpose>, e.g. alex-tiers`;

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SETTINGS_FILE = fileURLToPath(new URL('.env', import.meta.url));
/** Where the checkout goes in the sandbox, and the port its stack listens on. */
const REMOTE_DIR = '/srv/api';
const PORT = '4300';

/**
 * The settings a stack reads. Each comes from the Railway project's shared
 * variable of the same name, and is empty if there is none.
 */
const SETTINGS = [
  'CLERK_PUBLIC_KEY',
  'CLERK_SECRET_KEY',
  'REVENUECAT_REST_API_KEY',
  'STACK_RESEND_API_KEY',
  'STACK_RESEND_FROM_EMAIL',
  'STACK_RESEND_ALLOWED_RECIPIENTS',
];

const log = (message) => console.error(message);

/**
 * Runs the Railway CLI with the development project's token.
 * @param options.input - what to send to stdin
 * @param options.stdin - 'inherit' to pass this process's stdin on instead
 * @param options.stdout - overrides where its output goes
 * @returns its output
 */
function railway(args, { input = '', stdin = 'pipe', stdout = 'pipe' } = {}) {
  const env = {
    ...process.env,
    RAILWAY_TOKEN: process.env.STACK_RAILWAY_TOKEN,
  };
  delete env.RAILWAY_API_TOKEN;
  const result = spawnSync('railway', ['sandbox', ...args], {
    input,
    env,
    stdio: [stdin, stdout, 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error?.code === 'ENOENT') {
    throw new UsageError(
      'Install the Railway CLI: npm install -g @railway/cli',
    );
  }
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = new Error(
      `railway sandbox ${args[0]} failed. See the output above`,
    );
    // "exec" exits with the remote command's own code.
    error.exitCode = result.status;
    throw error;
  }
  return result.stdout?.toString() ?? '';
}

/** Runs a shell command in a sandbox. */
const shell = (id, command, options) =>
  railway(['exec', '--id', id, '--', command], options);

/** Runs an `npm run stack` command in a sandbox. */
const stack = (id, args, options) =>
  railway(
    ['exec', '--id', id, '--', 'node', `${REMOTE_DIR}/stack/cli.mjs`, ...args],
    options,
  );

/** Running stacks. Their name is the prefix of their address. */
const listRunning = () =>
  JSON.parse(railway(['list', '--json']))
    .filter(({ domains }) => domains.length > 0)
    .map(({ id, createdAt, domains: [{ prefix, domain }] }) => ({
      name: prefix,
      id,
      url: `https://${domain}`,
      createdAt,
    }));

const listSaved = () =>
  JSON.parse(railway(['checkpoint', 'list', '--json'])).map(
    ({ key, createdAt }) => ({ name: key, createdAt }),
  );

const findRunning = (name) =>
  listRunning().find((running) => running.name === name);
const isSaved = (name) => listSaved().some((saved) => saved.name === name);

function requireRunning(name) {
  const running = findRunning(name);
  if (!running) throw new UsageError(`No stack named ${name} is running`);
  return running;
}

async function create(name, overrides) {
  const saved = isSaved(name);
  log(saved ? 'Restoring the saved stack…' : 'Creating a sandbox…');
  const output = railway([
    ...['create', '--private-network', '--domain', `${name}:${PORT}`],
    // Short, because the timer is what keeps it.
    ...['--idle-timeout-minutes', '10'],
    ...['--variable', 'STACK_BIND=0.0.0.0'],
    ...SETTINGS.flatMap((setting) => [
      '--variable',
      `${setting}=${overrides.includes(setting) ? process.env[setting] : `\${{shared.${setting}}}`}`,
    ]),
    ...(saved ? ['--checkpoint', name] : []),
    '--json',
  ]);
  const { id } = JSON.parse(output);
  // The sandbox can be ready before its address is, and is nameless until then.
  for (let attempt = 0; attempt < 30; attempt++) {
    const running = listRunning().find((running) => running.id === id);
    if (running) return running;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  railway(['destroy', id]);
  throw new Error('Railway gave the sandbox no address. Try again');
}

/**
 * Keeps a sandbox for this long. Railway deletes one that runs no command, and
 * requests to its address don't count.
 */
function setTimer(id, hours) {
  const timer = '/run/stack-timer';
  shell(id, `[ ! -f ${timer} ] || kill "$(cat ${timer})" || true`);
  railway([
    ...['exec', '--id', id, '--detach', '--'],
    `echo $$ > ${timer}; exec sleep ${hours * 3600}`,
  ]);
}

/** Makes the sandbox's files match this checkout's, uncommitted ones included. */
function upload(id) {
  const listing = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  // An empty list would delete everything over there.
  if (listing.status !== 0) {
    throw new Error(`git failed: ${listing.error?.message ?? listing.stderr}`);
  }
  const files = listing.stdout.split('\0').filter(
    // A nested checkout is listed as a folder, whose ignored files would go too.
    (file) => file && !file.endsWith('/') && existsSync(`${ROOT}${file}`),
  );
  const archive = spawnSync(
    'tar',
    ['--create', '--gzip', '--null', '--files-from=-'],
    { cwd: ROOT, input: files.join('\0'), maxBuffer: 256 * 1024 * 1024 },
  );
  if (archive.status !== 0) throw new Error(`tar failed: ${archive.stderr}`);
  // Removes what this checkout no longer has. Then overwrites in place, because
  // a container keeps reading a replaced file's old contents.
  shell(
    id,
    `set -e
    mkdir -p ${REMOTE_DIR}; cd ${REMOTE_DIR}
    cat > /tmp/checkout.tgz
    tar --list --quoting-style=literal --file=/tmp/checkout.tgz > /tmp/files
    echo stack/.state.json >> /tmp/files
    find . -type f -printf '%P\\n' | { grep -vxFf /tmp/files || true; } |
      xargs --no-run-if-empty --delimiter='\\n' rm --
    find . -mindepth 1 -type d -empty -delete
    tar --extract --overwrite --file=/tmp/checkout.tgz`,
    { input: archive.stdout },
  );
}

async function up(name, { hours, variable: overrides }) {
  if (!(/^\d+$/.test(hours) && hours >= 1 && hours <= 24)) {
    throw new UsageError('--hours must be from 1 to 24');
  }
  if (!overrides.every((key) => SETTINGS.includes(key) && process.env[key])) {
    throw new UsageError(
      `--variable takes the name of a setting that you have set: ${SETTINGS.join(', ')}`,
    );
  }
  if (overrides.includes('CLERK_SECRET_KEY')) {
    requireDevKey(process.env.CLERK_SECRET_KEY);
  }
  const running = findRunning(name);
  if (running && overrides.length) {
    throw new UsageError(
      `${name} is already running, so its settings can't change. Leave out --variable to send your changes, or "save" it and run this again`,
    );
  }

  const { id, url } = running ?? (await create(name, overrides));
  setTimer(id, hours);
  const end = new Date(Date.now() + hours * 3_600_000).toLocaleString();
  log(
    `${name} costs money every minute until ${end}. Delete it as soon as you finish: npm run stack:hosted -- down ${name}`,
  );
  log('Copying this checkout…');
  upload(id);
  try {
    stack(id, ['up', '--port', PORT, '--public-url', url], {
      stdout: 'inherit',
    });
  } catch (error) {
    // Refused settings can't be changed in place, so don't pay to keep them.
    if (!running && error.exitCode === 2) {
      railway(['destroy', id]);
      log(`Deleted it. Check the Railway project's shared variables`);
    }
    throw error;
  }
}

function save(name) {
  const { id } = requireRunning(name);
  // Stopped first, so that the database is complete on disk.
  stack(id, ['compose', 'stop']);
  railway(['checkpoint', 'create', name, '--id', id]);
  railway(['destroy', id]);
}

function down(name) {
  const running = findRunning(name);
  const saved = isSaved(name);
  if (!running && !saved) throw new UsageError(`No stack is named ${name}`);
  if (running) railway(['destroy', running.id]);
  if (saved) railway(['checkpoint', 'delete', name]);
}

/** Refuses a token for a production environment, where a stack must never run. */
async function requireDevToken() {
  const token = process.env.STACK_RAILWAY_TOKEN;
  if (!token) {
    throw new UsageError(
      'Set STACK_RAILWAY_TOKEN in stack/.env or the environment',
    );
  }
  const response = await fetch('https://backboard.railway.com/graphql/v2', {
    method: 'POST',
    headers: {
      'Project-Access-Token': token,
      'Content-Type': 'application/json',
    },
    body: '{"query":"{ projectToken { environment { name } } }"}',
    signal: AbortSignal.timeout(10_000),
  });
  const { data } = await response.json();
  const environment = data?.projectToken?.environment.name;
  if (environment !== 'development') {
    throw new UsageError(
      environment
        ? `STACK_RAILWAY_TOKEN must belong to a "development" environment, not "${environment}"`
        : "Railway didn't accept STACK_RAILWAY_TOKEN",
    );
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (existsSync(SETTINGS_FILE)) process.loadEnvFile(SETTINGS_FILE);
  const commands = { up, save, down, run: undefined, list: undefined };
  if (!Object.hasOwn(commands, command ?? '')) throw new UsageError(USAGE);
  await requireDevToken();

  if (command === 'list') {
    console.log(
      JSON.stringify({ running: listRunning(), saved: listSaved() }, null, 2),
    );
    return;
  }

  // "run" passes the rest through whole, so its options aren't taken for ours.
  let parsed;
  try {
    parsed = parseArgs({
      args: command === 'run' ? rest.slice(0, 1) : rest,
      allowPositionals: true,
      options: {
        hours: { type: 'string', default: '8' },
        variable: { type: 'string', multiple: true, default: [] },
      },
    });
  } catch (error) {
    throw new UsageError(`${error.message}\n\n${USAGE}`);
  }
  const [name, ...extra] = parsed.positionals;
  if (
    extra.length ||
    !/^[a-z0-9]+(-[a-z0-9]+)+$/.test(name) ||
    name.length > 46
  ) {
    throw new UsageError(
      'Give one name like alex-tiers: lowercase letters, digits and hyphens, at most 46',
    );
  }
  if (command === 'run') {
    stack(requireRunning(name).id, rest.slice(1), {
      stdin: 'inherit',
      stdout: 'inherit',
    });
  } else {
    await commands[command](name, parsed.values);
  }
}

main().catch((error) => {
  log(error.message);
  process.exitCode = error.exitCode ?? (error instanceof UsageError ? 2 : 1);
});
