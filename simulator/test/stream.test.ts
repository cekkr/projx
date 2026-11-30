// The program as data (transport/stream.ts): real SWC packets and sized Opus frames, carried by the §10
// delivery model, planned, and decoded with concealment on each phone; and each mesh node's air time.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { oracleCalibration } from '../src/calibration/oracle.ts';
import { danceLoop } from '../src/experiments/codec-bench.ts';
import { planInProcess } from '../src/transport/compare.ts';
import { simulateDelivery } from '../src/transport/delivery.ts';
import { bluetoothLoad, encodeProgram, STREAM_PROFILES, streamToPhones } from '../src/transport/stream.ts';
import { boothScene } from '../src/world/booth.ts';
import { festivalScene } from '../src/world/festival.ts';
import type { Scene } from '../src/world/scene.ts';

let dsp: Dsp;
before(async () => {
  dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
});

const [opus128, opus64, swc16] = STREAM_PROFILES;
const phonesOf = (scene: Scene) => scene.devices.filter((device) => device.kind === 'phone').map((device) => device.id);
/** A shorter run than the model's minute, for test time. */
const short = (scene: Scene): Scene => ({ ...scene, network: { ...scene.network, measureS: 10, playS: 15 } });

test('SWC packets are real: about 50 kbit/s at a 16 kHz core, sizes vary, and the lossless decode is kept', () => {
  const program = danceLoop(4);
  const encoded = encodeProgram(dsp, program, swc16!);
  assert.equal(encoded.packets!.length, 400);
  assert.ok(encoded.kbps > 40 && encoded.kbps < 60, `${encoded.kbps} kbit/s`);
  assert.ok(encoded.maxBytes > encoded.meanBytes);
  assert.equal(encoded.lossless!.length, 400 * 480);
  // Opus is sized, not encoded: constant frames at its bitrate.
  const opus = encodeProgram(dsp, program, opus64!);
  assert.equal(opus.packets, null);
  assert.equal(opus.meanBytes, 80);
});

test('ideal delivery misses nothing, and a phone decodes exactly what was sent', () => {
  const scene = short(festivalScene());
  const report = oracleCalibration(scene);
  const run = streamToPhones(dsp, scene, report, phonesOf(scene), encodeProgram(dsp, danceLoop(4), swc16!), 'ideal', 'datagram');
  const playing = run.phones.filter((phone) => phone.delayMs !== null);
  assert.ok(playing.length > 50);
  for (const phone of playing) {
    assert.equal(phone.missedPercent, 0);
    assert.equal(phone.snrDb, Infinity);
  }
  assert.equal(run.bluetooth.nodes, 0);
});

test('at the festival, halving the bitrate takes load off the cells: fewer frames missed, less air time', () => {
  // The model's full minute: the crowd rush is in it.
  const scene = festivalScene();
  const report = oracleCalibration(scene);
  const phones = phonesOf(scene);
  const program = danceLoop(4);
  const missed = (run: ReturnType<typeof streamToPhones>) => {
    const playing = run.phones.filter((phone) => phone.delayMs !== null);
    return playing.reduce((total, phone) => total + phone.missedPercent, 0) / playing.length;
  };
  const high = streamToPhones(dsp, scene, report, phones, encodeProgram(dsp, program, opus128!), 'internet', 'datagram');
  const low = streamToPhones(dsp, scene, report, phones, encodeProgram(dsp, program, opus64!), 'internet', 'datagram');
  assert.ok(missed(low) < missed(high) / 2, `${missed(low)} % against ${missed(high)} %`);
  const meshHigh = streamToPhones(dsp, scene, report, phones, encodeProgram(dsp, program, opus128!), 'offload', 'datagram');
  const meshLow = streamToPhones(dsp, scene, report, phones, encodeProgram(dsp, program, opus64!), 'offload', 'datagram');
  assert.ok(meshLow.bluetooth.maxKbps < meshHigh.bluetooth.maxKbps * 0.7, JSON.stringify([meshLow.bluetooth, meshHigh.bluetooth]));
  // Concealment: a phone that missed frames decodes them faded, so its SNR is finite but the rest is exact.
  const swc = streamToPhones(dsp, short(scene), report, phones, encodeProgram(dsp, program, swc16!), 'offload', 'datagram');
  const lossy = swc.phones.filter((phone) => phone.missedPercent > 0 && phone.snrDb !== null);
  assert.ok(lossy.length > 0);
  for (const phone of lossy) {
    assert.ok(Number.isFinite(phone.snrDb!), JSON.stringify(phone));
    // Each missed frame costs about its own energy: SNR no worse than the share missed allows, with margin.
    assert.ok(phone.snrDb! > -10 * Math.log10(phone.missedPercent / 100) - 6, JSON.stringify(phone));
  }
});

test('air time: the DJ laptop seeds the booth, and every send is counted once per neighbour that lacked the frame', () => {
  const scene = short(boothScene());
  const phones = phonesOf(scene);
  const run = simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'hybrid', transport: 'datagram' });
  const frames = run.measureFrames + run.playFrames;
  const laptop = run.bluetoothSends.get('host')!;
  // Eager: it pushes every frame to each neighbour that did not have it yet, at most its link count.
  const laptopLinks = run.links.filter(([a, b]) => a === 'host' || b === 'host').length;
  assert.ok(laptop > frames * 0.5 && laptop <= frames * laptopLinks, `${laptop} sends for ${frames} frames`);
  const load = bluetoothLoad(run, { meanBytes: 80 });
  assert.equal(load.maxNode, 'DJ laptop');
  assert.ok(load.maxKbps > 0 && load.maxKbps < 700, JSON.stringify(load));
  // Internet alone uses no Bluetooth.
  const internet = simulateDelivery(scene, scene.network, { deviceIds: phones, mode: 'internet', transport: 'datagram' });
  assert.equal([...internet.bluetoothSends.values()].reduce((a, b) => a + b, 0), 0);
});

test('encoded program metrics use the lighter arrivals when the planner selects that stream', () => {
  const scene = festivalScene();
  const phones = phonesOf(scene);
  const report = oracleCalibration(scene);
  const encoded = encodeProgram(dsp, danceLoop(1), opus128!);
  const network = { ...scene.network, frameS: encoded.profile.frameS, encodeS: encoded.profile.encodeS, bitrateKbps: encoded.kbps };
  const plan = planInProcess({ ...scene, network }, report, phones, 'internet', 'tcp');
  const scores = streamToPhones(dsp, scene, report, phones, encoded, 'internet', 'tcp');
  const lighter = plan.status.speakers.filter((entry) => entry.bandLimited && plan.delays.has(entry.peerId));
  assert.ok(lighter.length > 0, 'the scenario must select at least one lighter stream');
  const run = plan.run.bandLimitedRun!;
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  for (const { peerId } of lighter) {
    const device = scene.devices.find((entry) => entry.id === peerId)!;
    const score = scores.phones.find((entry) => entry.deviceId === peerId)!;
    const bound = run.devices.find((entry) => entry.deviceId === peerId)!.boundS!;
    const deadline = plan.delays.get(peerId)! + pa.outputLatencyS - device.outputLatencyS - (device.external?.latencyS ?? 0) - network.decodeS;
    const missed = run.availability.get(peerId)!.subarray(run.measureFrames).filter((entry) => entry > deadline).length;
    assert.equal(score.boundMs, Math.round(bound * 10_000) / 10);
    assert.equal(score.missedPercent, Math.round(missed / run.playFrames * 10_000) / 100);
  }
});
