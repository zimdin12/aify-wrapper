import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { launch } from './launch-to-a-stub-runtime.mjs';

const AGENT = 'ready-agent', INSTANCE = 'ready-env';
const LIFETIME = '11111111-2222-4333-8444-555555555555';
const TOKEN = 'ab'.repeat(32);
const EXPECTED = { acknowledged: true, agentId: AGENT, instance: INSTANCE, lifetime: LIFETIME };
const TOKEN_NAMES = ['AIFY_LAUNCH_READY_TOKEN', 'AIFY_PRIVATE_LAUNCH_READY_TOKEN', 'AIFY_FORK_FROM_HANDLE', '_aify_fork_source'];
const HELPER = 'bin/aify-launcher-ready.mjs';
const inputs = [HELPER, 'lib/agent-definition-schema.mjs'];
const productFiles = Object.fromEntries(inputs.map(name => [`wrapper/${name}`, fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')]));
const receiverCode = `
const { parentPort, workerData: { dir, expected } } = require('node:worker_threads');
const fs = require('node:fs'), path = require('node:path');
const file = name => path.join(dir, name);
const receiver = require('node:http').createServer(async (req, res) => {
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const mode = fs.readFileSync(file('mode'), 'utf8');
  const runtime = fs.readFileSync(file('runtime'), 'utf8');
  fs.appendFileSync(file('seen'), JSON.stringify({ method: req.method, url: req.url,
    body: JSON.parse(Buffer.concat(chunks).toString()), runtimeStarted: fs.existsSync(runtime) }) + '\\n');
  if (mode === 'redirect') { res.writeHead(307, { location: '/elsewhere' }); res.end(); return; }
  if (mode === 'conflict') { res.writeHead(409); res.end(); return; }
  res.end(JSON.stringify(mode === 'wrong' ? { ...expected, lifetime: 'other' } : expected));
});
receiver.listen(0, '127.0.0.1', () => parentPort.postMessage(receiver.address().port));
`;

async function receiver(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-ready-'));
  fs.writeFileSync(path.join(dir, 'seen'), '');
  const worker = new Worker(receiverCode, { eval: true, workerData: { dir, expected: EXPECTED } });
  t.after(async () => { await worker.terminate(); fs.rmSync(dir, { recursive: true, force: true }); });
  const [port] = await once(worker, 'message');
  return { dir, endpoint: `http://127.0.0.1:${port}` };
}

const PARENT = '88a00000-0000-4000-8000-000000000001';
const CHILD = '88a00000-0000-4000-8000-000000000002';
const original = '{"role":"user","content":"parent history stays here"}\n';
const nativeForkArgs = ['--resume', PARENT, '--fork-session', '--session-id', CHILD];

function forkFixture(r, { parent = PARENT, destination = CHILD, occupied = false, foreign = false, inherited = false } = {}) {
  const helpers = ['bin/aify-claude-fork.sh', 'bin/aify-claude-session.mjs', 'lib/claude-sessions.mjs', 'lib/main-module.mjs'];
  const files = Object.fromEntries(helpers.flatMap(name => {
    const source = new URL(`../${name}`, import.meta.url);
    return fs.existsSync(source) ? [[`wrapper/${name}`, fs.readFileSync(source, 'utf8')]] : [];
  }));
  const project = dir => dir.replace(/[^a-zA-Z0-9]/g, '-');
  files['owned-transcript-seed'] = ({ dir, home }) => {
    const target = path.join(home, '.claude', 'projects', project(path.join(dir, foreign ? 'other' : 'work')));
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, `${PARENT}.jsonl`), original);
    if (occupied) fs.writeFileSync(path.join(target, `${CHILD}.jsonl`), 'existing child');
    return '';
  };
  files['stubs/claude'] = { mode: 0o755, text: '#!/bin/bash\nnode "$FORK_RUNTIME_FIXTURE" "$@"\n' };
  files['fork-runtime.mjs'] = `import fs from 'node:fs'; import path from 'node:path';
const argv = process.argv.slice(2), args = ${JSON.stringify(nativeForkArgs)};
const envFile = process.env.STUB_RUNTIME_ENV;
fs.writeFileSync(envFile, Object.entries(process.env).map(([k,v]) => k+'='+v).join(String.fromCharCode(10)));
fs.writeFileSync(envFile+'.args', argv.join(String.fromCharCode(10)));
if (argv.some((_, i) => args.every((value, j) => argv[i+j] === value))) {
  const root = path.join(process.env.USERPROFILE, '.claude', 'projects', fs.realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g, '-'));
  const parent = path.join(root, '${PARENT}.jsonl'), child = path.join(root, '${CHILD}.jsonl');
  fs.copyFileSync(parent, child, fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(${JSON.stringify(path.join(r.dir, 'fork-proof'))}, JSON.stringify({ parent: fs.readFileSync(parent,'utf8'), child: fs.readFileSync(child,'utf8') }));
}`;
  const env = { AIFY_MANAGED_VIA_WRAPPER: '1', AIFY_START_INTENT: 'start', AIFY_FORK_FROM_HANDLE: parent,
    AIFY_SESSION_HANDLE: CHILD, CLAUDE_SESSION_ID: destination,
    FORK_RUNTIME_FIXTURE: ({ dir }) => path.join(dir, 'fork-runtime.mjs'), ...(inherited ? { CLAUDE_CODE_CHILD_SESSION: '1' } : {}) };
  return { files, env };
}

function run(r, { mode = 'ack', token = TOKEN, binding = true, helper = true, args = [], endpoint = r.endpoint, fork = null } = {}) {
  const file = name => path.join(r.dir, name);
  fs.writeFileSync(file('mode'), mode);
  fs.writeFileSync(file('seen'), '');
  const preload = `import fs from 'node:fs';
if (${JSON.stringify(TOKEN_NAMES)}.some(name => Object.hasOwn(process.env, name))) fs.writeFileSync(${JSON.stringify(file('leak'))}, 'token inherited');`;
  const env = {
    AIFY_AGENT_ID: AGENT, AIFY_SESSION_MODE: 'managed', AIFY_ENV_INSTANCE: INSTANCE, AIFY_LIFETIME: LIFETIME,
    AIFY_ENV_ENDPOINT: endpoint,
    NODE_OPTIONS: ({ dir }) => `--import=${pathToFileURL(path.join(dir, 'preload.mjs'))}`,
    ...(token === null ? {} : { AIFY_LAUNCH_READY_TOKEN: token }),
    ...(binding ? { AIFY_DEFINITION_INCARNATION: '1', AIFY_DEFINITION_REVISION: '1' } : {}),
    ...(process.env.USERNAME ? { USERNAME: process.env.USERNAME } : {}),
    ...(process.env.USERDOMAIN ? { USERDOMAIN: process.env.USERDOMAIN } : {}),
  };
  const fixture = fork ? forkFixture(r, fork) : null;
  Object.assign(env, fixture?.env);
  const files = { ...(helper ? productFiles : {}), 'preload.mjs': preload, ...fixture?.files };
  const definition = { version: 1, operation: LIFETIME, incarnation: 1, revision: 1, updatedAt: '2026-01-01T00:00:00.000Z',
    agent: { id: AGENT, name: AGENT, role: 'coder', harness: 'claude', mode: 'managed', workspace: r.dir,
      model: '', effort: '', instructions: '', env: {}, herdrSpace: false } };
  let rendered;
  files['runtime-record-path'] = ({ dir }) => { fs.writeFileSync(file('runtime'), path.join(dir, 'runtime-env')); return ''; };
  const result = launch('claude', ['--aify-agent', AGENT, ...args], { lifetimes: true, definitions: { [AGENT]: definition }, env, files,
    cwd: fork ? 'work' : undefined, edit: text => { rendered = text; return text; } });
  if (fork) assert.match(rendered, /^HARNESS_WRAPPER_FORK_SESSION="1"$/m);
  assert.match(rendered, /^HARNESS_WRAPPER_LAUNCH_READY="1"$/m);
  assert.doesNotMatch(result.run.stdout + result.run.stderr, new RegExp(TOKEN));
  for (const name of TOKEN_NAMES) assert.equal(Object.hasOwn(result.started, name), false, `${name} reached native child`);
  assert.equal(fs.existsSync(file('leak')), false, 'token reached a setup child or the posting helper environment');
  const seen = fs.readFileSync(file('seen'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  return { ...result, seen };
}

test('rendered bound launch posts exactly once before the native child and only continues on its exact acknowledgment', async t => {
  const r = await receiver(t);
  const result = run(r);
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.equal(result.started.AIFY_AGENT_ID, AGENT);
  assert.deepEqual(result.seen, [{ method: 'POST', url: `/agents/${AGENT}/launcher-ready`,
    body: { instance: INSTANCE, lifetime: LIFETIME, token: TOKEN }, runtimeStarted: false }]);
  for (const mode of ['wrong', 'conflict', 'redirect']) {
    const refused = run(r, { mode });
    assert.equal(refused.run.status, 78, mode);
    assert.match(refused.run.stderr, /Env did not acknowledge launcher readiness/);
    assert.deepEqual(refused.started, {}, mode);
    assert.equal(refused.seen.length, 1, `${mode} was followed or retried`);
  }
});

test('a bound launch cannot omit the token or helper; tokenless unbound and check launches retain their behavior', async t => {
  const r = await receiver(t);
  for (const options of [{ token: null }, { token: 'bad' }, { helper: false }, { endpoint: r.endpoint + '/not-an-authority' }]) {
    const result = run(r, options);
    assert.equal(result.run.status, 78, result.run.stderr);
    assert.match(result.run.stderr, /Env did not acknowledge launcher readiness/);
    assert.deepEqual(result.started, {});
    assert.deepEqual(result.seen, []);
  }
  const unbound = run(r, { token: null, binding: false });
  assert.equal(unbound.run.status, 0, unbound.run.stderr);
  assert.equal(unbound.started.AIFY_AGENT_ID, AGENT);
  assert.deepEqual(unbound.seen, []);
  const check = run(r, { token: null, args: ['--check'] });
  assert.equal(check.run.status, 0, check.run.stderr);
  assert.deepEqual(check.started, {});
  assert.deepEqual(check.seen, []);
});

test('bound managed Claude uses a native fork, creates the child, and leaves the parent history intact', async t => {
  const r = await receiver(t), result = run(r, { fork: {} });
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.deepEqual(result.args.filter(word => nativeForkArgs.includes(word)), nativeForkArgs, 'native fork keeps the source and child as distinct selectors');
  assert.equal(result.started.CLAUDE_SESSION_ID, CHILD);
  assert.equal(result.started.AIFY_SESSION_HANDLE, CHILD);
  assert.equal(result.started.AIFY_AGENT_ID, AGENT);
  assert.equal(result.seen.length, 1);
  assert.equal(result.seen[0].runtimeStarted, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.dir, 'fork-proof'), 'utf8')), { parent: original, child: original });
});

