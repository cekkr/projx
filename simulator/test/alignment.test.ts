// End to end, docs/PROTOCOL.md §9 on the hill: phones join the booth party, a calibration round with
// coded announces measures them, every device reports to the embedded helper's planner, each verifies
// and acknowledges its plan, and the delays they accept line the speakers up where they were measured.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startSimulator, type Simulator } from '../src/server/app.ts';

let simulator: Simulator;

before(async () => {
  simulator = await startSimulator({
    port: 0,
    helperPort: 0,
    calibrationDebounceMs: 300,
    plannerOptions: { debounceNanos: 0, minIntervalNanos: 0 },
  });
});

after(() => simulator.close());

async function eventually<T>(read: () => T, accept: (value: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value).slice(0, 500)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

test('the booth aligns through the helper planner: plans verified, acknowledged, and right at every microphone', async () => {
  const simulation = simulator.simulation;
  // Wait for the plans of a calibration that included every booth phone, and for their acks.
  const view = await eventually(() => simulation.alignment(), (alignment) => {
    const planner = alignment.planner;
    const boothPhones = simulation.parties().find((party) => party.booth)?.phoneIds ?? [];
    return Boolean(planner && planner.planVersion > 0 && boothPhones.length >= 5
      && simulation.report?.deviceIds.length === boothPhones.length + 2
      && planner.speakers.every((speaker) => speaker.state !== 'aligned' || speaker.ackedVersion === speaker.planVersion));
  });

  const planner = view.planner!;
  assert.equal(planner.coherent, true);
  const aligned = planner.speakers.filter((speaker) => speaker.state === 'aligned');
  assert.ok(aligned.length >= 4, JSON.stringify(planner.speakers));
  // Far phones no one hears together with the PA play on its wavefront (§10.3).
  const wavefront = planner.speakers.filter((speaker) => speaker.state === 'wavefront');
  assert.ok(wavefront.length >= 1, JSON.stringify(planner.speakers));
  // Every aligned or wavefront member accepted its plan; whisper playback is a local fallback.
  const accepted = Object.entries(view.devices).filter(([, device]) => device.state === 'accepted').map(([id]) => id);
  assert.equal(accepted.length, aligned.length + wavefront.length);
  assert.ok(accepted.includes('pa'));

  // At every microphone, the speakers audible together now arrive together.
  assert.ok(view.measuredPoints.length >= 3, JSON.stringify(view.measuredPoints));
  for (const point of view.measuredPoints) {
    assert.ok(point.plannedMs < 1, `${point.deviceId}: ${point.plannedMs} ms`);
    assert.ok(point.unalignedMs > 50, `${point.deviceId}: ${point.unalignedMs} ms unaligned`);
  }

  // A phone can also be in sync while following a measured appointment at whisper level.
  const response = await fetch(`${simulator.url}api/state`);
  const state = await response.json() as { phones: Record<string, { sync: string; sessionCode: string | null }> };
  for (const [id, phone] of Object.entries(state.phones)) {
    if (!phone.sessionCode) continue;
    // Silent phones say why (BRIDGE §4): silenced by the planner, covered by the PA, or still waiting.
    const plannerState = view.devices[id]?.plannerState;
    const conflicting = ['excluded', 'incoherent', 'infeasible'].includes(plannerState ?? '');
    const whispering = conflicting && simulation.delivery()?.devices[id]?.plannedMs != null;
    const expected = conflicting ? (whispering ? 'in_sync' : 'standby')
      : accepted.includes(id) ? 'in_sync' : plannerState === 'late' ? 'covered' : 'calibrating';
    await eventually(() => simulation.state().phones as Record<string, { sync: string }>, (phones) => phones[id]!.sync === expected);
    if (whispering) assert.ok(simulation.details(id)!.playback!.softerDb! >= 36);
  }

  // A playing phone's sound check: its plan, its delivery, and what its microphone heard (BRIDGE §4).
  const playing = accepted.find((id) => id !== 'pa')!;
  const details = simulation.details(playing)!;
  const plan = view.devices[playing]!;
  assert.ok(details.playback, JSON.stringify(details));
  assert.ok(Math.abs(details.playback.afterStageMs - plan.targetDelayMs!) < 0.1, JSON.stringify([details.playback, plan]));
  assert.ok(details.playback.timing === 'stage' || details.playback.timing === 'wavefront');
  assert.ok(details.playback.softerDb !== null && details.playback.softerDb >= 0);
  assert.equal(details.delivery?.codec, 'Opus');
  assert.ok(details.room && details.room.speakersHeard! >= 1, JSON.stringify(details.room));
  const nearby = simulation.nearby(playing).joined as { details?: unknown };
  assert.deepEqual(nearby.details, details);
  const field = await fetch(`${simulator.url}api/field?mode=planned`);
  assert.equal(field.status, 200);
  assert.equal(((await field.json()) as { toneDb: number[] }).toneDb.length, 80 * 60);
});

test('following the flow: only the PA is planned, and the phones play in step with it at every microphone', async () => {
  const simulation = simulator.simulation;
  await eventually(() => simulation.report, (report) => Boolean(report && report.deviceIds.length >= 7));
  const every = simulation.alignment().graph;
  simulation.updateSettings({ weighting: 'follow' });
  const view = await eventually(() => simulation.alignment(), (alignment) =>
    alignment.weighting === 'follow' && Object.values(alignment.roles).some((role) => role.following !== null)
    && alignment.measuredPoints.length >= 3);
  assert.equal(view.roles.pa?.role, 'leader');
  const followers = Object.entries(view.roles).filter(([, role]) => role.following !== null).map(([id]) => id);
  assert.ok(followers.length >= 4, JSON.stringify(view.roles));
  // Followers are not planned: nobody reports them as emitters, so the planner's input shrinks.
  assert.ok(view.graph.observations < every.observations, `${view.graph.observations} vs ${every.observations}`);
  for (const point of view.measuredPoints) assert.ok(point.plannedMs < 1, `${point.deviceId}: ${point.plannedMs} ms`);
  // A follower plays as soon as it follows the flow; it needs no plan, and is not offered a wavefront one.
  for (const id of followers) {
    await eventually(() => simulation.alignment().devices[id]?.plannerState, (state) => state !== 'wavefront');
    await eventually(() => simulation.state().phones as Record<string, { sync: string }>, (phones) => phones[id]?.sync === 'in_sync');
  }
  simulation.updateSettings({ weighting: 'every' });
});
