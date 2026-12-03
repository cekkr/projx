// The booth scene (docs/PROTOCOL.md §10.4): four phones next to the DJ join through the helper, the DJ
// laptop's Bluetooth seed reaches them one, two, and three hops away, and Bluetooth brings them the
// program before the internet does. Next to the PA they are all in the live zone (`late`, "covered").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { HelperPeer } from '../src/party/helper-peer.ts';
import { startSimulator, type Simulator } from '../src/server/app.ts';
import { simulateDelivery } from '../src/transport/delivery.ts';
import { BOOTH_PHONES, boothScene } from '../src/world/booth.ts';

let simulator: Simulator;

before(async () => {
  simulator = await startSimulator({
    port: 0,
    helperPort: 0,
    scene: boothScene(),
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

const ids = BOOTH_PHONES.map((entry) => entry.id);

test('a late update stays silent and an excluded speaker whispers while it can meet the wavefront', async (t) => {
  const scene = boothScene();
  scene.calibrationMode = 'oracle';
  scene.network.mode = 'ideal';
  const fixture = await startSimulator({ scene, port: 0, helperPort: 0, calibrationDebounceMs: 600_000 });
  t.after(() => fixture.close());
  const host = await HelperPeer.connect(fixture.helperUrl);
  t.after(() => host.close());
  const created = await host.request({ type: 'session.create', planner: 'host', name: 'Test DJ' }, 'session.created');
  const device = scene.devices.find((entry) => entry.id === 'b1')!;
  let peerId: string | undefined;
  host.onMessage((message) => {
    if (message.type !== 'session.peers' || !Array.isArray(message.peers)) return;
    peerId = message.peers.find((peer) => peer.name === device.name)?.peerId;
  });
  const simulation = fixture.simulation;
  const to = await eventually(() => peerId, (value) => value !== undefined);
  simulation.calibrate();
  assert.equal(simulation.alignment().planner, null, 'host-only telemetry stays with the DJ');
  host.send({ type: 'acoustic.plan', to, version: 1, delayNanos: 100_000_000,
    bandGainDb: [null, null, null, 0, null, null], bandDelayNanos: [0, 0, 0, 0, 0, 0] });
  const state = (value: string) => host.send({ type: 'acoustic.state', to, planVersion: 1, state: value });
  const nearby = () => simulation.nearby(device.id).joined as { sessionCode: string; sync: string } | null;
  const audible = () => simulation.listen(device.x, device.y, 'planned').speakers.some((speaker) => speaker.deviceId === device.id);
  state('wavefront');
  const playing = await eventually(nearby, (snapshot) => snapshot?.sync === 'in_sync');
  assert.equal(playing?.sessionCode, created.sessionCode);
  assert.ok(audible());
  state('late');
  await eventually(nearby, (snapshot) => snapshot?.sync === 'covered');
  assert.equal(audible(), false);
  assert.equal(simulation.details(device.id)?.playback, null);
  assert.equal(simulation.alignment().devices[device.id]?.planVersion, 1);
  state('excluded');
  await eventually(nearby, (snapshot) => snapshot?.sync === 'in_sync');
  assert.ok(audible());
  const whisper = simulation.details(device.id)?.playback;
  assert.equal(whisper?.timing, 'wavefront');
  assert.ok(whisper.softerDb! >= 36);
  const levelAtPhone = (mode: 'none' | 'planned') => simulation.listen(device.x, device.y, mode).speakers
    .find((speaker) => speaker.deviceId === device.id)?.levelDb;
  assert.ok(levelAtPhone('none')! - levelAtPhone('planned')! >= 35.9, 'the listener render includes the cut');
  assert.equal(simulation.delivery()?.devices[device.id]?.state, 'wavefront');
  assert.equal(simulation.alignment().devices[device.id]?.plannerState, 'excluded');
  simulation.updateSettings({ delivery: 'internet' });
  simulation.calibrate();
  await eventually(nearby, (snapshot) => snapshot?.sync === 'standby' || snapshot?.sync === 'no_signal');
  assert.equal(audible(), false);
  assert.equal(simulation.details(device.id)?.playback, null);
  simulation.updateSettings({ delivery: 'ideal' });
  const report = simulation.calibrate()!;
  const pa = scene.devices.find((entry) => entry.kind === 'pa')!;
  for (const observation of report.observations[device.id]!) {
    if (observation.emitterId === pa.id) observation.propagationS = 1.6;
  }
  assert.equal(audible(), false, 'a distant wavefront beyond the relay ceiling also stays silent at whisper level');
  assert.equal(simulation.details(device.id)?.playback, null);
  state('wavefront');
  await eventually(nearby, (snapshot) => snapshot?.sync === 'in_sync');
  assert.ok(audible());
  assert.ok(simulation.details(device.id)?.playback?.softerDb === 0);
});

test('the laptop seeds a chain: each booth phone at its hop, and Bluetooth halves the delivery bound', () => {
  const scene = boothScene();
  const hybrid = simulateDelivery(scene, scene.network, { deviceIds: ids, mode: 'hybrid' });
  const internet = simulateDelivery(scene, scene.network, { deviceIds: ids, mode: 'internet' });
  assert.deepEqual(hybrid.links, [['host', 'b1'], ['host', 'b2'], ['b1', 'b2'], ['b2', 'b3'], ['b3', 'b4']]);
  for (const entry of BOOTH_PHONES) {
    const device = hybrid.devices.find((candidate) => candidate.deviceId === entry.id)!;
    const alone = internet.devices.find((candidate) => candidate.deviceId === entry.id)!;
    assert.equal(device.hopsFromHost, entry.hops, entry.id);
    assert.equal(device.route, 'internet');
    // Most frames come first over Bluetooth, and the bound falls well under the cell's.
    assert.ok(device.viaBluetooth > 0.5, `${entry.id} ${device.viaBluetooth}`);
    assert.ok(device.boundS! < 0.75 * alone.boundS!, `${entry.id} ${device.boundS} against ${alone.boundS}`);
    assert.equal(alone.viaBluetooth, 0);
  }
  // Offload keeps the far end of the chain off the cell: it relays what its neighbour feeds it.
  const offload = simulateDelivery(scene, scene.network, { deviceIds: ids, mode: 'offload' });
  assert.equal(offload.devices.find((device) => device.deviceId === 'b4')!.route, 'relay');
  assert.ok(offload.cells[0]!.subscribers < ids.length);
});

test('the four phones join the booth party and the PA covers them', async () => {
  const simulation = simulator.simulation;
  await eventually(() => simulation.parties().find((party) => party.booth), (party) => ids.every((id) => party?.phoneIds.includes(id)));
  const delivery = await eventually(() => simulation.delivery(), (view) => Boolean(view && ids.every((id) => view.devices[id]?.state && view.devices[id]!.state !== 'waiting')));
  assert.equal(delivery!.mode, 'hybrid');
  assert.equal(delivery!.transport, 'datagram');
  for (const id of ids) {
    // In the live zone: the phone's program cannot beat the PA's sound, so it stays silent.
    assert.equal(delivery!.devices[id]!.state, 'late', id);
    assert.ok(delivery!.devices[id]!.viaBluetooth > 0.5, id);
  }
  assert.equal(delivery!.summary.late, ids.length);
});

test('a covered phone can audition the noisy DJ set and leaving ends access', async () => {
  const { simulation, url } = simulator;
  const phone = ids[0]!;
  await eventually(() => simulation.details(phone), (details) => details?.simulatorAudio === true);
  const listen = async () => (await fetch(`${url}api/bridge?device=${phone}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'simulator.listen' }),
  })).json() as Promise<{ ok: boolean; result?: { waveBase64: string }; error?: { code: string } }>;

  const reply = await listen();
  assert.equal(reply.ok, true);
  const wave = Buffer.from(reply.result!.waveBase64, 'base64');
  assert.equal(wave.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wave.readUInt16LE(20), 1, 'integer PCM');
  assert.equal(wave.readUInt16LE(22), 1, 'mono');
  assert.equal(wave.readUInt32LE(24), 48_000);
  assert.equal(wave.length, 44 + 4 * 48_000 * 2);
  assert.equal(wave.readInt16LE(44), 0);
  assert.equal(wave.readInt16LE(wave.length - 2), 0);
  let peak = 0;
  let energy = 0;
  for (let offset = 44; offset < wave.length; offset += 2) {
    const sample = wave.readInt16LE(offset) / 32767;
    energy += sample * sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  assert.ok(peak <= 0.181 && energy > 0.01, 'bounded, non-silent audio');
  assert.equal(simulation.details(phone)?.playback, null, 'the monitor does not make the covered speaker play');
  simulation.leave(phone);
  assert.equal((await listen()).error?.code, 'simulator_audio_unavailable');
});
