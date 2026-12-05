// Guests' loudspeakers (world/speakers.ts): the catalogue's apertures, placements and aims; where one
// speaker helps or echoes against the PA by power, aperture, aim, and distance (world/coverage.ts);
// and the garden party through calibration, the output check, and the planner.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { coarseLocation, runCalibration } from '../src/calibration/run.ts';
import { runSoundings } from '../src/calibration/sounding.ts';
import { coverageAgainstPa, echoSafeGain, judgedAtHz, marginOverPaDb, sweepScene, sweptSpeaker, wavefrontEchoes } from '../src/world/coverage.ts';
import { gardenScene } from '../src/world/garden.ts';
import { directivityDb, sourceOf } from '../src/world/propagation.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, scaleClockSync } from '../src/world/scene.ts';
import { azimuthOf, coverageDirectivity, externalSpeaker, orderForCoverage, PROBE_BELOW_PROGRAM_DB, SPEAKER_MODELS } from '../src/world/speakers.ts';

let dsp: Dsp;
before(async () => {
  dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
});

const ORIGIN = { x: 0, y: 0, z: 0 };

test('the wavefront sweep compares guest speakers and wall reflections on the same listeners', () => {
  const { scene, pa } = sweepScene();
  scene.reflectors = [{ id: 'wall', name: 'Wall', x1: 20, x2: 20, y1: -10, y2: 150, bottom: 0, top: 8, reflectionDb: -3 }];
  const center = { x: 0, y: 80 };
  const first = sweptSpeaker('bt-party', 80, 'back');
  const second = { ...sweptSpeaker('pa-top', 108, 'back', -6), id: 'second', x: -7 };
  const score = (speakers: readonly typeof first[], reflections: boolean) =>
    wavefrontEchoes(scene, pa, speakers, center, { reflections, radiusM: 18 });
  const direct = score([], false);
  const reflected = score([], true);
  const one = score([first], false);
  const two = score([first, second], false);
  assert.ok(direct.listeners > 0);
  assert.deepEqual([direct.echo, direct.strongEcho, direct.strongPreEcho], [0, 0, 0]);
  assert.ok(reflected.strongEcho > 0, JSON.stringify(reflected));
  assert.ok(one.echo > 0 && two.echo > one.echo, JSON.stringify({ one, two }));
  assert.ok([reflected, one, two].every(({ listeners }) => listeners === direct.listeners));
});

const toward = (azimuthDeg: number, elevationDeg: number) => {
  const a = (azimuthDeg * Math.PI) / 180;
  const e = (elevationDeg * Math.PI) / 180;
  return { x: Math.cos(e) * Math.sin(a), y: Math.cos(e) * Math.cos(a), z: Math.sin(e) };
};

test('a coverage angle gives the pattern order that is 6 dB down at its edge', () => {
  assert.ok(Math.abs(orderForCoverage(180) - 1) < 0.01, 'a cardioid covers 180°');
  assert.ok(Math.abs(orderForCoverage(90) - 4.37) < 0.01);
  assert.equal(orderForCoverage(360), 0);
});

test('a horn has its own horizontal and vertical aperture, in whichever direction it points', () => {
  // Large enough to beam fully at 16 kHz, so the nominal coverage holds.
  const horn = { kind: 'phone' as const, facingDeg: 90, tiltDeg: 0, directivity: coverageDirectivity(90, 40, 2, -40) };
  const at = (azimuth: number, elevation: number) => directivityDb(horn, ORIGIN, toward(azimuth, elevation), 16_000);
  assert.ok(Math.abs(at(90, 0)) < 0.01, 'on axis');
  assert.ok(Math.abs(at(90 + 45, 0) + 6) < 0.1, `−6 dB at 45° sideways, got ${at(135, 0)}`);
  assert.ok(Math.abs(at(90, 20) + 6) < 0.1, `−6 dB at 20° up, got ${at(90, 20)}`);
  assert.ok(at(90 + 20, 0) > -2, 'still loud at 20° sideways');
  // Tilted to face straight up (a speaker on its back), its wide plane holds the vertical and its right
  // side (south, when it faced east); its narrow one the vertical and east.
  const up = { ...horn, tiltDeg: 90 };
  assert.ok(Math.abs(directivityDb(up, ORIGIN, toward(180, 45), 16_000) + 6) < 0.1);
  assert.ok(Math.abs(directivityDb(up, ORIGIN, toward(90, 70), 16_000) + 6) < 0.1);
});

test('a 360° speaker is the same all around and narrow in elevation; equal apertures stay one pattern', () => {
  const ring = { kind: 'phone' as const, facingDeg: 0, tiltDeg: 0, directivity: SPEAKER_MODELS['bt-360'].directivity };
  const around = [0, 90, 180, 270].map((azimuth) => directivityDb(ring, ORIGIN, toward(azimuth, 0), 12_000));
  assert.ok(Math.max(...around) - Math.min(...around) < 1e-9);
  assert.ok(directivityDb(ring, ORIGIN, toward(0, 60), 12_000) < -3);
  assert.equal(coverageDirectivity(120, 120, 0.1, -18).verticalOrder, undefined);
});

