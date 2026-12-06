// connect's outcome as DATA, for a program that acts on it (aify-env's guided-install chain).
//
// The printed report is prose a service's spec can shape: a pending artifact's reason may hold a newline, and is printed
// as given, so a line that reads like "<id>: installed at <dir>" proves nothing. This record is built from the report
// object itself, so it lists exactly the packages this connect installed or reused, where it put each one.

import fs from "node:fs";
import path from "node:path";
import { COMMITTED } from "./registry-publish.mjs";

/** Outcome and installed/pending entries, with a receipt only for a committed explicit drop. */
export function connectRecord(report) {
  const drop = report.result === COMMITTED ? report.drop : undefined;
  return {
    result: report.result,
    service: report.service,
    installed: (report.installed ?? []).map(({ id, at, reused }) => ({ id, at, reused: Boolean(reused) })),
    pending: (report.pending ?? []).map(({ name, reason }) => ({ name, reason })),
    ...(drop ? { drop: { requested: [...drop.requested], removed: [...drop.removed], retiredKeyEnv: [...drop.retiredKeyEnv] } } : {}),
  };
}

/** Write the record to `file`, which must not exist yet (a caller hands over a fresh path in a directory it owns). */
export function writeConnectRecord(file, report) {
  fs.writeFileSync(file, `${JSON.stringify(connectRecord(report))}\n`, { flag: "wx", mode: 0o600 });
}

/** Why `file` cannot take a record, asked before connect publishes anything; "" when it can. */
export function reportFileProblem(file) {
  if (fs.existsSync(file)) return `--report-file ${file} exists; give a path that does not`;
  let parent;
  try {
    parent = fs.statSync(path.dirname(path.resolve(file)));
  } catch {
    return `--report-file ${file}: its directory does not exist`;
  }
  return parent.isDirectory() ? "" : `--report-file ${file}: its directory is not a directory`;
}

/**
 * Write the record after connect has returned. Connect's outcome stands whatever happens here, so a failed write is a
 * warning and never a refusal: a caller that finds no record treats it as nothing installed.
 */
export function deliverConnectRecord(file, report, write = writeConnectRecord) {
  try {
    write(file, report);
    return "";
  } catch (error) {
    return `--report-file ${file} was not written (${error.code ?? error.message}); connect ${report.result} regardless`;
  }
}
