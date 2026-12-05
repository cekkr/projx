// The output check (sounding.ts): one chirp per §9 band through the route a device plays through,
// heard by itself and its neighbours; and how its per-band levels feed §9 relevance.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { coarseLocation, runCalibration } from '../src/calibration/run.ts';
import { runSoundings, type SoundingReport } from '../src/calibration/sounding.ts';
import { BLUETOOTH_DIRECTIVITY } from '../src/world/propagation.ts';
import { hillScene, type Device, type Scene } from '../src/world/scene.ts';
import { externalSpeaker } from '../src/world/speakers.ts';

let dsp: Dsp;
let hill: { scene: Scene; checks: SoundingReport };

before(async () => {
  dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
  const scene = hillScene();
  hill = { scene, checks: runSoundings(scene, dsp, { coarse: coarse(scene) }) };
});

function coarse(scene: Scene): Map<string, { x: number; y: number; z: number }> {
  const { gps, altitude } = coarseLocation(scene, scene.devices);
  return new Map(scene.devices.map((device, index) => [device.id, { ...gps[index]!, z: altitude[index]! }]));
}

/** A quiet flat field: one phone at the centre, six listening phones 15 m around it. */
function ring(facingDeg: number, tiltDeg: number): Scene {
  const scene = hillScene();
  scene.terrain = { ...scene.terrain, hills: [], slopeX: 0, slopeY: 0 };
  scene.reflectors = [];
  scene.structures = [];
  scene.noise = [];
  scene.musicDuringCalibration = false;
  const { external: _external, ...template } = scene.devices.find((device) => device.id === 'p1')!;
  const listeners: Device[] = Array.from({ length: 6 }, (_, k) => ({
    ...template, id: `n${k}`, name: `n${k}`, kind: 'reference',
    x: 15 * Math.sin((k * Math.PI) / 3), y: 15 * Math.cos((k * Math.PI) / 3),
  }));
  scene.devices = [{ ...template, id: 'x', x: 0, y: 0, facingDeg, tiltDeg }, ...listeners];
  return scene;
}

test('a phone\'s own microphone gives its latency and the bands it plays; phones play no bass', () => {
  for (const check of hill.checks.devices.filter((entry) => entry.route === 'own' && entry.deviceId !== 'pa')) {
    assert.ok(Math.abs(check.latency.estimatedMs! - check.latency.trueMs) < 0.3, JSON.stringify(check.latency));
    assert.equal(check.supportedBands.estimated[0], false, check.deviceId);
    assert.equal(check.supportedBands.true[0], false, check.deviceId);
    // Mid and high bands are there, as the phone's factory response says.
    assert.ok([2, 3, 4, 5].every((band) => check.supportedBands.estimated[band]), check.deviceId);
  }
});

test('a Bluetooth route: the SBC speaker that no announce gets through is measured by its output check', () => {
  const report = runCalibration(hill.scene, dsp);
  // SBC cuts at 16 kHz: nobody hears the meadow speaker's announce, not even its own phone.
  assert.ok(Object.values(report.observations).every((list) => list.every((observation) => observation.emitterId !== 'p8')));
  const check = hill.checks.devices.find((entry) => entry.deviceId === 'p8')!;
  assert.equal(check.route, 'bluetooth');
  // Its latency includes the link (0.27 s in all); the phone cannot tell the 2.5 m from the speaker
  // to itself from latency, so it reads up to that much late (the same bias then cancels, see run.ts).
  assert.ok(check.latency.estimatedMs! - check.latency.trueMs > 0 && check.latency.estimatedMs! - check.latency.trueMs < 2.5 / 0.343 + 0.5,
    JSON.stringify(check.latency));
  // The speaker plays bass the phone cannot, and nothing in band 5 is lost to the 16 kHz cut.
  assert.deepEqual(check.supportedBands.estimated, check.supportedBands.true);
  assert.equal(check.supportedBands.estimated[0], true);
  // Its neighbours hear it in audible bands, so it gets timed after all.
  assert.ok(check.neighbours.some((neighbour) => neighbour.propagationS !== null));
  const withChecks = runCalibration(hill.scene, dsp, { soundings: hill.checks });
  assert.ok(Object.values(withChecks.observations).some((list) => list.some((observation) => observation.emitterId === 'p8')));
});

test('with output checks, relevance is per band: at a floor phone the PA carries the bass alone', () => {
  const report = runCalibration(hill.scene, dsp, { soundings: hill.checks });
  const at = (band: number, emitter: string) => report.observations.p1!.find((entry) => entry.band === band && entry.emitterId === emitter);
  assert.equal(at(1, 'pa')?.relevance, 1);
  assert.ok((at(1, 'p1')?.relevance ?? 0) < 0.5, JSON.stringify(at(1, 'p1')));
  // In the mid band the phone is the loudest next to itself.
  assert.equal(at(3, 'p1')?.relevance, 1);
  assert.ok(report.observations.p1!.every((entry) => entry.band >= 0 && entry.band <= 5));
});

test('the bands\' balance at the neighbours shows which way a loudspeaker points', () => {
  const faceUp = runSoundings(ring(0, 90), dsp, { coarse: coarse(ring(0, 90)) }).devices.find((entry) => entry.deviceId === 'x')!;
  assert.equal(faceUp.axis?.errorDeg, 0);
  const sideways = runSoundings(ring(90, 0), dsp, { coarse: coarse(ring(90, 0)) }).devices.find((entry) => entry.deviceId === 'x')!;
  assert.ok(sideways.axis && sideways.axis.errorDeg <= 20, JSON.stringify(sideways.axis));
  assert.equal(sideways.axis.neighbours, 6);
  const levelRing = runSoundings(ring(0, 90), dsp).devices[0]!;
  assert.equal(levelRing.axis?.ambiguityDeg, 180, 'a level ring cannot distinguish up from down');
});

test('external output checks fit a directional route and abstain for an omnidirectional route', () => {
  const scene = ring(0, 0);
  const emitter = scene.devices[0]!;
  const external = externalSpeaker('bt-party', { dx: 0, dy: 0, above: emitter.above, aim: 90 });
  emitter.external = { ...external, directivity: { ...BLUETOOTH_DIRECTIVITY, radiusM: 0.13 } };
  const directional = runSoundings(scene, dsp).devices[0]!;
  assert.ok(directional.axis && directional.axis.errorDeg <= 25, JSON.stringify(directional.axis));
  assert.ok(directional.axis.radiusM! > BLUETOOTH_DIRECTIVITY.radiusM, JSON.stringify(directional.axis));
  assert.equal(directional.axis.neighbours, 6);

  emitter.external = { ...external, directivity: { ...BLUETOOTH_DIRECTIVITY, radiusM: 0 } };
  const omni = runSoundings(scene, dsp).devices[0]!;
  assert.ok(omni.neighbours.filter(({ bands }) => bands.slice(3).every(({ levelDb }) => levelDb !== null)).length >= 3);
  assert.equal(omni.axis, null);
});
