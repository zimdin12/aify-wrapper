// A stand-in for aify-env's program: it only says its version.
if (process.argv[2] !== "--version") process.exit(64);
process.stdout.write("aify-env 0.0.0 (build stand-in)\n");
