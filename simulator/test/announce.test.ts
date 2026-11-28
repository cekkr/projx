// Announces: coded near-ultrasonic signals that tell speakers apart at a microphone (announce.ts,
// AnnounceDetector), with FFT correlation from projx-dsp.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { before, describe, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import {
  ANNOUNCE, ANNOUNCE_CODES, announceWaveform, assignAnnounceColors, hopPattern, NEAR_FAR_DB, STAGGER_S,
} from '../src/calibration/announce.ts';
import { AnnounceDetector, dopplerRates, SELF_ECHO_S, SELF_LEAK_RATIO, subtractCopy } from '../src/calibration/detect.ts';
import { waveformSamples } from '../src/calibration/probe.ts';
import { renderMix, signalPaths } from '../src/calibration/render.ts';
import { OMNIDIRECTIONAL } from '../src/world/propagation.ts';
import { mulberry32 } from '../src/world/random.ts';
import { hillScene, type Device, type Scene } from '../src/world/scene.ts';

let dsp: Dsp;
const FS = 48_000;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
});

/** A flat, quiet field: phones at chosen places, no music, no noise sources, no echoes. */
function field(places: Record<string, [number, number]>): { scene: Scene; at: (id: string) => Device } {
  const scene = hillScene();
  scene.terrain = { ...scene.terrain, hills: [], slopeX: 0, slopeY: 0 };
  scene.reflectors = [];
  scene.structures = [];
  scene.noise = [];
  scene.musicDuringCalibration = false;
  // Phones on their own, omnidirectional loudspeakers: these tests are about codes, not patterns.
  const { external: _external, ...template } = scene.devices.find((device) => device.id === 'p1')!;
  scene.devices = Object.entries(places).map(([id, [x, y]], index) => ({
    ...template, id, name: id, x, y, directivity: OMNIDIRECTIONAL, clockDriftPpm: index * 3,
  }));
  return { scene, at: (id) => scene.devices.find((device) => device.id === id)! };
}

/** First-arrival sample of `emitter`'s announce at `receiver` for a recording starting at t = 0. */
function trueLag(scene: Scene, emitter: Device, receiver: Device, emissionS: number): number {
  const path = signalPaths(scene, emitter, receiver, 18_800)[0]!;
  return (emissionS + path.delayS) * FS * (1 + receiver.clockDriftPpm * 1e-6);
}

describe('announce codes', () => {
  test('each code hops over every sub-band once; two codes coincide at most once per whole-chip shift', () => {
    const p = ANNOUNCE.prime;
    assert.equal(ANNOUNCE_CODES, 16);
    for (let a = 1; a < p; a++) {
      assert.deepEqual([...hopPattern(a)].sort((x, y) => x - y), Array.from({ length: p }, (_, i) => i));
      for (let b = 1; b < p; b++) {
        if (b === a) continue;
        for (let shift = -(p - 1); shift < p; shift++) {
          let hits = 0;
          for (let i = 0; i < p; i++) {
            const j = i + shift;
            if (j >= 0 && j < p && hopPattern(a)[i] === hopPattern(b)[j]) hits++;
          }
          assert.ok(hits <= 1, `codes ${a}/${b} shift ${shift}: ${hits}`);
        }
      }
    }
    assert.throws(() => hopPattern(0), RangeError);
    assert.throws(() => hopPattern(ANNOUNCE.prime), RangeError);
  });

  test('matched filters: sidelobes at most 0.22 and cross-talk at most 0.15 of the peak', () => {
    const n = 8192;
    const length = Math.round(ANNOUNCE.prime * ANNOUNCE.chipS * FS);
    const { input, output } = dsp.configureXcorr(n);
    dsp.setXcorrBand(Math.floor((ANNOUNCE.lowHz * n) / FS), Math.ceil((ANNOUNCE.highHz * n) / FS));
    for (let code = 1; code <= ANNOUNCE_CODES; code++) {
      input.set(waveformSamples(announceWaveform(code), FS));
      dsp.addXcorrBankReference(length);
    }
    const at = 1500;
    let sidelobe = 0;
    let crossTalk = 0;
    for (let a = 1; a <= ANNOUNCE_CODES; a++) {
      input.fill(0);
      const waveform = announceWaveform(a);
      for (let i = 0; i < length; i++) input[at + i] = waveform.at((i - 0.3) / FS);
      dsp.transformXcorrBlock();
      dsp.computeXcorrBank(a - 1, false);
      const peak = dsp.xcorrMax(0, n - length + 1);
      for (let lag = 0; lag < n - length + 1; lag++) {
        if (Math.abs(lag - at) > 24) sidelobe = Math.max(sidelobe, output[lag]! / peak);
      }
      for (let b = 1; b <= ANNOUNCE_CODES; b++) {
        if (b === a) continue;
        dsp.computeXcorrBank(b - 1, false);
        crossTalk = Math.max(crossTalk, dsp.xcorrMax(0, n - length + 1) / peak);
      }
    }
    assert.ok(sidelobe < 0.22, `sidelobe ${sidelobe}`);
    assert.ok(crossTalk < 0.15, `cross-talk ${crossTalk}`);
  });
});

