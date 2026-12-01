// The frequency pilot (calibration/pilot.ts, P2P §53.4): a moving device's radial speed from one FAFT
// reading of a short tone, against the rate search the announces need (detect.ts `detectMoving`).

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Dsp } from 'projx-dsp';
import { announceWaveform } from '../src/calibration/announce.ts';
import { AnnounceDetector, dopplerRates } from '../src/calibration/detect.ts';
import { measurePilotRate, PILOT, pilotWaveform } from '../src/calibration/pilot.ts';
import { renderMix, signalPaths } from '../src/calibration/render.ts';
import { OMNIDIRECTIONAL } from '../src/world/propagation.ts';
import { mulberry32 } from '../src/world/random.ts';
import { hillScene, type Device, type Scene } from '../src/world/scene.ts';

const FS = 48_000;
let dsp: Dsp;
before(async () => {
  dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
});

/** Two phones on flat grass, omnidirectional, nothing else (as the announce tests place them). */
function field(distanceM: number): { scene: Scene; listener: Device; dancer: Device } {
  const scene = hillScene();
  scene.terrain = { ...scene.terrain, hills: [], slopeX: 0, slopeY: 0 };
  scene.reflectors = [];
  scene.structures = [];
  scene.noise = [];
  scene.musicDuringCalibration = false;
  const { external: _external, ...template } = scene.devices.find((device) => device.id === 'p1')!;
  scene.devices = [
    { ...template, id: 'listener', name: 'listener', x: 0, y: 0, directivity: OMNIDIRECTIONAL, clockDriftPpm: 0 },
    { ...template, id: 'dancer', name: 'dancer', x: distanceM, y: 0, directivity: OMNIDIRECTIONAL, clockDriftPpm: 0 },
  ];
  return { scene, listener: scene.devices[0]!, dancer: scene.devices[1]! };
}

/** The pilot's first sample in a recording starting at t = 0. */
function pilotStart(scene: Scene, emitter: Device, receiver: Device, emissionS: number): number {
  return (emissionS + signalPaths(scene, emitter, receiver, PILOT.hz)[0]!.delayS) * FS;
}

describe('frequency pilot', () => {
  test('the 40 ms pilot measures radial speed within 0.02 m/s on short paths', () => {
    assert.equal(PILOT.hz, 21_500);
    assert.equal(pilotWaveform().durationS, 0.04);
    for (const [distanceM, speedMps] of [[12, -1.2], [12, 0.3], [5, 0]] as const) {
      const { scene, listener, dancer } = field(distanceM);
      dancer.velocity = { x: speedMps, y: 0 };
      const recording = renderMix(scene, {
        receiver: listener, windowStartS: 0, length: FS / 2, random: mulberry32(7),
        emissions: [{ emitter: dancer, waveform: pilotWaveform(), emissionS: 0.1 }],
      });
      const measured = measurePilotRate(dsp, recording, pilotStart(scene, dancer, listener, 0.1), FS, { maxSpeedMps: 1.5, c: 343 });
      assert.ok(measured, `${distanceM} m, ${speedMps} m/s: no pilot`);
      // The path grows at the dancer's speed away from the listener.
      assert.ok(Math.abs(measured.radialSpeedMps - speedMps) < 0.02, `${distanceM} m, ${speedMps} m/s: ${measured.radialSpeedMps}`);
      assert.ok(measured.snrDb > 20, `${measured.snrDb} dB`);
    }
  });

  test('a 30 m path supported by the reference pilot can be unmeasurable with the shorter higher tone', () => {
    const { scene, listener, dancer } = field(30);
    dancer.velocity = { x: -0.1, y: 0 };
    const measure = (hz: number, durationS: number) => {
      const waveform = pilotWaveform(hz, durationS);
      const recording = renderMix(scene, {
        receiver: listener, windowStartS: 0, length: FS / 2, random: mulberry32(7),
        emissions: [{ emitter: dancer, waveform, emissionS: 0.1 }],
      });
      const sample = (0.1 + signalPaths(scene, dancer, listener, hz)[0]!.delayS) * FS;
      return measurePilotRate(dsp, recording, sample, FS, { hz, durationS, maxSpeedMps: 1.5, c: 343 });
    };
    const reference = measure(17_300, 0.06);
    assert.ok(reference && Math.abs(reference.radialSpeedMps + 0.1) < 0.02);
    assert.equal(measure(PILOT.hz, PILOT.durationS), null);
  });

  test('silence, an announce alone and an aliased recording give no pilot', () => {
    const { scene, listener, dancer } = field(12);
    const quiet = renderMix(scene, { receiver: listener, windowStartS: 0, length: FS / 2, random: mulberry32(3), emissions: [], band: pilotWaveform() });
    assert.equal(measurePilotRate(dsp, quiet, 4800, FS, { maxSpeedMps: 1.5, c: 343 }), null);
    const announce = renderMix(scene, {
      receiver: listener, windowStartS: 0, length: FS / 2, random: mulberry32(3),
      emissions: [{ emitter: dancer, waveform: announceWaveform(5), emissionS: 0.1 }],
    });
    assert.equal(measurePilotRate(dsp, announce, pilotStart(scene, dancer, listener, 0.1), FS, { maxSpeedMps: 1.5, c: 343 }), null);
    const aliasRate = 40_000;
    const waveform = pilotWaveform();
    const aliased = Float32Array.from({ length: 1_600 }, (_, sample) => waveform.at(sample / aliasRate));
    assert.equal(measurePilotRate(dsp, aliased, 0, aliasRate, { maxSpeedMps: 1.5, c: 343 }), null);
  });

  test('the pilot replaces the rate search: one reading instead of a grid, the same answer or closer', () => {
    const { scene, listener, dancer } = field(12);
    dancer.velocity = { x: -1.2, y: 0 };
    const recording = renderMix(scene, {
      receiver: listener, windowStartS: 0, length: FS, random: mulberry32(3),
      emissions: [{ emitter: dancer, waveform: pilotWaveform(), emissionS: 0.1 }, { emitter: dancer, waveform: announceWaveform(5), emissionS: 0.2 }],
    });
    const pilot = measurePilotRate(dsp, recording, pilotStart(scene, dancer, listener, 0.1), FS, { maxSpeedMps: 1.5, c: 343 })!;
    const grid = dopplerRates(1.5);
    const searched = new AnnounceDetector(dsp, FS).detectMoving(recording, [5], [], () => grid);
    const fromSearch = 343 * (searched.rates.get(5)! - 1);
    assert.ok(grid.length >= 40, `${grid.length} rates`);
    assert.ok(Math.abs(pilot.radialSpeedMps + 1.2) <= Math.max(0.02, Math.abs(fromSearch + 1.2)), `pilot ${pilot.radialSpeedMps}, search ${fromSearch}`);
    // Read at the pilot's rate alone, the announce is found where the search found it.
    const read = new AnnounceDetector(dsp, FS).detectMoving(recording, [5], [], () => [pilot.rate]);
    assert.ok(Math.abs(read.detections.get(5)!.lagSamples - searched.detections.get(5)!.lagSamples) < 2);
  });
});
