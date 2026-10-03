// The countryside (400 devices over 1.5 km around a centre stage, 200 on guests' loudspeakers), the
// relay field (P2P §57) planned in process, and every microphone's capture of the program.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Dsp } from 'appx-dsp';
import { ProgramCapture } from '../src/calibration/capture.ts';
import { coarseLocation } from '../src/calibration/run.ts';
import { danceLoop } from '../src/experiments/codec-bench.ts';
import { COUNTRYSIDE_PLANNERS, countrysideRound, planCountryside } from '../src/results/countryside.ts';
import { distanceFromPa } from '../src/transport/compare.ts';
import { COUNTRYSIDE_PHONES, COUNTRYSIDE_RANGE_M, COUNTRYSIDE_SPEAKERS } from '../src/world/countryside.ts';

const { scene, report } = countrysideRound();
const phones = scene.devices.filter((device) => device.kind === 'phone');
const [previous, relay] = COUNTRYSIDE_PLANNERS.map(([label, options]) => planCountryside(scene, report, label, options));
let dsp: Dsp;
before(async () => { dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('appx-dsp/appx-dsp.wasm')))); });

test('the countryside: 400 devices around a centre stage out to 1.5 km, 200 on guests\' loudspeakers', () => {
  assert.equal(scene.devices.length, 400);
  assert.equal(phones.length, COUNTRYSIDE_PHONES);
  assert.equal(scene.devices.filter((device) => device.external).length, COUNTRYSIDE_SPEAKERS);
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  assert.deepEqual([pa.x, pa.y], [0, 0]);
  const distances = phones.map((phone) => distanceFromPa(scene, phone.id));
  assert.ok(Math.max(...distances) <= COUNTRYSIDE_RANGE_M && Math.max(...distances) > 1_400, `${Math.max(...distances)} m`);
  // Scattered in every direction, most of them far from the stage.
  for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    assert.ok(phones.filter((phone) => Math.sign(phone.x) === sx && Math.sign(phone.y) === sy).length >= 40);
  }
  assert.ok(distances.filter((d) => d > 700).length > phones.length / 2);
  // Per band: the PA's treble does not carry to the edge while its bass does.
  const bandsOfPa = (id: string) => new Set(report.observations[id]!.filter((entry) => entry.emitterId === 'pa').map((entry) => entry.band));
  const far = phones.filter((phone) => distanceFromPa(scene, phone.id) > 1_200);
  assert.ok(far.every((phone) => !bandsOfPa(phone.id).has(5)), 'no PA treble at the edge');
  assert.ok(far.filter((phone) => bandsOfPa(phone.id).has(0)).length > far.length / 2, 'the PA\'s bass carries');
});

test('the relay field: zero at the DJ, the PA\'s wavefront to the plateau, then relayed around 0.6 s, at most 1.5 s', () => {
  const delayOf = (id: string) => relay!.plan.delays.get(id);
  const stateOf = (id: string) => relay!.states.get(id);
  assert.equal(relay!.plan.delays.get('pa'), 0);
  // The DJ zone: the PA covers the dance floor.
  assert.ok(phones.filter((phone) => distanceFromPa(scene, phone.id) < 100).every((phone) => ['late', 'unmeasured'].includes(stateOf(phone.id)!)));
  const window = (id: string) => relay!.plan.run.devices.find((entry) => entry.deviceId === id)!.minDelayS ?? 0;
  for (const phone of phones) {
    const delay = delayOf(phone.id);
    if (delay !== undefined) assert.ok(delay <= Math.max(1.5, window(phone.id)) + 1e-9, `${phone.id} ${delay}`);
  }
  // Far out, speakers relay near the plateau instead of following the PA's cone (2.6–4.4 s there).
  const far = phones.filter((phone) => distanceFromPa(scene, phone.id) > 900);
  const relayed = far.filter((phone) => stateOf(phone.id) === 'relay');
  assert.ok(relayed.length >= 0.45 * far.length, `${relayed.length} of ${far.length} relay`);
  const delays = relayed.map((phone) => delayOf(phone.id)!).sort((a, b) => a - b);
  const median = delays[delays.length >> 1]!;
  assert.ok(median > 0.55 && median < 0.9, `median ${median} s`);
  assert.ok(far.filter((phone) => previous!.plan.delays.has(phone.id)).length < 0.2 * far.length);
});

