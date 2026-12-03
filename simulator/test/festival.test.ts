// End to end at festival scale (docs/PROTOCOL.md §8–§10): 130 phones join the stage's party through the
// reach rule over the embedded helper, the oracle round measures them, delivery sets each phone's
// window, and the helper's planner plans them all: nothing near the PA (the live zone), far phones on
// the PA's wavefront, every delay within the 3 s budget.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startSimulator, type Simulator } from '../src/server/app.ts';
import { distanceFromPa } from '../src/transport/compare.ts';
import { freezeIntervals, playbackStats, simulateDelivery } from '../src/transport/delivery.ts';
import { festivalScene } from '../src/world/festival.ts';

let simulator: Simulator;

before(async () => {
  simulator = await startSimulator({
    port: 0,
    helperPort: 0,
    scene: festivalScene(),
    calibrationDebounceMs: 300,
    plannerOptions: { debounceNanos: 0, minIntervalNanos: 0 },
  });
});

after(() => simulator.close());

async function eventually<T>(read: () => T, accept: (value: T) => boolean, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value).slice(0, 500)}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

test('more than a hundred phones join the stage party and the helper plans every one of them', async () => {
  const simulation = simulator.simulation;
  // The party spreads by reach until no phone outside it is within 100 m of a member.
  const booth = await eventually(() => simulation.parties().find((party) => party.booth), (party) => (party?.phoneIds.length ?? 0) >= 100);
  const status = await eventually(() => simulation.alignment().planner, (planner) => {
    const phones = simulation.parties().find((party) => party.booth)?.phoneIds.length ?? 0;
    return Boolean(planner && simulation.report?.deviceIds.length === phones + 2 && planner.speakers.length === phones + 2
      && planner.speakers.every((speaker) => speaker.state !== 'waiting')
      && planner.speakers.every((speaker) => !['aligned', 'wavefront', 'relay'].includes(speaker.state) || speaker.ackedVersion === speaker.planVersion));
  });
  const phones = simulation.parties().find((party) => party.booth)!.phoneIds;
  assert.ok(phones.length >= 100, `${phones.length} phones in ${booth!.name}`);
  const count = (state: string) => status!.speakers.filter((speaker) => speaker.state === state).length;
  // The DJ zone plays with the DJ set's look-ahead and the booth link (PROTOCOL §10.7): few are late.
  assert.ok(count('late') <= 10, JSON.stringify(status!.speakers.map((speaker) => speaker.state)));
  assert.ok(count('wavefront') >= 1, `${count('wavefront')} on the wavefront`);
  assert.ok(count('relay') >= 10, `${count('relay')} relaying`);
  assert.ok(count('aligned') >= 5, `${count('aligned')} aligned`);
  // Lowered rather than excluded (P2P §57.4): a few at most, where lowering to −24 dB was not enough.
  assert.ok(count('excluded') <= 8, `${count('excluded')} excluded`);

  const delivery = simulation.delivery()!;
  assert.equal(delivery.mode, 'offload');
  assert.equal(delivery.transport, 'datagram');
  const devices = Object.values(delivery.devices);
  const playing = devices.filter((device) => device.plannedMs !== null);
  assert.ok(playing.length >= 60, `${playing.length} playing`);
  for (const device of playing) {
    // At most 1.5 s (the relay field, P2P §57) unless its delivery needs longer, and no earlier than
    // the phone's delivery allows.
    assert.ok(device.plannedMs! <= Math.max(1_500, device.minDelayS! * 1000) + 0.001, JSON.stringify(device));
    assert.ok(device.plannedMs! >= device.minDelayS! * 1000 - 0.001, JSON.stringify(device));
  }
  // On the wavefront, a phone plays when the PA's sound passes it, which is what makes delays grow
  // outwards to seconds. It is timed where its sound goes (P2P §56.3): averaged with its friends'
  // microphones, it can only come earlier than the front at its own position (triangle inequality), and
  // at most 20 ms (the planner's cap, inside the fusion window); never later, to measurement noise.
  for (const device of devices.filter((entry) => entry.state === 'wavefront' && entry.wavefrontMs !== null)) {
    const offset = device.plannedMs! - device.wavefrontMs!;
    assert.ok(offset > -21 && offset < 1, JSON.stringify(device));
  }
  // Beyond 500 m the wavefront would pass 1.5 s: where the PA still carries, phones stop at that ceiling
  // (their bands the PA reaches cut); in the parking lot, where it is faint, they relay at the plateau.
  const far = playing.filter((device) => device.distanceM > 500 && device.distanceM < 1_030);
  assert.ok(far.length >= 10 && far.every((device) => device.plannedMs! > 1_400 && device.plannedMs! <= 1_500.001), JSON.stringify(far.map((device) => device.plannedMs)));
  const parking = playing.filter((device) => device.distanceM >= 1_030);
  assert.ok(parking.length >= 1 && parking.every((device) => device.state === 'relay' && device.plannedMs! < 800), JSON.stringify(parking));
  // The DJ zone plays (PROTOCOL §10.7): phones play right by the DJ set, and every phone the wavefront
  // still outruns is near the stage (a phone that loses too much to promise any delay is late anywhere).
  assert.ok(delivery.summary.nearestPlayingM! < 30, JSON.stringify(delivery.summary));
  for (const device of devices.filter((entry) => entry.state === 'late' && entry.minDelayS !== null)) {
    assert.ok(device.distanceM < 200, JSON.stringify(device));
  }
  assert.ok(delivery.summary.frozenSecondsPerMinute < 1.5, JSON.stringify(delivery.summary));
  assert.ok(delivery.summary.internetPhones < 0.7 * phones.length, JSON.stringify(delivery.summary));

  // A playing phone's own screen says it is in sync; a late one's says the PA covers it, and one whose
  // program cannot arrive in time says so instead (BRIDGE §4).
  const late = devices.find((entry) => entry.state === 'late' && entry.minDelayS !== null)!;
  const undelivered = devices.find((entry) => entry.minDelayS === null && entry.limitedMinDelayS === null);
  const inSync = playing[0]!;
  const screens: Array<[string, string]> = [[inSync.deviceId, 'in_sync'], [late.deviceId, 'covered']];
  if (undelivered) screens.push([undelivered.deviceId, 'no_signal']);
  for (const [id, sync] of screens) {
    // The simulation updates sync states once a second.
    await eventually(() => simulation.nearby(id), (nearby) => (nearby.joined as { sync: string } | null)?.sync === sync);
    const reply = await simulation.bridge(id, 'party.nearby', {});
    assert.ok(reply.ok);
    assert.equal((reply.result.joined as { sync: string } | null)?.sync, sync, id);
  }

  // A relaying phone's sound check is its plan and its delivery, as the dashboard sees them.
  const relaying = playing.find((device) => device.state === 'relay')!;
  await eventually(() => simulation.nearby(relaying.deviceId), (nearby) => (nearby.joined as { sync: string } | null)?.sync === 'in_sync');
  const details = simulation.details(relaying.deviceId)!;
  assert.equal(details.playback?.timing, 'relay');
  // After the stage: after the DJ set plays, which waits for its zone (PROTOCOL §10.7).
  const djSetMs = simulation.alignment().devices.pa!.targetDelayMs ?? 0;
  assert.ok(djSetMs > 0, `the DJ set waits ${djSetMs} ms`);
  assert.ok(Math.abs(details.playback!.afterStageMs - (relaying.plannedMs! - djSetMs)) < 0.1, JSON.stringify([details, relaying, djSetMs]));
  assert.equal(details.delivery!.latencyMs, Math.round(relaying.boundS! * 1000));
  assert.equal(details.delivery!.route, relaying.viaBluetooth >= 0.9 ? 'bluetooth' : relaying.viaBluetooth <= 0.1 ? 'internet' : 'both');
  assert.ok(details.room!.speakersHeard! >= 1);
  // Silent phones show no playback, but still what they receive and hear.
  assert.equal(simulation.details(late.deviceId)!.playback, null);
  assert.equal(simulation.details(late.deviceId)!.delivery!.dropoutsPerMinute, null);
});

