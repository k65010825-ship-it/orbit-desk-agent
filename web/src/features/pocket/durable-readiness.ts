/** Runtime snapshots are produced by existing Durable views; subscribing here
 * never starts an owner or performs an HTTP request. */
type Entry = {
  sources: Map<symbol, boolean>;
  ready: boolean;
  generation: number;
  listeners: Set<(ready: boolean) => void>;
};
const entries = new Map<string, Entry>();
export const durableReadinessKey = (
  owner: string,
  jid: string,
  sessionId: string,
) => JSON.stringify([owner, jid, sessionId]);
function entry(key: string): Entry {
  let value = entries.get(key);
  if (!value) {
    value = {
      sources: new Map(),
      ready: false,
      generation: 0,
      listeners: new Set(),
    };
    entries.set(key, value);
  }
  return value;
}
function setReady(value: Entry, ready: boolean) {
  if (value.ready === ready) return;
  value.ready = ready;
  for (const listener of value.listeners) listener(ready);
}
export function observeDurableReadiness(
  key: string,
  listener: (ready: boolean) => void,
) {
  const value = entry(key);
  value.listeners.add(listener);
  listener(value.ready);
  return () => {
    value.listeners.delete(listener);
    if (!value.sources.size && !value.listeners.size) entries.delete(key);
  };
}
export function publishDurableReadiness(key: string) {
  const value = entry(key);
  const source = Symbol();
  value.sources.set(source, false);
  return {
    ticket() {
      return value.generation;
    },
    invalidate() {
      if (!value.sources.has(source)) return;
      value.generation++;
      for (const id of value.sources.keys()) value.sources.set(id, false);
      setReady(value, false);
    },
    update(ready: boolean, ticket: number) {
      if (!value.sources.has(source) || ticket !== value.generation)
        return false;
      if (!ready) {
        value.generation++;
        for (const id of value.sources.keys()) value.sources.set(id, false);
      } else {
        value.sources.set(source, true);
      }
      setReady(value, ready);
      return true;
    },
    dispose() {
      value.sources.delete(source);
      if (!value.sources.size) {
        setReady(value, false);
        if (!value.listeners.size) entries.delete(key);
      } else {
        setReady(value, [...value.sources.values()].some(Boolean));
      }
    },
  };
}
