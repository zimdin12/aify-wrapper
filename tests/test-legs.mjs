import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkoutGit } from './sibling-checkouts.mjs';

// A named leg selects these files. Until all composed legs are mandatory in the release
// command, the default selection still runs every test file.
const LEGS = new Map([
  ['--leg=comms-producer', {
    files: [
      'tests/codex-auth-registration.test.js',
      'tests/managed-claude-conversation-intent.test.js',
      'tests/hermes-reset-starts-fresh.test.js',
    ],
    verify: verifyCommsProducer,
  }],
  ['--leg=dashboard-wsl', {
    files: ['tests/wsl-facts.test.js', 'tests/wsl-turn-start.test.js'],
    verify: verifyDashboardWsl,
  }],
]);

const CORE = '--leg=core';

export function assertExactPartition(defaultFiles, groups) {
  const remaining = new Set(defaultFiles);
  if (remaining.size !== defaultFiles.length) throw new Error('NOT_RUN: duplicate default test file');
  for (const files of groups) {
    for (const file of files) {
      if (!remaining.delete(file)) throw new Error(`NOT_RUN: duplicate or unknown qualification file ${file}`);
    }
  }
  if (remaining.size) throw new Error(`NOT_RUN: unassigned qualification file ${[...remaining].join(', ')}`);
}

export function qualificationPartition(defaultFiles) {
  const named = [...LEGS].map(([leg, { files }]) => [leg, files]);
  const displaced = new Set(named.flatMap(([, files]) => files));
  const core = defaultFiles.filter(file => !displaced.has(file));
  if (!core.length) throw new Error('NOT_RUN: no core test files');
  const partition = new Map([[CORE, core], ...named]);
  assertExactPartition(defaultFiles, partition.values());
  return partition;
}

export function selectTestFiles(args, defaultFiles, exists = fs.existsSync) {
  const leg = args.find(arg => arg.startsWith('--leg'));
  if (leg && (args.length !== 1 || (leg !== CORE && !LEGS.has(leg)))) {
    throw new Error('NOT_RUN: choose one known test leg without file selectors');
  }
  const files = leg === CORE ? qualificationPartition(defaultFiles).get(CORE)
    : leg ? LEGS.get(leg).files : args.length ? args : defaultFiles;
  for (const file of files) {
    if (!file.endsWith('.test.js') || !exists(file)) throw new Error(`NOT_RUN: ${file} is not a test file here`);
  }
  return { leg, files };
}

export function verifyTestLeg(leg, checkouts, env) {
  if (!leg || leg === CORE) return;
  const definition = LEGS.get(leg);
  if (!definition) throw new Error('NOT_RUN: no prerequisite check for this leg');
  return definition.verify(checkouts, env);
}

function exactSource(checkouts, env, { label, sourceVar, commitVar, beforeGit }) {
  const peer = checkouts.find(row => row.variable === sourceVar);
  if (peer?.source !== 'explicit') throw new Error(`NOT_RUN: ${label} needs explicit ${sourceVar}`);
  const expected = env[commitVar] ?? '';
  if (!/^[0-9a-f]{40}$/.test(expected)) throw new Error(`NOT_RUN: ${label} needs a full ${commitVar}`);
  const details = beforeGit?.(peer.root);
  let actual, dirty, step = 'read the checkout root';
  try {
    const git = checkoutGit(peer.root, env);
    step = 'read HEAD';
    actual = git('rev-parse', '--verify', 'HEAD');
    step = 'check checkout status';
    dirty = git('status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none');
  } catch (error) {
    const detail = error.code === 'ETIMEDOUT' ? ': git timed out' : '';
    throw new Error(`NOT_RUN: ${label} needs a readable Git checkout at ${sourceVar} (could not ${step}${detail})`);
  }
  if (actual !== expected) throw new Error(`NOT_RUN: ${label} expected ${expected}, found ${actual}`);
  if (dirty) throw new Error(`NOT_RUN: ${label} checkout must be clean`);
  return { commit: actual, details };
}

function verifyCommsProducer(checkouts, env) {
  const { commit, details: interpreter } = exactSource(checkouts, env, {
    label: 'comms-producer', sourceVar: 'AIFY_COMMS_REPO', commitVar: 'AIFY_TEST_COMMS_COMMIT',
    beforeGit: () => {
      const interpreter = env.AIFY_COMMS_TEST_PYTHON ?? '';
      if (!path.isAbsolute(interpreter) || !fs.statSync(interpreter, { throwIfNoEntry: false })?.isFile()) {
        throw new Error('NOT_RUN: comms-producer needs AIFY_COMMS_TEST_PYTHON as an absolute interpreter file');
      }
      return interpreter;
    },
  });
  return { commsCommit: commit, interpreter };
}

function verifyDashboardWsl(checkouts, env) {
  const release = os.release();
  if (process.platform !== 'linux' || !/microsoft/i.test(release)
    || fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) {
    throw new Error('NOT_RUN: dashboard-wsl needs native WSL, not Windows or a container');
  }
  const { commit } = exactSource(checkouts, env, {
    label: 'dashboard-wsl', sourceVar: 'AIFY_DASHBOARD_REPO', commitVar: 'AIFY_TEST_DASHBOARD_COMMIT',
    beforeGit: root => {
      if (!fs.statSync(path.join(root, 'node_modules'), { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('NOT_RUN: dashboard-wsl needs the dashboard checkout dependencies installed');
      }
    },
  });
  return { dashboardCommit: commit, platform: 'wsl', kernelRelease: release };
}
