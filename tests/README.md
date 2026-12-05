# Named test legs

To qualify just the two comms producer tests, set `AIFY_COMMS_REPO` to an explicit clean checkout, `AIFY_TEST_COMMS_COMMIT` to its full commit ID, and `AIFY_COMMS_TEST_PYTHON` to the absolute path of an interpreter with the comms service test dependencies. Run:

```sh
npm test -- --leg=comms-producer
```

The runner checks the source before and after the tests. The managed Claude fixture imports FastAPI and reports the interpreter it used. A missing input refuses rather than skipping. This is a standalone leg, not a release receipt. The default suite still includes both files.

## Dashboard placement on WSL

From native WSL, set `AIFY_DASHBOARD_REPO` to an explicit clean dashboard checkout with its npm dependencies installed, and set `AIFY_TEST_DASHBOARD_COMMIT` to its full commit ID. Run:

```sh
npm test -- --leg=dashboard-wsl
```

The leg runs the existing collector and publisher-to-receiver tests against that checkout. It runs their placement specimens under native WSL; it does not claim that the specimens are observations of the host's actual mounts. Windows, plain Linux and Docker are not substitutes. This standalone leg does not change the default test selection or qualify a release by itself.