test('adaptive bitrate: the dashboard setting re-measures delivery, and screens show the rung each phone receives', async () => {
  const simulation = simulator.simulation;
  simulation.updateSettings({ bitrate: 'adaptive' });
  const view = await eventually(() => simulation.delivery()!, (delivery) => delivery.bitrate === 'adaptive' && delivery.summary.playing > 0);
  assert.ok(view.meshKbps !== null);
  const playing = Object.values(view.devices).find((device) => device.plannedMs !== null)!;
  await eventually(() => simulation.nearby(playing.deviceId), (nearby) => (nearby.joined as { sync: string } | null)?.sync === 'in_sync');
  assert.equal(simulation.details(playing.deviceId)!.delivery!.kbps, view.devices[playing.deviceId]!.kbps);
  assert.ok([128, 96, 64, 48, 32].includes(simulation.details(playing.deviceId)!.delivery!.kbps));
  assert.throws(() => simulation.updateSettings({ bitrate: 'turbo' }), RangeError);
  simulation.updateSettings({ bitrate: 'fixed' });
  await eventually(() => simulation.delivery()!, (delivery) => delivery.bitrate === 'fixed' && delivery.meshKbps === null);
});

test('switching to TCP to every phone freezes more; the comparison covers every mode', async () => {
  const simulation = simulator.simulation;
  const before = simulation.delivery()!.summary;
  simulation.updateSettings({ delivery: 'internet', transport: 'tcp' });
  const after = await eventually(() => simulation.delivery()!, (view) => view.mode === 'internet' && view.summary.playing > 0);
  assert.ok(after.summary.internetPhones > before.internetPhones);
  const lighter = await eventually(
    () => Object.values(simulation.delivery()!.devices).find((entry) => entry.bandLimited && entry.plannedMs !== null),
    (entry) => Boolean(entry && simulation.details(entry.deviceId)?.playback?.bandLimited),
  );
  assert.ok(lighter);
  const { scene } = simulation;
  const phone = scene.devices.find((device) => device.id === lighter.deviceId)!;
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  const phoneIds = simulation.parties().find((party) => party.booth)!.phoneIds;
  const run = simulateDelivery(scene, scene.network, { deviceIds: phoneIds, mode: 'internet', transport: 'tcp' }).bandLimitedRun!;
  const expected = run.devices.find((entry) => entry.deviceId === phone.id)!;
  assert.equal(lighter.kbps, expected.kbps);
  assert.equal(lighter.boundS, expected.boundS);
  assert.equal(lighter.lossFraction, expected.lossFraction);
  const target = simulation.alignment().devices[phone.id]!.targetDelayMs! / 1000;
  assert.equal(lighter.freezes, playbackStats(run, scene.network, phone, target, pa.outputLatencyS).freezes);
  const details = simulation.details(phone.id)!;
  assert.equal(details.delivery!.kbps, expected.kbps);
  assert.equal(details.delivery!.lossPercent, Math.round(expected.lossFraction * 1000) / 10);
  const heard = simulation.listen(phone.x, phone.y, 'planned').speakers.find((entry) => entry.deviceId === phone.id)!;
  assert.deepEqual(heard.freezes, freezeIntervals(run, scene.network, phone, target, pa.outputLatencyS));
  const response = await fetch(`${simulator.url}api/delivery/compare`);
  const outcomes = await response.json() as Array<{ mode: string; transport: string; frozenSecondsPerMinute: number }>;
  assert.equal(outcomes.length, 7);
  const of = (mode: string, transport: string) => outcomes.find((outcome) => outcome.mode === mode && outcome.transport === transport)!;
  assert.ok(of('offload', 'datagram').frozenSecondsPerMinute < of('internet', 'tcp').frozenSecondsPerMinute);
  assert.ok(distanceFromPa(simulation.scene, 'pa') === 0);
  simulation.updateSettings({ delivery: 'offload', transport: 'datagram' });
});