test('speakers are lowered per band rather than excluded, with a budget that grows with the component', () => {
  const count = (p: typeof relay, state: string) => phones.filter((phone) => p!.states.get(phone.id) === state).length;
  const playing = (p: typeof relay) => phones.filter((phone) => p!.plan.delays.has(phone.id)).length;
  assert.ok(count(relay, 'excluded') <= 40 && count(relay, 'incoherent') === 0, `${count(relay, 'excluded')} excluded, ${count(relay, 'incoherent')} incoherent`);
  assert.ok(playing(relay) >= 3 * playing(previous), `${playing(relay)} vs ${playing(previous)} playing`);
  for (const gains of relay!.plan.gains.values()) {
    assert.ok(gains.every((gain) => gain === null || (gain <= 0 && gain >= -24)), JSON.stringify(gains));
  }
  const external = scene.devices.filter((device) => device.external);
  assert.ok(external.filter((device) => relay!.plan.delays.has(device.id)).length >= 0.8 * external.length);
});

test('every microphone times the PA from its own capture of the program, and hears the plan', () => {
  const capture = new ProgramCapture(scene, dsp, danceLoop(12)); // longer than any lag listened to: a program that loops within it is ambiguous
  const { gps } = coarseLocation(scene, scene.devices);
  const gpsOf = (id: string) => gps[scene.devices.findIndex((device) => device.id === id)]!;
  // A phone on the dance floor, one on a guest's loudspeaker, and far ones in two directions.
  const sorted = [...phones].sort((a, b) => distanceFromPa(scene, a.id) - distanceFromPa(scene, b.id));
  const ids = new Set([sorted[5]!.id, phones.find((phone) => phone.external && distanceFromPa(scene, phone.id) > 500)!.id, sorted.at(-1)!.id, sorted[250]!.id]);
  const hosts = capture.timeHostEverywhere(gpsOf, { ids, controlEvery: 1 });
  assert.equal(hosts.length, 4);
  for (const host of hosts) {
    assert.equal(host.falseDetection, false, `${host.id}: nothing found with the PA silent`);
    const timed = host.bands.flatMap((band, k) => (band && host.truth[k] ? [{ k, error: band.propagationS - host.truth[k]!.propagationS, sigma: band.sigmaS }] : []));
    assert.ok(timed.length > 0, `${host.id} at ${Math.round(host.distanceM)} m times the PA`);
    // Within twice the σ it reports (a bass band's correlation peak is 10 ms wide), and under 0.5 ms above 300 Hz.
    for (const { k, error, sigma } of timed) {
      assert.ok(Math.abs(error) <= 2 * sigma, `${host.id} band ${k}: ${error * 1e3} ms, σ ${sigma * 1e3} ms`);
      if (k >= 2) assert.ok(Math.abs(error) < 5e-4, `${host.id} band ${k}: ${error * 1e3} ms`);
    }
  }
  // Listening to the relay field's plan, the first arrival each microphone measures is the model's. (Its
  // delays and masking only: level regulation evens out levels, and where two arrivals a few
  // milliseconds apart come within 10 dB of each other, which one is "first" is ambiguous.)
  const unregulated = planCountryside(scene, report, 'Relay field without level regulation', { regulate: false });
  for (const id of ids) {
    const device = scene.devices.find((entry) => entry.id === id)!;
    const heard = capture.listen(device, unregulated.playback, gpsOf(id));
    assert.ok(heard.measured && heard.predicted, `${id} hears the party`);
    assert.ok(Math.abs(heard.measured.firstS - heard.predicted.firstS) < 2e-3, `${id}: ${heard.measured.firstS} vs ${heard.predicted.firstS}`);
  }
});
