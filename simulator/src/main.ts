// Entry point: `npm start -w projx-simulator` (or `npm run start:festival -w projx-simulator`). Reads
// SIM_PORT, SIM_HELPER_PORT, the scene (`--scene <name>` or SIM_SCENE: `hill`, the default,
// `festival`, `garden`, `booth`, `countryside`, `plain`, or `moving-car`), and a local track for the listening panel (`--music <file>` or SIM_MUSIC), starts the simulator on loopback, and prints where to point the browser and the DJ app.

import { startSimulator } from './server/app.ts';
import { statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { appleMusicPreviews, audioTypeOf, type LocalTrack } from './server/music.ts';
import { boothScene } from './world/booth.ts';
import { countrysideScene } from './world/countryside.ts';
import { festivalScene } from './world/festival.ts';
import { gardenScene } from './world/garden.ts';
import { movingCarScene } from './world/moving-car.ts';
import { plainScene } from './world/plain.ts';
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

const scenes = { hill: hillScene, festival: festivalScene, garden: gardenScene, booth: boothScene, countryside: countrysideScene, plain: plainScene, 'moving-car': movingCarScene };
const sceneArgument = process.argv.indexOf('--scene');
const sceneName = (sceneArgument > 0 ? process.argv[sceneArgument + 1] : process.env.SIM_SCENE)?.trim() || 'hill';
if (!Object.hasOwn(scenes, sceneName)) {
  console.error(`SIM_SCENE must be one of ${Object.keys(scenes).join(', ')}, got "${sceneName}"`);
  process.exit(1);
}
const scene = scenes[sceneName as keyof typeof scenes]();

// A local track for the listening panel: `--music <file>` or SIM_MUSIC (an MP3, M4A, WAV, FLAC, or Ogg).
function localTrack(): LocalTrack | undefined {
  const argument = process.argv.indexOf('--music');
  const raw = (argument > 0 ? process.argv[argument + 1] : process.env.SIM_MUSIC)?.trim();
  if (!raw) return undefined;
  const file = resolve(raw);
  const contentType = audioTypeOf(file);
  let size = 0;
  try {
    const stats = statSync(file);
    if (stats.isFile()) size = stats.size;
  } catch {
    // Reported below.
  }
  if (!contentType || size === 0) {
    console.error(`--music must name an audio file (mp3, m4a, aac, wav, flac, ogg, opus), got "${raw}"`);
    process.exit(1);
  }
  return { file, title: basename(file, extname(file)), size, contentType };
}
const local = localTrack();
// The listening panel's tracks: Apple Music previews, fetched only when someone asks for one.
const simulator = await startSimulator({
  port: port('SIM_PORT', 8790), helperPort: port('SIM_HELPER_PORT', 8788), scene, music: appleMusicPreviews(),
  ...(local ? { localTrack: local } : {}),
});
const firstPhone = (scene.devices.find((device) => device.audition === 'moving-car')
  ?? scene.devices.find((device) => device.kind === 'phone'))?.id ?? 'p1';
console.log(`projX simulator (${sceneName}, ${scene.devices.length} devices): ${simulator.url}`);
console.log(`Helper for the DJ app (Network → Remote helper): ${simulator.helperUrl}`);
console.log(`Phone UI: ${simulator.url}phone/?device=${firstPhone}`);
if (local) console.log(`Listening panel track: ${local.title} (${Math.round(local.size / 1e6)} MB)`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void simulator.close().then(() => process.exit(0));
  });
}
