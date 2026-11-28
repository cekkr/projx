// Speaker weights (weights.ts, P2P model §51): leaders, followers that follow the flow, islands, and
// groups; and what following does on the hill compared with planning every speaker.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { before, test } from 'node:test';
import { Dsp } from 'projx-dsp';
import { AcousticPlanner, type SpeakerPlan } from 'projx-node-helper/spatial';
import { bandNoiseDb } from '../src/calibration/render.ts';
import { coarseLocation, runCalibration, type CalibrationReport, type Observation } from '../src/calibration/run.ts';
import { runSoundings } from '../src/calibration/sounding.ts';
import { capabilitiesOf } from '../src/party/alignment.ts';
import { classifySpeakers, DEFAULT_FOLLOW_OPTIONS, followFlow, type FollowOptions } from '../src/party/weights.ts';
import { arrivalsAt, computeField, type Playback } from '../src/world/field.ts';
import { isPrimary, micPosition, type Path } from '../src/world/propagation.ts';
import { hillScene, type Scene } from '../src/world/scene.ts';

let dsp: Dsp;

before(async () => {
  dsp = await Dsp.instantiate(await readFile(fileURLToPath(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
});

const heard = (entries: Array<[string, number, number]>): Observation[] =>
  entries.map(([emitterId, band, relevance]) => ({ emitterId, band, method: 'one-way', propagationS: 0.01, sigmaS: 1e-4, relevance }));

test('leaders carry sound to other points; followers matter only next to themselves; quiet crowds add up', () => {
  const weights = classifySpeakers({
    pa: heard([['pa', 3, 1]]),
    a: heard([['pa', 3, 1], ['a', 3, 0.6]]),
    // The tower is louder than the PA at b's point: it carries sound to b's listeners.
    b: heard([['tower', 3, 1], ['pa', 3, 0.5], ['b', 3, 0.6]]),
    tower: heard([['tower', 3, 1]]),
    // At q, three quiet phones next to it add up to more than half of what q hears.
    q: heard([['q', 3, 1], ['c1', 3, 0.8], ['c2', 3, 0.8], ['c3', 3, 0.8]]),
    c1: heard([['c1', 3, 1]]),
  }, new Set(['pa']));
  assert.equal(weights.get('pa')!.role, 'leader');
  assert.equal(weights.get('tower')!.role, 'leader');
  assert.equal(weights.get('tower')!.at, 'b');
  assert.equal(weights.get('a')!.role, 'follower');
  assert.equal(weights.get('b')!.role, 'follower');
  for (const id of ['c1', 'c2', 'c3']) {
    assert.equal(weights.get(id)!.role, 'group', id);
    assert.equal(weights.get(id)!.groupAt, 'q');
  }
});

interface HillRun {
  scene: Scene;
  report: CalibrationReport;
  /** Speakers audible together (relevance ≥ 0.25) at each reporting microphone. */
  together: Map<string, string[]>;
}

async function hillAt(syncScale: number): Promise<HillRun> {
  const scene = hillScene();
  for (const device of scene.devices) {
    device.syncErrorS *= syncScale;
    device.clockUncertaintyS *= syncScale;
  }
  const { gps, altitude } = coarseLocation(scene, scene.devices);
  const coarse = new Map(scene.devices.map((device, index) => [device.id, { ...gps[index]!, z: altitude[index]! }]));
  const report = runCalibration(scene, dsp, { soundings: runSoundings(scene, dsp, { coarse }) });
  const together = new Map(Object.entries(report.observations).map(([id, list]) =>
    [id, [...new Set(list.filter((entry) => entry.relevance >= 0.25).map((entry) => entry.emitterId))]]));
  return { scene, report, together };
}

/** Plans for the devices, leaving out observations of `unplanned` emitters; returns playback and rows. */
function plan(run: HillRun, unplanned: ReadonlySet<string>): { playback: Map<string, Playback>; rows: number; plans: Map<string, SpeakerPlan> } {
  const { scene, report } = run;
  const planner = new AcousticPlanner();
  for (const device of scene.devices) planner.addMember(device.id, device.kind === 'pa' ? 'host' : 'speaker');
  let rows = 0;
  for (const device of scene.devices) {
    const observations = (report.observations[device.id] ?? []).filter((entry) => !unplanned.has(entry.emitterId))
      .sort((a, b) => b.relevance - a.relevance).slice(0, 32);
    rows += observations.length;
    planner.report(device.id, {
      ...capabilitiesOf(device, scene.paLookaheadS),
      observations: observations.map((entry) => ({
        peerId: entry.emitterId, band: entry.band, propagationNanos: Math.round(entry.propagationS * 1e9),
        sigmaNanos: Math.max(1, Math.round(entry.sigmaS * 1e9)), ageNanos: 0, relevance: entry.relevance,
      })),
    }, 0);
  }
  const plans = planner.solve(0);
  const latencyError = (id: string) => (report.devices.find((device) => device.id === id)?.latency.errorMs ?? 0) / 1000;
  const playback = new Map<string, Playback>();
  for (const device of scene.devices) {
    const entry = plans.get(device.id);
    // Unplanned speakers follow the flow or stay silent; they never play a plan (not even a wavefront one).
    if (device.kind === 'reference' || unplanned.has(device.id) || (!entry && device.kind !== 'pa')) continue;
    playback.set(device.id, { delayS: entry ? entry.delayNanos / 1e9 : 0, gainDb: 0, timingErrorS: device.syncErrorS - latencyError(device.id) });
  }
  return { playback, rows, plans };
}

function follow(run: HillRun, leaders: ReadonlyMap<string, Playback>, options: Partial<FollowOptions> = {}) {
  const { scene } = run;
  const quiet = { ...scene, musicDuringCalibration: false };
  const phones = scene.devices.filter((device) => device.kind === 'phone');
  return followFlow(scene, leaders, phones, (device) => bandNoiseDb(quiet, device, 300, 5_000),
    scene.estimator.phoneSelfDistanceM, { ...DEFAULT_FOLLOW_OPTIONS, ...options });
}

/** True spread of the first arrivals of the playing speakers among `ids` at `id`'s microphone, ms. */
function spreadAt(run: HillRun, id: string, playback: ReadonlyMap<string, Playback>, ids: readonly string[]): number | null {
  const device = run.scene.devices.find((entry) => entry.id === id)!;
  const playing = new Map(ids.filter((other) => playback.has(other)).map((other) => [other, playback.get(other)!]));
  const first = new Map<string, number>();
  for (const arrival of arrivalsAt(run.scene, playing, micPosition(run.scene, device), undefined, {})) {
    if (isPrimary(arrival.kind as Path['kind'])) first.set(arrival.deviceId, Math.min(first.get(arrival.deviceId) ?? Infinity, arrival.timeS));
  }
  const times = [...first.values()];
  return times.length < 2 ? null : (Math.max(...times) - Math.min(...times)) * 1000;
}

test('following the flow needs no clock sync: with ±1.4 ms residuals phones play aligned where §9 keeps them silent', async () => {
  const run = await hillAt(1);
  const weights = classifySpeakers(run.report.observations, new Set(['pa']));
  // On the hill only the PA carries sound to other points; every phone matters next to itself.
  assert.deepEqual([...weights.values()].filter((weight) => weight.role !== 'follower').map((weight) => weight.id), ['pa']);
  const every = plan(run, new Set());
  const followers = new Set([...weights.values()].filter((weight) => weight.role === 'follower').map((weight) => weight.id));
  const leaders = plan(run, followers);
  // The planner's graph shrinks to the leaders' rows.
  assert.ok(leaders.rows < every.rows / 2, `${leaders.rows} vs ${every.rows} rows`);
  const following = follow(run, leaders.playback);
  const playback = new Map(leaders.playback);
  for (const [id, entry] of following) playback.set(id, entry.playback);
  let points = 0;
  for (const [id, ids] of run.together) {
    if (ids.length < 2) continue;
    const planned = spreadAt(run, id, every.playback, ids);
    const followed = spreadAt(run, id, playback, ids);
    if (followed === null) continue;
    points++;
    // Every playing phone that hears the PA is in step with it at its own microphone.
    assert.ok(followed < 0.25, `${id}: ${followed} ms following`);
    // Planning every speaker needs a one-way time the planner can verify, or one within 1 ms to play on
    // the PA's front (PROTOCOL §10.7): at ±1.4 ms most phones stay silent.
    if (planned === null) assert.ok(!every.playback.has(id) || ids.some((other) => !every.playback.has(other)));
  }
  assert.ok(points >= 4, `${points} measured points`);
  assert.ok(following.size >= every.playback.size - 1, `${following.size} following, ${every.playback.size - 1} planned phones`);
});

test('followers follow in level too: capped near the flow they hear, and islands stay out, the map stays as clean as the PA\'s', async () => {
  const run = await hillAt(0.3);
  const leaders = new Map<string, Playback>([['pa', { delayS: 0, gainDb: 0, timingErrorS: 0 }]]);
  const echoes = (playback: ReadonlyMap<string, Playback>) => {
    const field = computeField(run.scene, playback, 40, 30);
    return field.echoDb.filter((value) => value > -10).length / field.echoDb.length;
  };
  const withPlayback = (entries: ReturnType<typeof follow>) => {
    const playback = new Map(leaders);
    for (const [id, entry] of entries) playback.set(id, entry.playback);
    return playback;
  };
  const loud = follow(run, leaders, { levelMarginDb: 100, islands: 'play' });
  const capped = follow(run, leaders);
  assert.ok([...capped.values()].every((entry) => entry.playback.gainDb <= 0 && entry.playback.gainDb >= -24 && !entry.island));
  assert.ok(capped.size >= 4 && capped.size < loud.size, `${capped.size} of ${loud.size}`);
  const pa = echoes(leaders);
  const cappedEchoes = echoes(withPlayback(capped));
  const loudEchoes = echoes(withPlayback(loud));
  // Every phone at full level makes echoes over much of the hill; capped followers barely add any.
  assert.ok(loudEchoes > cappedEchoes + 0.1, `${loudEchoes} vs ${cappedEchoes}`);
  assert.ok(cappedEchoes < pa + 0.08, `${cappedEchoes} vs PA alone ${pa}`);
});

test('a dense crowd of phones is a group: they hear each other more than the flow', async () => {
  // Twelve face-up phones within 10 m, 90 m in front of the PA, on flat quiet ground.
  const scene = hillScene();
  scene.terrain = { ...scene.terrain, hills: [], slopeX: 0, slopeY: 0 };
  scene.reflectors = [];
  scene.structures = [];
  scene.noise = [];
  for (const device of scene.devices) {
    device.syncErrorS *= 0.3;
    device.clockUncertaintyS *= 0.3;
  }
  const { external: _external, ...template } = scene.devices.find((device) => device.id === 'p1')!;
  const crowd = Array.from({ length: 12 }, (_, k) => {
    const radius = 10 * Math.sqrt((k + 0.5) / 12);
    return {
      ...template, id: `c${k}`, name: `c${k}`, x: radius * Math.cos(k * 2.4), y: 90 + radius * Math.sin(k * 2.4), tiltDeg: 90,
      outputLatencyS: 0.05 + 0.01 * (k % 5), syncErrorS: (((k * 7) % 11) - 5) * 0.08e-3, clockUncertaintyS: 0.3e-3,
    };
  });
  scene.devices = [scene.devices.find((device) => device.kind === 'pa')!, scene.devices.find((device) => device.kind === 'reference')!, ...crowd];
  const { gps, altitude } = coarseLocation(scene, scene.devices);
  const coarse = new Map(scene.devices.map((device, index) => [device.id, { ...gps[index]!, z: altitude[index]! }]));
  const report = runCalibration(scene, dsp, { soundings: runSoundings(scene, dsp, { coarse }) });
  const weights = classifySpeakers(report.observations, new Set(['pa']));
  const grouped = crowd.filter((device) => weights.get(device.id)?.role === 'group');
  assert.ok(grouped.length >= 6, [...weights.values()].map((weight) => `${weight.id}:${weight.role}`).join(' '));
  // Planning every phone cannot line them up either: each microphone hears neighbours on all sides, so
  // the planner lowers most of them per band where they conflict (P2P §57.4) rather than excluding them.
  const run: HillRun = { scene, report, together: new Map() };
  const planned = plan(run, new Set());
  const full = crowd.filter((device) => {
    const gains = planned.plans.get(device.id)?.bandGainDb;
    return gains !== undefined && gains.every((gain, band) => gain === 0 || (gain === null && !capabilitiesOf(device, 0).bands[band]));
  });
  assert.ok(full.length <= crowd.length / 2, `${full.length} of ${crowd.length} at full level`);
});
