import './announce-listening.mjs';
if (process.env.COLLAB_FIXTURE_CRASH_BEFORE_WRITE === 'true') {
  const { PiDurableRuntimeAdapter } =
    await import('../../dist/personal-agent/durable-runtime.js');
  PiDurableRuntimeAdapter.prototype.submitCollaborationWrite =
    async function () {
      process.kill(process.pid, 'SIGKILL');
      await new Promise(() => {});
    };
}
