# Full wrapper qualification

Bare `npm test` runs only the core and needs only aify-env source. A green core run is not a release receipt.

Run `bash scripts/test-linux.sh --log qualification.log` in Windows Git Bash from a committed candidate. The existing packed Windows and Docker tests use one tarball. Docker runs the core file set; the native Windows floor, exact Comms producer tests and native WSL dashboard tests are required as separate legs. Success is the command's zero exit and every required `QUALIFICATION_LEG=… EXIT=0` row.

Provide the following inputs:

| Input | Meaning |
|---|---|
| `AIFY_ENV_REPO`, `AIFY_TEST_ENV_COMMIT` | Aify-env source and exact Git commit for Docker core. The runner archives that commit. |
| `AIFY_COMMS_REPO`, `AIFY_TEST_COMMS_COMMIT` | An explicit clean Comms checkout and exact Git commit for the Windows producer leg. |
| `AIFY_COMMS_TEST_PYTHON` | Absolute Windows Python executable with the service test dependencies. |
| `AIFY_TEST_WSL_DASHBOARD_REPO`, `AIFY_TEST_DASHBOARD_COMMIT` | Clean native-filesystem dashboard checkout and exact Git commit. Install its npm dependencies there beforehand. |
| `AIFY_TEST_WSL_DISTRO` | Optional name of an installed distro; otherwise WSL uses its default. |
| `AIFY_TEST_NPM_CACHE_SEED` | Optional cache directory to copy into the disposable Windows npm cache before provisioning it. |

Use the required Docker image already cached locally and an installed native WSL distro with Git, Bash, Node and npm. The Windows provisioning step populates the private cache; Docker and WSL use that cache for their wrapper dependencies. The release command does not fetch peer checkouts or change installed tools. It stops at the first missing input or failed leg. `--packed-only` and explicit file selections remain development checks, not release receipts.