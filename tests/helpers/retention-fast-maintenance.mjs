// Test process only: exercise the existing ten-minute maintenance callback promptly.
import fs from 'node:fs';
const original = globalThis.setInterval;
let ticks = 0;
globalThis.setInterval = (callback, delay, ...args) => {
  if (delay !== 600_000) return original(callback, delay, ...args);
  return original(() => {
    callback(...args);
    fs.writeFileSync('.retention-maintenance-ticks', String(++ticks));
  }, 250);
};
