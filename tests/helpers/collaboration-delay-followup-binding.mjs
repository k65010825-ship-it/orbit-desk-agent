import './announce-listening.mjs';
import fs from 'node:fs';
if (process.env.COLLAB_FIXTURE_BIND_GATE) {
  const { PiDurableRuntimeAdapter } =
    await import('../../dist/personal-agent/durable-runtime.js');
  const submit = PiDurableRuntimeAdapter.prototype.submitInput;
  PiDurableRuntimeAdapter.prototype.submitInput = async function (
    id,
    requestId,
    content,
    ...rest
  ) {
    if (
      !requestId.startsWith('collaboration:') ||
      !content.includes('FOLLOWUP')
    )
      return submit.call(this, id, requestId, content, ...rest);
    const harness = this.harness;
    const lookup = harness.conversation.bind(harness);
    harness.conversation = async (...args) => {
      const conversation = await lookup(...args);
      harness.conversation = lookup;
      if (!conversation) return conversation;
      return new Proxy(conversation, {
        get(target, key) {
          if (key === 'commit')
            return async (...commitArgs) => {
              const result = await target.commit(...commitArgs);
              fs.writeFileSync(
                process.env.COLLAB_FIXTURE_BIND_GATE + '.bound',
                'bound',
              );
              while (
                !fs.existsSync(
                  process.env.COLLAB_FIXTURE_BIND_GATE + '.release',
                )
              )
                await new Promise((resolve) => setTimeout(resolve, 10));
              return result;
            };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    try {
      return await submit.call(this, id, requestId, content, ...rest);
    } finally {
      harness.conversation = lookup;
    }
  };
}
