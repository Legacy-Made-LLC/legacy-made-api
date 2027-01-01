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

/** The settings a stack reads. They are copied to the sandbox's stack/.env. */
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
 * @param options.input - what to send to stdin; nothing by default, because
 *   the CLI waits for a stdin that stays open
 * @param options.stdout - overrides where its output goes
 * @returns its output
 */
function railway(args, { input = '', stdout = 'pipe' } = {}) {
  const env = {
    ...process.env,
    RAILWAY_TOKEN: process.env.STACK_RAILWAY_TOKEN,
  };
  delete env.RAILWAY_API_TOKEN;
  const result = spawnSync('railway', ['sandbox', ...args], {
    input,
    env,
    stdio: ['pipe', stdout, 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error?.code === 'ENOENT') {
    throw new UsageError(
      'Install the Railway CLI: npm install -g @railway/cli',
    );
  }
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`railway sandbox ${args[0]} failed. See the output above`);
  }
  return result.stdout?.toString() ?? '';
}

/** Runs a shell command in a sandbox. */
const shell = (id, command, options) =>
  railway(['exec', '--id', id, '--', command], options);

/** Runs an `npm run stack` command in a sandbox. */
const stack = (id, args, options) =>
  railway(
    [
      ...['exec', '--id', id, '--'],
      ...['npm', '--prefix', REMOTE_DIR, 'run', '--silent', 'stack', '--'],
      ...args,
    ],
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

function create(name) {
  const saved = isSaved(name);
  log(saved ? 'Restoring the saved stack…' : 'Creating a sandbox…');
  railway([
    ...['create', '--private-network', '--domain', `${name}:${PORT}`],
    // Short, because the timer is what keeps it.
    ...['--idle-timeout-minutes', '10', '--variable', 'STACK_BIND=0.0.0.0'],
    ...(saved ? ['--checkpoint', name] : []),
    '--json',
  ]);
  return requireRunning(name);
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
  const files = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: ROOT, encoding: 'utf8' },
  )
    .stdout.split('\0')
    .filter((file) => file && existsSync(`${ROOT}${file}`));
  const archive = spawnSync(
    'tar',
    ['--create', '--gzip', '--null', '--files-from=-'],
    { cwd: ROOT, input: files.join('\0'), maxBuffer: 256 * 1024 * 1024 },
  );
  if (archive.status !== 0) throw new Error(`tar failed: ${archive.stderr}`);
  // Overwrites in place, because a container keeps reading a replaced file's
  // old contents. Then removes what this checkout no longer has.
  shell(
    id,
    `set -e
    mkdir -p ${REMOTE_DIR}; cd ${REMOTE_DIR}
    tar --extract --gzip --overwrite --verbose > /tmp/files
    printf '%s\\n' stack/.env stack/.state.json >> /tmp/files
    find . -type f -printf '%P\\n' | { grep -vxFf /tmp/files || true; } |
      xargs --no-run-if-empty --delimiter='\\n' rm`,
    { input: archive.stdout },
  );
  const settings = SETTINGS.filter((name) => process.env[name]).map(
    (name) => `${name}="${process.env[name]}"\n`,
  );
  shell(id, `umask 077; cat > ${REMOTE_DIR}/stack/.env`, {
    input: settings.join(''),
  });
}

function up(name, { hours }) {
  if (!(/^\d+$/.test(hours) && hours >= 1 && hours <= 24)) {
    throw new UsageError('--hours must be from 1 to 24');
  }
  const { CLERK_PUBLIC_KEY, CLERK_SECRET_KEY } = process.env;
  if (!(CLERK_PUBLIC_KEY && CLERK_SECRET_KEY)) {
    throw new UsageError(
      'Set CLERK_PUBLIC_KEY and CLERK_SECRET_KEY in stack/.env or the environment',
    );
  }
  requireDevKey(CLERK_SECRET_KEY);

  const { id, url } = findRunning(name) ?? create(name);
  setTimer(id, hours);
  log('Copying this checkout…');
  upload(id);
  stack(id, ['up', '--port', PORT, '--public-url', url], { stdout: 'inherit' });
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

function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (existsSync(SETTINGS_FILE)) process.loadEnvFile(SETTINGS_FILE);
  const commands = { up, save, down, run: undefined, list: undefined };
  if (!Object.hasOwn(commands, command ?? '')) throw new UsageError(USAGE);
  if (!process.env.STACK_RAILWAY_TOKEN) {
    throw new UsageError(
      'Set STACK_RAILWAY_TOKEN in stack/.env or the environment',
    );
  }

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
      options: { hours: { type: 'string', default: '8' } },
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
    stack(requireRunning(name).id, rest.slice(1), { stdout: 'inherit' });
  } else {
    commands[command](name, parsed.values);
  }
}

try {
  main();
} catch (error) {
  log(error.message);
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
