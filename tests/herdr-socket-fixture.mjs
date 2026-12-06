import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// A nested TMPDIR can make the invocation UUID and socket basename exceed sockaddr_un.
// Use a short private directory for these fixtures and clean it up with the test file.
export function socketProfileRoot() {
  const parent = process.platform === "win32" ? os.tmpdir() : "/tmp";
  const root = fs.mkdtempSync(path.join(parent, "aify-h-"));
  roots.push(root);
  return root;
}
