#!/usr/bin/env node
// aify-hidden-console <program> [argument...]: lib/hidden-console.mjs says why and who starts it.
import { keepInHiddenConsole } from "../lib/hidden-console.mjs";

const [program, ...args] = process.argv.slice(2);
if (!program) {
  process.stderr.write("usage: aify-hidden-console <program> [argument...]\n");
  process.exit(2);
}
process.exit(await keepInHiddenConsole(program, args));
