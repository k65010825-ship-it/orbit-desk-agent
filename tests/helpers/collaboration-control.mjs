import './announce-listening.mjs';
process.on('message', async (message) => {
  if (message?.type === 'collaboration-disable-fixture') {
    process.env.COLLABORATION_THREADS_V1 = 'false';
    process.send?.({ type: 'collaboration-disabled-fixture' });
    return;
  }
  if (
    !['collaboration-stop-fixture', 'collaboration-followup-fixture'].includes(
      message?.type,
    )
  )
    return;
  try {
    const { getProductRuntimeService } =
      await import('../../dist/personal-agent/product-runtime.js');
    const service = getProductRuntimeService();
    const result =
      message.type === 'collaboration-followup-fixture'
        ? await service.followupCollaborationChild(message.input)
        : message.childSessionId
          ? await service.stopCollaborationChild({
              ...message.input,
              childSessionId: message.childSessionId,
            })
          : await service.stopCollaborationTree(message.input);
    process.send?.({
      type: 'collaboration-stop-result',
      key: message.key,
      result,
    });
  } catch {
    process.send?.({
      type: 'collaboration-stop-result',
      key: message.key,
      error: 'stop unavailable',
    });
  }
});
