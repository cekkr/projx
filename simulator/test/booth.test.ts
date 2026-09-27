// The booth scene (docs/PROTOCOL.md §10.4): four phones next to the DJ join through the helper, the DJ
// laptop's Bluetooth seed reaches them one, two, and three hops away, and Bluetooth brings them the
// program before the internet does. Next to the PA they are all in the live zone (`late`, "covered").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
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
