// lib/env-instance.mjs: the one validation of an aify-env loopback descriptor, and its synchronous and asynchronous
// readers. The readers' callers are tested end to end elsewhere (model-selection-post, context-room); this pins what
// both readers share, so a change to one cannot quietly diverge from the other.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { envInstanceUrl, envInstanceUrlFrom, readEnvInstanceUrl } from "../lib/env-instance.mjs";

const good = { instance: "owner", pid: 4242, startedAt: "2026-12-20T00:00:00.000Z", url: "http://127.0.0.1:45678" };
const text = (fields) => JSON.stringify({ ...good, ...fields });

test("envInstanceUrlFrom accepts only a descriptor naming this instance, a pid, a start time and a bare loopback URL", () => {
  assert.equal(envInstanceUrlFrom("owner", text({}))?.href, "http://127.0.0.1:45678/");
  for (const [name, body] of [
    ["another instance", text({ instance: "other" })],
    ["no pid", text({ pid: undefined })], ["a zero pid", text({ pid: 0 })], ["a string pid", text({ pid: "4242" })],
    ["a start time that does not parse", text({ startedAt: "soon" })],
    ["a non-loopback host", text({ url: "http://127.0.0.2:45678" })], ["a name for loopback", text({ url: "http://localhost:45678" })],
    ["https", text({ url: "https://127.0.0.1:45678" })], ["a path", text({ url: "http://127.0.0.1:45678/x" })],
    ["port zero", text({ url: "http://127.0.0.1:0" })], ["credentials in the URL", text({ url: "http://u:p@127.0.0.1:45678" })],
    ["an array", JSON.stringify([good])], ["null", "null"], ["not JSON", "{"],
  ]) assert.equal(envInstanceUrlFrom("owner", body), null, name);
});

test("both readers read the platform's home descriptor, agree, and never read for a name that could leave the folder", async () => {
  const home = path.join(path.sep, "fixture-home");
  for (const [platform, env, root] of [["win32", { USERPROFILE: path.join(home, "win") }, path.join(home, "win")],
    ["linux", { HOME: path.join(home, "posix") }, path.join(home, "posix")], ["linux", {}, home]]) {
    const wanted = path.join(root, ".aify", "env", "owner.json");
    const syncRead = [], asyncRead = [];
    const sync = envInstanceUrl("owner", { env, home, platform, read: (file) => { syncRead.push(file); return text({}); } });
    const later = await readEnvInstanceUrl("owner", { env, home, platform, readFile: async (file) => { asyncRead.push(file); return text({}); } });
    assert.deepEqual([sync?.href, later?.href, syncRead, asyncRead], ["http://127.0.0.1:45678/", "http://127.0.0.1:45678/", [wanted], [wanted]], `${platform} ${JSON.stringify(env)}`);
  }
  const reads = [];
  for (const instance of ["../escape", "a/b", "", ".hidden", "x".repeat(129), undefined, 7]) {
    assert.equal(envInstanceUrl(instance, { home, read: (file) => { reads.push(file); return text({ instance }); } }), null, String(instance));
    assert.equal(await readEnvInstanceUrl(instance, { home, readFile: async (file) => { reads.push(file); return text({ instance }); } }), null, String(instance));
  }
  assert.deepEqual(reads, [], "a malformed instance name was used as a path");
  const missing = Object.assign(new Error("absent"), { code: "ENOENT" });
  assert.equal(envInstanceUrl("owner", { home, read: () => { throw missing; } }), null);
  assert.equal(await readEnvInstanceUrl("owner", { home, readFile: async () => { throw missing; } }), null);
});
