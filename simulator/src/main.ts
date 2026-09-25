// Entry point: `npm start -w appx-simulator`. Reads SIM_PORT and SIM_HELPER_PORT, starts the
// simulator on loopback, and prints where to point the browser and the DJ app.

import { startSimulator } from './server/app.ts';

function port(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    console.error(`${name} must be a port number (0–65535), got "${raw}"`);
    process.exit(1);
  }
  return value;
}

const simulator = await startSimulator({ port: port('SIM_PORT', 8790), helperPort: port('SIM_HELPER_PORT', 8788) });
console.log(`AppX simulator: ${simulator.url}`);
console.log(`Helper for the DJ app (Network → Remote helper): ${simulator.helperUrl}`);
console.log(`Phone UI: ${simulator.url}phone/?device=p1`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void simulator.close().then(() => process.exit(0));
  });
}
