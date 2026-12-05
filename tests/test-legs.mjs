import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// A named leg selects these files. Until all composed legs are mandatory in the release
// command, the default selection still runs every test file.
const LEGS = new Map([
  ['--leg=comms-producer', {
    files: [
      'tests/codex-auth-registration.test.js',
      'tests/managed-claude-conversation-intent.test.js',
    ],
    verify: verifyCommsProducer,
  }],
]);

export function selectTestFiles(args, defaultFiles, exists = fs.existsSync) {
  const leg = args.find(arg => arg.startsWith('--leg'));
  if (leg && (args.length !== 1 || !LEGS.has(leg))) {
    throw new Error('NOT_RUN: choose one known test leg without file selectors');
  }
  const files = leg ? LEGS.get(leg).files : args.length ? args : defaultFiles;
  for (const file of files) {
    if (!file.endsWith('.test.js') || !exists(file)) throw new Error(`NOT_RUN: ${file} is not a test file here`);
  }
  return { leg, files };
}

export function verifyTestLeg(leg, checkouts, env) {
  if (!leg) return;
  const definition = LEGS.get(leg);
  if (!definition) throw new Error('NOT_RUN: no prerequisite check for this leg');
  return definition.verify(checkouts, env);
}

function verifyCommsProducer(checkouts, env) {
  const peer = checkouts.find(row => row.variable === 'AIFY_COMMS_REPO');
  if (peer?.source !== 'explicit') throw new Error('NOT_RUN: comms-producer needs explicit AIFY_COMMS_REPO');
  const expected = env.AIFY_TEST_COMMS_COMMIT ?? '';
  if (!/^[0-9a-f]{40}$/.test(expected)) throw new Error('NOT_RUN: comms-producer needs a full AIFY_TEST_COMMS_COMMIT');
  const interpreter = env.AIFY_COMMS_TEST_PYTHON ?? '';
  if (!path.isAbsolute(interpreter) || !fs.statSync(interpreter, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('NOT_RUN: comms-producer needs AIFY_COMMS_TEST_PYTHON as an absolute interpreter file');
  }
  const gitEnv = { ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_/i.test(key))), GIT_OPTIONAL_LOCKS: '0' };
  let actual, dirty, step = 'read the checkout root';
  try {
    const root = fs.realpathSync(peer.root);
    // The operator provided this exact source, which can be a Windows-owned path read from WSL.
    const git = (...args) => execFileSync('git', ['-c', `safe.directory=${root.split(path.sep).join('/')}`,
      '-c', 'core.fsmonitor=false', '-C', root, ...args], {
      env: gitEnv, encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (path.relative(root, fs.realpathSync(git('rev-parse', '--show-toplevel')))) throw Error('not the checkout root');
    step = 'read HEAD';
    actual = git('rev-parse', '--verify', 'HEAD');
    step = 'check checkout status';
    dirty = git('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none');
  } catch (error) {
    const detail = error.code === 'ETIMEDOUT' ? ': git timed out' : '';
    throw new Error(`NOT_RUN: comms-producer needs a readable Git checkout at AIFY_COMMS_REPO (could not ${step}${detail})`);
  }
  if (actual !== expected) throw new Error(`NOT_RUN: comms-producer expected ${expected}, found ${actual}`);
  if (dirty) throw new Error('NOT_RUN: comms-producer checkout must be clean');
  return { commsCommit: actual, interpreter };
}
