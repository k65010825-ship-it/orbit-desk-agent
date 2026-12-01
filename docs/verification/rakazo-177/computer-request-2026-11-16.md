# #223 ComputerTask request compiled HTTP verification — 2026-11-16

- Source `ed0443b4c320613fa0d79646885c908d495e5a8a`, based on `16fc92af1f2968eed46d9c0037018e77cc8098f7`, including merged Computer Home. Debian arm64, Node 24.22.3, physical lockfile-matched dependencies, Node heap cap 2.5 GiB.
- `npm run typecheck` failed, exit 2: `src/personal-agent/product-runtime.ts(1897,11): TS18048: 'execution.abortSignal' is possibly 'undefined'`. `npm run build` separately failed with the same error, exit 2. This is a blocking type/build result, not a pass.
- Despite the type error, TypeScript emitted `dist/index.js` and `dist/personal-agent/product-runtime.js` for this source during the failed build. A temporary one-worker Vitest config omitted the normal global TypeScript rebuild (which would stop on the same error), and ran the unmodified `tests/computer-task-request-http.test.ts` against the emitted compiled `dist/index.js`: 4/4 tests passed in 6.58 s. Actual Product loopback HTTP, SQLite, Pi Durable and a synthetic OpenAI-compatible model cover owner-scoped inert request and idempotent Stop/restart, default-off, a real restricted Child, and abort before model response. The test also checks no device commands were created. This is behavioral evidence from emitted JavaScript, not a successful build or native device dispatch.
- Image consent, real model/device execution, ComputerTask session binding, device Stop and physical Mac remain pending. No paid provider or external message was used.

## Guard fix and rebased source

- Source `22607241bf7f7c73376114f9adccc992ccf92bd4`, base `429de664a81940c7786b99aefa87461dcb8195ed`: `npm run typecheck` including personal-agent and `npm run build` exited 0. This does not erase the earlier `ed0443b4` failure.
- `npx vitest run tests/computer-task-request-http.test.ts --maxWorkers=1 --no-file-parallelism` passed **4/4 in 13.87 s** with the standard global compiled-backend setup and actual `dist/index.js`. Scope and synthetic-model limitations are the same as above; no visual-model Session, actual device action, or native-device Stop is claimed.
