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
const TOKEN_NAMES = ['AIFY_LAUNCH_READY_TOKEN', 'AIFY_PRIVATE_LAUNCH_READY_TOKEN'];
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

function run(r, { mode = 'ack', token = TOKEN, binding = true, helper = true, args = [], endpoint = r.endpoint } = {}) {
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
  const files = { ...(helper ? productFiles : {}), 'preload.mjs': preload };
  const definition = { version: 1, operation: LIFETIME, incarnation: 1, revision: 1, updatedAt: '2026-01-01T00:00:00.000Z',
    agent: { id: AGENT, name: AGENT, role: 'coder', harness: 'claude', mode: 'managed', workspace: r.dir,
      model: '', effort: '', instructions: '', env: {}, herdrSpace: false } };
  let rendered;
  files['runtime-record-path'] = ({ dir }) => { fs.writeFileSync(file('runtime'), path.join(dir, 'runtime-env')); return ''; };
  const result = launch('claude', ['--aify-agent', AGENT, ...args], { lifetimes: true, definitions: { [AGENT]: definition }, env, files,
    edit: text => { rendered = text; return text; } });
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
