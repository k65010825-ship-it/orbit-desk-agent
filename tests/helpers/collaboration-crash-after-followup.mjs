import './announce-listening.mjs';
if (process.env.COLLAB_FIXTURE_CRASH_AFTER_FOLLOWUP === 'true') {
  const { PiDurableRuntimeAdapter } =
    await import('../../dist/personal-agent/durable-runtime.js');
  const submit = PiDurableRuntimeAdapter.prototype.submitInput;
  PiDurableRuntimeAdapter.prototype.submitInput = async function (
    id,
    requestId,
    content,
    ...rest
  ) {
    const result = await submit.call(this, id, requestId, content, ...rest);
    if (
      requestId.startsWith('collaboration:') &&
      content.includes('FOLLOWUP')
    ) {
      process.kill(process.pid, 'SIGKILL');
      await new Promise(() => {});
    }
    return result;
  };
}
