import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const required = ['prepare_packed', 'linux_leg', 'windows_leg', 'comms_leg', 'dashboard_leg'];
function dispatch(statuses = {}, omit = '') {
  const handlers = required.filter(leg => leg !== omit)
    .map(leg => `${leg}() { return ${statuses[leg] ?? 0}; }`).join('\n');
  return spawnSync('bash', ['-c', `. scripts/qualification-dispatch.sh\n${handlers}\nqualification_dispatch`],
    { cwd: ROOT, encoding: 'utf8', timeout: 10000 });
}
const rows = run => run.stdout.trim().split(/\r?\n/).filter(Boolean);
const receipt = (leg, status = 0) => `QUALIFICATION_LEG=${leg} EXIT=${status}`;

test('qualification dispatch runs every required leg and records each actual status', () => {
  const good = dispatch();
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(rows(good), required.map(leg => receipt(leg)));
  const red = dispatch({ comms_leg: 23 });
  assert.equal(red.status, 23, red.stderr);
  assert.deepEqual(rows(red), [...required.slice(0, 3).map(leg => receipt(leg)), receipt('comms_leg', 23)]);
  const unavailable = dispatch({}, 'dashboard_leg');
  assert.equal(unavailable.status, 2);
  assert.match(unavailable.stderr, /NOT_RUN: required qualification leg dashboard_leg unavailable/);
  assert.deepEqual(rows(unavailable), [], 'missing leg must refuse before any other leg runs');
});
