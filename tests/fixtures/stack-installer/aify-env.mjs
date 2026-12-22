// A stand-in for aify-env's program: it says its version, and what its doctor says about a stack in order.
const SAYS = { "--version": "aify-env 0.0.0 (build stand-in)\n", doctor: "  ok   terminal       stand-in\n  ok   stack          stand-in\n" };
if (!SAYS[process.argv[2]]) process.exit(64);
process.stdout.write(SAYS[process.argv[2]]);