describe('telling speakers apart', () => {
  test('four phones sounding at once are each found at their own arrival, and silent codes are not', () => {
    // Around the listener at 12 to 16 m, so no one masks another; their announces overlap.
    const { scene, at } = field({ listener: [0, 0], a: [12, 0], b: [0, 13], c: [-14, 3], d: [5, -15] });
    const detector = new AnnounceDetector(dsp, FS);
    const plan: Array<[string, number, number]> = [['a', 3, 0.1], ['b', 7, 0.12], ['c', 11, 0.16], ['d', 14, 0.13]];
    const recording = renderMix(scene, {
      receiver: at('listener'), windowStartS: 0, length: FS, random: mulberry32(1),
      emissions: plan.map(([id, code, t]) => ({ emitter: at(id), waveform: announceWaveform(code), emissionS: t })),
    });
    const result = detector.detect(recording, [3, 7, 11, 14, 5, 9]);
    assert.deepEqual([...result.detections.keys()].sort((x, y) => x - y), [3, 7, 11, 14]);
    // Overlapping codes nudge each other's peaks by up to about 1.5 samples (1 cm), inside the 60 µs
    // a two-way observation declares.
    for (const [id, code, t] of plan) {
      const detection = result.detections.get(code)!;
      assert.ok(Math.abs(detection.lagSamples - trueLag(scene, at(id), at('listener'), t)) < 2, `${id}: ${detection.lagSamples}`);
    }
  });

  test('a loud neighbour leaks into other codes, and the leak is not taken for a speaker', () => {
    const { scene, at } = field({ listener: [0, 0], loud: [2, 0], far: [30, 0] });
    const detector = new AnnounceDetector(dsp, FS);
    const recording = renderMix(scene, {
      receiver: at('listener'), windowStartS: 0, length: FS, random: mulberry32(2),
      emissions: [
        { emitter: at('loud'), waveform: announceWaveform(4), emissionS: 0.1 },
        // Overlaps the loud announce at the listener, 21 dB weaker.
        { emitter: at('far'), waveform: announceWaveform(9), emissionS: 0.08 },
      ],
    });
    // Every other code sees the loud one's leak; none of them is reported.
    const result = detector.detect(recording, Array.from({ length: ANNOUNCE_CODES }, (_, i) => i + 1));
    for (const code of result.detections.keys()) assert.ok(code === 4 || code === 9, `ghost code ${code}`);
    const far = result.detections.get(9);
    // The far phone, if heard, is heard at its own arrival: never confused.
    if (far) assert.ok(Math.abs(far.lagSamples - trueLag(scene, at('far'), at('listener'), 0.08)) < 1);
  });

  test('a device cancels its own announce, is never confused by it, and hears a neighbour after it', () => {
    const { scene, at } = field({ self: [0, 0], peer: [12, 5] });
    const detector = new AnnounceDetector(dsp, FS);
    const self = at('self');
    const own = announceWaveform(2);
    const listen = (peerEmissionS: number) => {
      const recording = renderMix(scene, {
        receiver: self, windowStartS: 0, length: FS, random: mulberry32(3),
        emissions: [
          { emitter: self, waveform: own, emissionS: 0.2 },
          { emitter: at('peer'), waveform: announceWaveform(6), emissionS: peerEmissionS },
        ],
      });
      const heardSelf = detector.detect(recording, [2]).detections.get(2)!;
      const cancelled = subtractCopy(recording, own, heardSelf.lagSamples, heardSelf.gain, FS);
      const residual = detector.detect(cancelled, [2]).candidates.get(2)!;
      const known = [{ lagSamples: heardSelf.lagSamples, gain: heardSelf.gain, ratio: SELF_LEAK_RATIO, code: 2, tailSamples: SELF_ECHO_S * FS }];
      return {
        cancellationDb: 20 * Math.log10(heardSelf.gain / residual.peak.gain),
        peer: detector.detect(cancelled, [6, 2], known).detections.get(6),
      };
    };
    // A distorting phone loudspeaker leaves a linear canceller at about −26 dB: short of the ~50 dB a
    // neighbour 13 m away would need, so while it sounds a device reports nobody (and no one wrongly).
    const during = listen(0.21);
    assert.ok(during.cancellationDb > 18, `cancellation ${during.cancellationDb} dB`);
    assert.equal(during.peer, undefined);
    // Once its own announce and echoes are over, it hears the neighbour at the right time.
    const after = listen(0.5).peer;
    assert.ok(after, 'neighbour not heard');
    assert.ok(Math.abs(after.lagSamples - trueLag(scene, at('peer'), self, 0.5)) < 1, `${after.lagSamples}`);
  });
});