test('periodic have-maps feed real helper plans and the simulated phone Sound check', async () => {
  const scene = festivalScene();
  scene.network.bluetooth.haveMapDelayS = 0.02;
  scene.network.bluetooth.haveMapSnapshots = { intervalS: 0.06, lossFraction: 0.1 };
  const experimental = await startSimulator({ port: 0, helperPort: 0, scene,
    calibrationDebounceMs: 300, plannerOptions: { debounceNanos: 0, minIntervalNanos: 0 } });
  try {
    const simulation = experimental.simulation;
    const status = await eventually(() => simulation.alignment().planner, (planner) =>
      Boolean(planner && planner.speakers.length === 132 && simulation.report?.deviceIds.length === 132 &&
        planner.speakers.every((speaker) => speaker.state !== 'waiting' &&
          (!['aligned', 'wavefront', 'relay'].includes(speaker.state) || speaker.ackedVersion === speaker.planVersion))));
    assert.equal(simulation.parties().find((party) => party.booth)!.phoneIds.length, 130);
    const delivery = simulation.delivery()!;
    assert.ok(delivery.summary.playing >= 100, JSON.stringify(delivery.summary));
    for (const speaker of status!.speakers.filter((entry) => ['aligned', 'wavefront', 'relay'].includes(entry.state))) {
      assert.equal(speaker.bandGainDb?.length, 6);
      assert.ok(speaker.bandGainDb!.every((gain) => gain === null || gain >= -24 && gain <= 0));
    }
    const playing = Object.values(delivery.devices).find((entry) => entry.plannedMs !== null)!;
    assert.ok(playing.plannedMs! >= playing.minDelayS! * 1000 - 0.001);
    await eventually(() => simulation.nearby(playing.deviceId), (nearby) =>
      (nearby.joined as { sync: string } | null)?.sync === 'in_sync');
    assert.equal(simulation.details(playing.deviceId)!.delivery!.latencyMs, Math.round(playing.boundS! * 1000));
  } finally {
    await experimental.close();
  }
});
