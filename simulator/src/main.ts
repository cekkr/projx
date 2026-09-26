// Entry point: `npm start -w appx-simulator` (or `npm run start:festival -w appx-simulator`). Reads
// SIM_PORT, SIM_HELPER_PORT, and the scene (`--scene <name>` or SIM_SCENE: `hill`, the default, or
// `festival`), starts the simulator on loopback, and prints where to point the browser and the DJ app.

import { startSimulator } from './server/app.ts';
import { festivalScene } from './world/festival.ts';
import { hillScene } from './world/scene.ts';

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

const scenes = { hill: hillScene, festival: festivalScene };
const sceneArgument = process.argv.indexOf('--scene');
const sceneName = (sceneArgument > 0 ? process.argv[sceneArgument + 1] : process.env.SIM_SCENE)?.trim() || 'hill';
if (!Object.hasOwn(scenes, sceneName)) {
  console.error(`SIM_SCENE must be one of ${Object.keys(scenes).join(', ')}, got "${sceneName}"`);
  process.exit(1);
}
const scene = scenes[sceneName as keyof typeof scenes]();
const simulator = await startSimulator({ port: port('SIM_PORT', 8790), helperPort: port('SIM_HELPER_PORT', 8788), scene });
const firstPhone = scene.devices.find((device) => device.kind === 'phone')?.id ?? 'p1';
console.log(`AppX simulator (${sceneName}, ${scene.devices.length} devices): ${simulator.url}`);
console.log(`Helper for the DJ app (Network → Remote helper): ${simulator.helperUrl}`);
console.log(`Phone UI: ${simulator.url}phone/?device=${firstPhone}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void simulator.close().then(() => process.exit(0));
  });
}