describe('moving speakers (Doppler)', () => {
  test('a dancer\'s announce is lost at 1.2 m/s unless the recording is read back at the right rate', () => {
    const { scene, at } = field({ listener: [0, 0], dancer: [12, 0] });
    at('dancer').velocity = { x: -1.2, y: 0 };
    const detector = new AnnounceDetector(dsp, FS);
    const recording = renderMix(scene, {
      receiver: at('listener'), windowStartS: 0, length: FS, random: mulberry32(3),
      emissions: [{ emitter: at('dancer'), waveform: announceWaveform(5), emissionS: 0.2 }],
    });
    const lag = trueLag(scene, at('dancer'), at('listener'), 0.2);
    // At rest-rate the copy is 3500 ppm off its reference: its frequencies sit 66 Hz high and its
    // chips drift 0.4 ms out of step, so it no longer correlates at its arrival.
    const still = detector.detect(recording, [5]).detections.get(5);
    assert.ok(!still || Math.abs(still.lagSamples - lag) > 24, `found at rest rate: ${still?.lagSamples} vs ${lag}`);
    const moving = detector.detectMoving(recording, [5], [], () => dopplerRates(2));
    const found = moving.detections.get(5)!;
    assert.ok(Math.abs(found.lagSamples - lag) < 2, `${found.lagSamples} vs ${lag}`);
    // The matching rate is the path's growth over c: the dancer approaches at 1.2 m/s.
    const speed = 343 * (moving.rates.get(5)! - 1);
    assert.ok(Math.abs(speed + 1.2) < 0.05, `radial speed ${speed} m/s`);
    // Standing still, the search keeps rate 1.
    at('dancer').velocity = { x: 0, y: 0 };
    const rest = renderMix(scene, {
      receiver: at('listener'), windowStartS: 0, length: FS, random: mulberry32(3),
      emissions: [{ emitter: at('dancer'), waveform: announceWaveform(5), emissionS: 0.2 }],
    });
    assert.ok(Math.abs(detector.detectMoving(rest, [5], [], () => dopplerRates(2)).rates.get(5)! - 1) < 1e-4);
  });

  test('the rate grid spans the speed bound in 200 ppm steps', () => {
    const rates = dopplerRates(2, 343);
    assert.equal(rates.length, 61);
    assert.ok(Math.abs(rates[30]! - 1) < 1e-12);
    assert.ok(rates[0]! <= 1 - 2 / 343 && rates.at(-1)! >= 1 + 2 / 343);
  });
});

describe('announce colouring (P2P model §16)', () => {
  const ids = ['pa', 'a', 'b', 'c', 'd', 'e'];
  const everyone = new Map(ids.map((id) => [id, new Set(ids.filter((other) => other !== id))]));

  test('neighbours never share a colour; a much louder device gets a slot of its own; slots are staggered', () => {
    const levels = new Map(ids.map((id) => [id, id === 'pa' ? 104 : 72]));
    const colors = assignAnnounceColors(ids, everyone, 3, levels);
    const pa = colors.get('pa')!;
    assert.ok(ids.filter((id) => id !== 'pa').every((id) => colors.get(id)!.slot !== pa.slot), 'the PA shares its slot');
    assert.ok(104 - 72 > NEAR_FAR_DB);
    const keys = ids.map((id) => `${colors.get(id)!.slot}/${colors.get(id)!.code}`);
    assert.equal(new Set(keys).size, ids.length);
    for (let slot = 0; slot < 3; slot++) {
      const offsets = ids.map((id) => colors.get(id)!).filter((color) => color.slot === slot).map((color) => color.offsetS).sort((x, y) => x - y);
      offsets.forEach((offset, index) => assert.equal(offset, index * STAGGER_S));
    }
    assert.ok([...colors.values()].every((color) => !color.conflicted));
    assert.deepEqual(assignAnnounceColors(ids, everyone, 3, levels), colors);
  });

  test('far-apart devices may share a colour; with too few colours, neighbours are flagged', () => {
    const apart = new Map(ids.map((id) => [id, new Set<string>()]));
    const shared = assignAnnounceColors(ids, apart, 1, new Map(), 1);
    assert.ok([...shared.values()].every((color) => color.slot === 0 && color.code === 1 && !color.conflicted));
    const crowded = assignAnnounceColors(ids, everyone, 1, new Map(), 2);
    assert.ok([...crowded.values()].some((color) => color.conflicted));
  });
});
