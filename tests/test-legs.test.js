import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertExactPartition, qualificationPartition, selectTestFiles, verifyTestLeg } from './test-legs.mjs';

const LEG = '--leg=comms-producer';
const DASHBOARD_LEG = '--leg=dashboard-wsl';
const DASHBOARD_FILES = ['tests/wsl-facts.test.js', 'tests/wsl-turn-start.test.js'];
const PRODUCER = [
  'tests/codex-auth-registration.test.js',
  'tests/managed-claude-conversation-intent.test.js',
  'tests/hermes-reset-starts-fresh.test.js',
];

test('a bare test run selects core, while composed files stay explicitly runnable', () => {
  const base = [...PRODUCER, ...DASHBOARD_FILES, 'tests/example.test.js'];
  const resolve = args => selectTestFiles(args, base, file => base.includes(file));
  assert.deepEqual(resolve([LEG]), { leg: LEG, files: PRODUCER });
  assert.deepEqual(resolve([DASHBOARD_LEG]), { leg: DASHBOARD_LEG, files: DASHBOARD_FILES });
  assert.deepEqual(resolve([]), { leg: '--leg=core', files: [base.at(-1)] });
  assert.deepEqual(resolve([PRODUCER[0], DASHBOARD_FILES[0]]).files, [PRODUCER[0], DASHBOARD_FILES[0]]);
  assert.throws(() => resolve([LEG, base.at(-1)]), /NOT_RUN: choose one known test leg/);
  assert.throws(() => resolve(['--leg=not-a-leg']), /NOT_RUN: choose one known test leg/);
  assert.throws(() => resolve(['tests/absent.test.js']), /NOT_RUN: .*not a test file/);
  assert.throws(() => selectTestFiles([LEG], base, file => file !== PRODUCER[1]), /NOT_RUN: .*not a test file/);
});

test('core and named legs cover the test directory exactly once', () => {
  const files = fs.readdirSync(import.meta.dirname).filter(name => name.endsWith('.test.js')).map(name => `tests/${name}`);
  const partition = qualificationPartition(files);
  const core = partition.get('--leg=core');
  assert.deepEqual([...partition.keys()], ['--leg=core', LEG, DASHBOARD_LEG]);
  assert.deepEqual(selectTestFiles(['--leg=core'], files).files, core);
  assert.deepEqual([...partition.values()].flat().sort(), [...files].sort());
  assert.throws(() => assertExactPartition(files, [core.slice(1), PRODUCER, DASHBOARD_FILES]), /unassigned qualification file/);
  assert.throws(() => assertExactPartition(files, [core, PRODUCER, DASHBOARD_FILES, [core[0]]]), /duplicate or unknown qualification file/);
});

test('comms-producer requires declared checkout, exact clean revision and explicit interpreter', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'producer-leg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q');
  const input = path.join(root, 'fixture.txt');
  fs.writeFileSync(input, 'fixture\n');
  git('add', 'fixture.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture');
  const head = git('rev-parse', 'HEAD');
  const peer = { variable: 'AIFY_COMMS_REPO', source: 'explicit', root };
  // The verifier only checks the interpreter path; the real producer test imports FastAPI.
  const bound = { ...env, AIFY_TEST_COMMS_COMMIT: head, AIFY_COMMS_TEST_PYTHON: process.execPath };
  const verify = (options = {}, checkout = peer) => verifyTestLeg(LEG, [checkout], { ...bound, ...options });
  assert.deepEqual(verify(), { commsCommit: head, interpreter: process.execPath });
  assert.throws(() => verify({}, { ...peer, source: 'sibling' }), /NOT_RUN: .*explicit AIFY_COMMS_REPO/);
  assert.throws(() => verify({ AIFY_TEST_COMMS_COMMIT: head.slice(0, 7) }), /NOT_RUN: .*full AIFY_TEST_COMMS_COMMIT/);
  assert.throws(() => verify({ AIFY_TEST_COMMS_COMMIT: '0'.repeat(40) }), /NOT_RUN: .*expected .* found/);
  assert.throws(() => verify({ AIFY_COMMS_TEST_PYTHON: '' }), /NOT_RUN: .*absolute interpreter file/);
  assert.throws(() => verify({ AIFY_COMMS_TEST_PYTHON: path.join(root, 'missing-executable') }), /NOT_RUN: .*absolute interpreter file/);
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub);
  assert.throws(() => verify({}, { ...peer, root: sub }), /NOT_RUN: .*readable Git checkout/);
  fs.writeFileSync(input, 'changed\n');
  assert.throws(() => verify(), /NOT_RUN: .*checkout must be clean/);
});
