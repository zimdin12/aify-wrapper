import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { KEY, approvals, gitPackage, makeHost, runConnect, startService } from './connect-fixture.mjs';

const REPO = 'owner/fixture-bridge';
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { env: gitEnv, encoding: 'utf8' }).trim();
const asUrl = file => pathToFileURL(file).href;

function mirror(host) {
  const root = path.join(host.home, 'git root');
  const work = path.join(host.home, 'source');
  fs.mkdirSync(path.join(root, 'owner'), { recursive: true });
  fs.mkdirSync(work);
  git(work, 'init', '-q');
  const manifest = path.join(work, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({ name: 'fixture-bridge', version: '1.0.0', bin: { bridge: 'main.js' } }));
  fs.writeFileSync(path.join(work, 'main.js'), '#!/usr/bin/env node\nconsole.log("local package");\n');
  const commit = message => {
    git(work, 'add', '.');
    git(work, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
    return git(work, 'rev-parse', 'HEAD');
  };
  const revision = commit('first fixture');
  fs.writeFileSync(path.join(work, 'second.txt'), 'Later revision');
  const head = commit('second fixture');
  const source = path.join(root, REPO);
  git(work, 'clone', '-q', '--bare', '--no-local', '.', source);
  return { root, source, revision, head, blob: git(work, 'rev-parse', 'HEAD:package.json') };
}

function specification(revision, repo = REPO) {
  return {
    specVersion: 1, name: 'the-service', version: '1', fixed: { advertise: false },
    artifacts: [{ id: 'bridge', kind: 'package', source: { git: { repo, revision } }, entries: ['bridge'] }],
    mcp: [{ name: 'the-service', artifact: 'bridge', entry: 'bridge' }],
    secrets: [{ field: 'credentialRef', required: true, probe: 'api' }],
    verify: { health: { path: '/health' }, probes: { api: { path: '/api/v1/settings/schema', header: 'x-api-key' } } },
  };
}

async function run(host, spec, base) {
  const service = await startService({ spec });
  try {
    return await runConnect(host, [spec.name, service.url, '--key-file', host.keyFile(KEY), ...approvals(spec)], {
      env: { AIFY_INSTALL_GIT_BASE: base, NPM_CONFIG_OFFLINE: 'true' },
    });
  } finally { await service.close(); }
}

test('connect installs the pinned commit from an actual local bare repository, even when its HEAD is newer', async () => {
  const host = makeHost();
  const { root, source, head, revision } = mirror(host);
  assert.notEqual(head, revision);
  const spec = specification(revision);
  const result = await run(host, spec, asUrl(root) + '/');
  assert.equal(result.status, 0, result.stderr);
  const [install, ...otherInstalls] = host.npmCalls().filter(([command]) => command === 'install');
  assert.deepEqual(otherInstalls, []);
  assert.equal(install.at(-1), `git+${asUrl(fs.realpathSync(source))}#${revision}`);
  const installed = JSON.parse(host.registryBytes()).services[spec.name].mcp[0].args[0];
  assert.ok(fs.existsSync(installed), 'registry must name the actual installed bin');
  assert.equal(fs.existsSync(path.join(path.dirname(installed), 'second.txt')), false, 'mirror HEAD was installed instead of the pin');
});

test('an empty Git base takes the same hosted npm path as an absent base', async () => {
  const { skills } = gitPackage();
  const spec = specification(skills.valid);
  spec.artifacts[0].entries = [];
  spec.mcp = [];
  for (const base of [undefined, '']) {
    const host = makeHost();
    const result = await run(host, spec, base);
    assert.equal(result.status, 0, result.stderr);
    const install = host.npmCalls().find(([command]) => command === 'install');
    assert.equal(install?.at(-1), `github:${REPO}#${skills.valid}`);
  }
});

test('an invalid local source never invokes package npm or publishes a registry entry', async () => {
  const host = makeHost();
  const { root, source, revision, blob } = mirror(host);
  const escape = path.join(host.home, 'other-mirror');
  fs.mkdirSync(path.join(escape, 'owner'), { recursive: true });
  fs.symlinkSync(source, path.join(escape, REPO), process.platform === 'win32' ? 'junction' : 'dir');
  for (const [label, base, repo, commit, diagnostic] of [
    ['hosted', 'https://mirror.invalid/', REPO, revision, /not a local file URL \(HTTP\(S\)\)/],
    ['file authority', 'file://localhost/mirror/', REPO, revision, /not a local file URL/],
    ['query', asUrl(root) + '?', REPO, revision, /not a local file URL/],
    ['relative', 'file:relative/', REPO, revision, /not a local file URL/],
    ['missing repo', asUrl(root), 'owner/missing', revision, /missing or outside its Git base/],
    ['dot component', asUrl(root), 'owner/..', revision, /missing or outside its Git base/],
    ['escaping repo', asUrl(escape), REPO, revision, /missing or outside its Git base/],
    ['absent commit', asUrl(root), REPO, '1'.repeat(40), /does not contain/],
    ['present non-commit', asUrl(root), REPO, blob, /does not contain/],
  ]) {
    const result = await run(host, specification(commit, repo), base);
    assert.equal(result.status, 78, `${label}: ${result.stderr}`);
    assert.match(result.stderr, diagnostic, label);
    assert.deepEqual(host.npmCalls(), [], `${label}: package npm started`);
    assert.equal(host.registryBytes().length, 0, `${label}: registry changed`);
    assert.deepEqual(host.refs(), [], `${label}: key debris`);
  }
});
