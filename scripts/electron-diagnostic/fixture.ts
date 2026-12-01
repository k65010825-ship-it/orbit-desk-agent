// Disposable local product service. Receipt contains synthetic credentials and stays in /tmp.
import fs from 'node:fs';
import { botHandoffHttpFixture } from '../../tests/helpers/bot-handoff-http-fixture.js';
const receipt = process.env.OPENDOT_ELECTRON_RECEIPT;
const recover = process.env.OPENDOT_ELECTRON_RECOVER;
if (!receipt || !recover)
  throw new Error('Isolated receipt and recovery paths are required');
let f: Awaited<ReturnType<typeof botHandoffHttpFixture>> | undefined;
let stopping = false;
let shutdownPromise: Promise<void> | undefined;
const shutdown = () => {
  stopping = true;
  if (!f) return;
  shutdownPromise ??= (async () => {
    await f!.stop('SIGKILL');
    await f!.dispose();
    fs.rmSync(receipt, { force: true });
    fs.rmSync(recover, { force: true });
  })();
  void shutdownPromise.then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
// Install before asynchronous startup so a timeout cannot bypass disposal.
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
try {
  f = await botHandoffHttpFixture(undefined, {
    COLLABORATION_THREADS_V1: 'true',
  });
  if (stopping) {
    shutdown();
    await shutdownPromise;
    process.exit(0);
  }
  await f.json(
    await f.call('/api/config/system', 'PUT', { providerSetupSkipped: true }),
  );
  const groups = (
    await f.json<{ groups: Record<string, { folder: string }> }>(
      await f.call('/api/groups'),
    )
  ).groups;
  const jid = Object.keys(groups).find((key) => key.startsWith('web:'))!;
  const session = await f.json<{ session: { id: string } }>(
    await f.call(`/api/groups/${encodeURIComponent(jid)}/sessions`, 'POST', {
      name: 'Electron synthetic session',
    }),
  );
  f.setModel(() =>
    fs.existsSync(recover)
      ? { text: 'Electron synthetic recovery complete' }
      : { error: { status: 400, code: 'synthetic_electron_failure' } },
  );
  if (process.env.OPENDOT_ELECTRON_TEST_HOLD_BEFORE_RECEIPT === '1') {
    const runDir = process.env.OPENDOT_ELECTRON_RUN_DIR;
    if (!runDir) throw new Error('Run directory required');
    if (process.env.OPENDOT_ELECTRON_TEST_IGNORE_TERM === '1') {
      process.removeAllListeners('SIGTERM');
      process.on('SIGTERM', () => {});
    }
    fs.writeFileSync(`${runDir}/before-receipt`, 'held', { mode: 0o600 });
    await new Promise<void>(() => {});
  }
  fs.writeFileSync(
    receipt,
    JSON.stringify({
      origin: f.origin,
      credentials: f.credentials,
      folder: groups[jid].folder,
      sessionId: session.session.id,
    }),
    { mode: 0o600 },
  );
  console.log('ISOLATED_FIXTURE_READY');
  setInterval(() => {}, 1000);
} catch (error) {
  if (shutdownPromise) await shutdownPromise;
  else await f?.dispose();
  fs.rmSync(receipt, { force: true });
  fs.rmSync(recover, { force: true });
  throw error;
}