test('a placement aims a catalogue speaker by a direction vector, and never above its full level', () => {
  const speaker = externalSpeaker('bt-party', { dx: 1, dy: 0, above: 0.5, aim: { x: -1, y: -1 }, volumeDb: 6 });
  assert.equal(speaker.facingDeg, 225);
  assert.equal(speaker.programLevelDb, SPEAKER_MODELS['bt-party'].programLevelDb, 'a positive volume is ignored');
  assert.equal(speaker.probeLevelDb, speaker.programLevelDb - PROBE_BELOW_PROGRAM_DB);
  const top = externalSpeaker('pa-top', { dx: 0, dy: 0, above: 2, aim: 90, volumeDb: -10 });
  assert.equal(top.kind, 'wired');
  assert.equal(top.codecCutHz, undefined, 'a cable has no codec');
  assert.equal(top.programLevelDb, 114);
  assert.equal(azimuthOf(1, 0), 90);
  assert.equal(sourceOf({ ...gardenScene().devices[2]!, external: top }).codecCutHz, Infinity);
});

test('against the PA, a speaker turned back at it echoes more and reinforces less than one aimed with the flow', () => {
  const { scene, pa } = sweepScene();
  const away = coverageAgainstPa(scene, pa, sweptSpeaker('bt-party', 80, 'away', -6));
  const back = coverageAgainstPa(scene, pa, sweptSpeaker('bt-party', 80, 'back', -6));
  assert.ok(away.reinforced > 3 * back.reinforced, `${away.reinforced} against ${back.reinforced}`);
  assert.ok(back.strongEcho > 1.5 * away.strongEcho, `${back.strongEcho} against ${away.strongEcho}`);
  // A phone 80 m out barely changes anything, whichever way it faces.
  const own = coverageAgainstPa(scene, pa, sweptSpeaker('phone', 80, 'back'));
  assert.ok(own.maxGainDb < 3 && own.strongEcho === 0);
  // An omnidirectional speaker echoes the same whichever way it faces.
  const ring = ['away', 'back'].map((aim) => coverageAgainstPa(scene, pa, sweptSpeaker('bt-360', 80, aim as 'away' | 'back')).strongEcho);
  assert.equal(ring[0], ring[1]);
});

test('the echo-safe level is a fixed margin over the PA at the speaker, so far speakers need more attenuation', () => {
  const { scene, pa } = sweepScene();
  const safe = (distanceM: number, model: 'bt-party' | 'pa-top', aim: 'away' | 'back') =>
    echoSafeGain(scene, pa, (volumeDb) => sweptSpeaker(model, distanceM, aim, volumeDb), { frequencyHz: judgedAtHz(model) })!;
  const near = safe(40, 'bt-party', 'away');
  const far = safe(160, 'bt-party', 'away');
  assert.ok(Math.abs(near.marginDb - far.marginDb) < 3, `margins ${near.marginDb} and ${far.marginDb}`);
  assert.ok(far.gainDb < near.gainDb - 10);
  assert.ok(safe(80, 'bt-party', 'back').marginDb < near.marginDb - 4, 'aimed back it must stay quieter');
  // A PA top 160 m out needs more than §9's −24 dB floor.
  assert.ok(safe(160, 'pa-top', 'away').gainDb < -24);
  assert.ok(marginOverPaDb(scene, pa, sweptSpeaker('pa-top', 80, 'away'), 1_000) > 40);
});

test('the garden: every route is timed by its output check, a subwoofer included', () => {
  const scene = scaleClockSync(gardenScene(), DEFAULT_CLOCK_SYNC_SCALE);
  const { gps, altitude } = coarseLocation(scene, scene.devices);
  const coarse = new Map(scene.devices.map((device, index) => [device.id, { ...gps[index]!, z: altitude[index]! }]));
  const soundings = runSoundings(scene, dsp, { coarse });
  const report = runCalibration(scene, dsp, { soundings });
  for (const device of scene.devices.filter((entry) => entry.kind === 'phone')) {
    const check = soundings.devices.find((entry) => entry.deviceId === device.id)!;
    assert.equal(check.route, device.external?.kind ?? 'own');
    // An external route's estimate is late by its distance from the phone over c (it cancels in playback).
    const route = device.external ? Math.hypot(device.external.dx, device.external.dy, device.external.above - device.above) : 0.1;
    const error = report.devices.find((entry) => entry.id === device.id)!.latency.errorMs!;
    assert.ok(error > -1 && error < (route / 343) * 1000 + 1.5, `${device.name}: latency error ${error} ms`);
  }
  // The subwoofer cannot play the announce band; the check still finds its bass.
  const sub = soundings.devices.find((entry) => entry.deviceId === 'g7')!;
  assert.deepEqual(sub.supportedBands.estimated.slice(2), [false, false, false, false]);
  assert.equal(sub.supportedBands.estimated[0], true);
});
