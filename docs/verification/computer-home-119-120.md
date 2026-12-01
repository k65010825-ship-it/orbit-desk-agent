# Computer Home schema 119 → 120 fixture

Related requirement #174; acceptance remains pending. This opt-in fixture uses real source code from both versions to create an encrypted Home checkpoint and Routine receipt under schema 119, then upgrades with schema 120 and verifies decryption, the receipt, foreign keys, the pre-migration backup and Home fencing. It writes only to a temporary directory.

Provide two isolated, trusted source trees with independently installed dependencies: set `OPENDOT_HOME_119_SOURCE` to the absolute path of main commit `6b64970c63fd56553a476ffc3be6556929de6244`, and `OPENDOT_HOME_120_SOURCE` to the absolute path of main commit `0368eb9cbf07f6a5c7c79c26e8e1500d3fcaac15` or a later compatible schema-120 revision. Before running, independently verify the complete source trees and their commit identities, for example with `git -C <tree> rev-parse HEAD` and `git -C <tree> status --short`; archives need an independently verified manifest. The test prints and checks the Git blob hashes of `src/db.ts`, the Home store and `src/runtime-config.ts`, but those three hashes alone do not establish the identity of the entire source tree. It overrides `MINICLAW_MIGRATION_BACKUP_DIR` with a fixture-owned temporary directory and restores the prior value afterward. From a separate checkout with the test and Vitest installed, run:

```sh
OPENDOT_HOME_119_SOURCE=/absolute/path/to/schema119 \
OPENDOT_HOME_120_SOURCE=/absolute/path/to/schema120 \
node node_modules/vitest/vitest.mjs run tests/computer-home-119-migration.test.ts --maxWorkers=1
```

The fixture is skipped unless both paths are provided. The 2026-11-16 validation used the above 119 source and pre-merge 120 commit `b5cd75189f876aacfc63df62bb4b12c9cdf278d2`, with a task-owned Linux container and a physically copied lockfile-installed dependency tree. It passed 1/1. Two earlier standalone helper attempts printed successful assertions but their Docker exec clients returned exit 1; those attempts are not counted as passes. The fixture does not exercise Docker or a product runner.