test('fork refuses an unavailable parent or unsafe destination instead of launching fresh or resuming', async t => {
  const r = await receiver(t);
  const cases = [
    { fork: { parent: '' } }, { fork: { parent: CHILD } }, { fork: { foreign: true } },
    { fork: { occupied: true } }, { fork: { destination: PARENT } },
    { fork: {}, args: ['--resume', PARENT] }, { fork: {}, args: ['--new-session'] }, { fork: {}, args: ['--shared'] },
    { fork: {}, binding: false, token: null }, { fork: { inherited: true } },
  ];
  for (const options of cases) {
    const result = run(r, options);
    assert.deepEqual(result.seen, [], `invalid fork must not acknowledge readiness: ${JSON.stringify(options)}`);
    assert.equal(result.run.status, 78, JSON.stringify(options));
    assert.match(result.run.stderr, /Native fork refused/);
    assert.deepEqual(result.started, {});
  }
  assert.equal(fs.existsSync(path.join(r.dir, 'fork-proof')), false);
});

test('an inherited fork carrier is discarded before a new launch sees it', async t => {
  const r = await receiver(t), result = run(r, { fork: { inherited: true }, binding: false, token: null });
  assert.equal(result.run.status, 0, result.run.stderr);
  assert.ok(result.started.AIFY_AGENT_ID, 'the real launcher reached its own fixture child');
  assert.equal(result.args.includes('--fork-session'), false);
  assert.equal(result.args.includes(PARENT), false);
  assert.equal(fs.existsSync(path.join(r.dir, 'fork-proof')), false);
});
