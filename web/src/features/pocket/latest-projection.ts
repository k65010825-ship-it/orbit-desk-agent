/** Every caller shares one sequence, including mutation-triggered refreshes. */
export function createLatestProjectionReader<T>(input: {
  read: () => Promise<T>;
  isCurrent: () => boolean;
  publish: (value: T) => void;
  fail: (error: unknown) => void;
}) {
  let sequence = 0;
  let active = true;
  return {
    async refresh(): Promise<T | null> {
      const request = ++sequence;
      try {
        const value = await input.read();
        if (!active || request !== sequence || !input.isCurrent()) return null;
        input.publish(value);
        return value;
      } catch (error) {
        if (active && request === sequence && input.isCurrent())
          input.fail(error);
        return null;
      }
    },
    invalidate() {
      sequence++;
    },
    dispose() {
      active = false;
      sequence++;
    },
  };
}
