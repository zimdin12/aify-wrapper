# Named test legs

To qualify just the two comms producer tests, set `AIFY_COMMS_REPO` to an explicit clean checkout, `AIFY_TEST_COMMS_COMMIT` to its full commit ID, and `AIFY_COMMS_TEST_PYTHON` to the absolute path of an interpreter with the comms service test dependencies. Run:

```sh
npm test -- --leg=comms-producer
```

The runner checks the source before and after the tests. The managed Claude fixture imports FastAPI and reports the interpreter it used. A missing input refuses rather than skipping. This is a standalone leg, not a release receipt. The default suite still includes both files.
