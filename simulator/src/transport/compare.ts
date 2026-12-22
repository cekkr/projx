// What each way of delivering the program would give the party (docs/PROTOCOL.md §10): for every
// delivery mode and internet transport, the phones' delivery bounds become their delay windows, the §9
// planner (the helper's, run in process) plans them, and the planned delays are played against the
// arrivals. Pure; the live party runs the chosen mode through the real helper instead.

import { AcousticPlanner, type AcousticStatus, type AlignmentState, type ChannelLayout, type ChannelMix, type HostSides, type PlannerOptions } from 'projx-node-helper/spatial';
import type { CalibrationReport } from '../calibration/run.ts';
import { arrivalObservations, capabilitiesOf, deliveryWindow } from '../party/alignment.ts';
import { firstArrival } from '../calibration/run.ts';
import { PROGRAM_FREQUENCY_HZ } from '../world/field.ts';
import { micPosition, propagate, sourceOf } from '../world/propagation.ts';
import type { Scene } from '../world/scene.ts';
import { playbackStats, programRun, simulateDelivery, type DeliveryMode, type DeliveryRun, type Transport } from './delivery.ts';

export interface DeliverySummary {
  /** Phones in the party, and those playing (with a plan). */
  phones: number;
  playing: number;
  /** Phones the planner found too late for the wavefront (the live zone, §10.2). */
  late: number;
  /** Phones whose delivery promises no delay at all (too many frames lost, no Bluetooth to fill in). */
  undelivered: number;
  /** The live zone: the nearest playing phone and the farthest late one it has a bound for, metres. */
  nearestPlayingM: number | null;
  farthestLateM: number | null;
  /** The longest planned delay, ms (the §10.1 budget is 3 000). */
  maxDelayMs: number | null;
  /** Mean frozen time per playing phone, seconds per minute, and phones that froze at all. */
  frozenSecondsPerMinute: number;
  phonesFreezing: number;
  /** Mean share of frames that came over Bluetooth first, over playing phones. */
  viaBluetooth: number;
  /** Phones taking the internet stream, and the busiest cell's peak load. */
  internetPhones: number;
  peakCellLoad: number;
}

export interface DeliveryOutcome extends DeliverySummary {
  mode: DeliveryMode;
  transport: Transport;
}

/** Horizontal distance from the PA, metres. */
export function distanceFromPa(scene: Scene, id: string): number {
  const pa = scene.devices.find((device) => device.kind === 'pa');
  const device = scene.devices.find((entry) => entry.id === id);
  return pa && device ? Math.hypot(device.x - pa.x, device.y - pa.y) : 0;
}

/** The PA's wavefront at each phone: when its program's first arrival reaches the phone, seconds. */
export function wavefrontDelays(scene: Scene, ids: readonly string[]): Map<string, number> {
  const pa = scene.devices.find((device) => device.kind === 'pa');
  const delays = new Map<string, number>();
  if (!pa) return delays;
  for (const id of ids) {
    const device = scene.devices.find((entry) => entry.id === id);
    const first = device && firstArrival(propagate(scene, sourceOf(pa), micPosition(scene, device), PROGRAM_FREQUENCY_HZ, {}));
    if (first) delays.set(id, first.delayS);
  }
  return delays;
}

/** Scores a delivery run against the delays phones play at and the planner's states. */
export function summarizeDelivery(
  scene: Scene,
  run: DeliveryRun,
  delays: ReadonlyMap<string, number>,
  states: ReadonlyMap<string, AlignmentState | string>,
  bandLimited: ReadonlySet<string>,
): DeliverySummary {
  const pa = scene.devices.find((device) => device.kind === 'pa');
  const paLatency = pa?.outputLatencyS ?? 0;
  let frozen = 0;
  let freezing = 0;
  let bluetooth = 0;
  const playingDistances: number[] = [];
  const lateDistances: number[] = [];
  for (const entry of run.devices) {
    const device = scene.devices.find((candidate) => candidate.id === entry.deviceId);
    if (!device) continue;
    if (states.get(device.id) === 'late' && (entry.minDelayS !== null || entry.limitedMinDelayS !== null)) {
      lateDistances.push(distanceFromPa(scene, device.id));
    }
    const delay = delays.get(device.id);
    if (delay === undefined) continue;
    playingDistances.push(distanceFromPa(scene, device.id));
    const selected = programRun(run, bandLimited.has(device.id));
    const stats = playbackStats(selected, scene.network, device, delay, paLatency);
    frozen += stats.frozenFraction * 60;
    if (stats.freezes > 0) freezing++;
    const delivered = selected === run ? entry : selected.devices.find((candidate) => candidate.deviceId === device.id)!;
    bluetooth += delivered.viaBluetooth;
  }
  const playing = playingDistances.length;
  const planned = [...delays.values()];
  return {
    phones: run.devices.length,
    playing,
    late: run.devices.filter((entry) => states.get(entry.deviceId) === 'late').length,
    undelivered: run.devices.filter((entry) => entry.minDelayS === null && entry.limitedMinDelayS === null).length,
    nearestPlayingM: playing ? Math.round(Math.min(...playingDistances)) : null,
    farthestLateM: lateDistances.length ? Math.round(Math.max(...lateDistances)) : null,
    maxDelayMs: planned.length ? Math.round(Math.max(...planned) * 1000) : null,
    frozenSecondsPerMinute: playing ? round(frozen / playing, 2) : 0,
    phonesFreezing: freezing,
    viaBluetooth: playing ? round(bluetooth / playing, 3) : 0,
    // Ideal delivery uses no network at all.
    internetPhones: run.mode === 'ideal' ? 0
      : run.devices.filter((entry) => (entry.route === 'internet' || entry.route === 'feeder') && entry.cellId).length,
    peakCellLoad: Math.max(0, ...run.cells.map((cell) => cell.peakLoad)),
  };
}

/** One mode planned in process: the delivery run, the plans, and the planner's status. */
export interface InProcessPlan {
  run: DeliveryRun;
  /** Planned common delay per member, seconds. */
  delays: Map<string, number>;
  /** Planned band gains per member (dB, null muted). */
  gains: Map<string, Array<number | null>>;
  /** Channel mixes of a stereo or surround program (PROTOCOL §11.3); a member without one plays the downmix. */
  mixes: Map<string, ChannelMix>;
  status: AcousticStatus;
  /** The party level the planner regulated to (PROTOCOL §9.4 step 10), dB SPL per band; null when it regulated nothing. */
  partyLevelDb: number | null;
}

/**
 * Delivers and plans the party's phones in process, as the helper would: `report`'s observations, the
 * PA as host, the floor reference as a listener, and each phone's window from its delivery bound.
 * `plannerOptions` overrides the helper's defaults (`equalize: false` plans delays only). `channels`: the
 * host's program layout and each phone's times from its two sides (PROTOCOL §11.2).
 */
export function planInProcess(
  scene: Scene,
  report: CalibrationReport,
  phoneIds: readonly string[],
  mode: DeliveryMode,
  transport: Transport,
  plannerOptions: Partial<PlannerOptions> = {},
  channels?: { layout: ChannelLayout; sides: ReadonlyMap<string, HostSides> },
): InProcessPlan {
  const pa = scene.devices.find((device) => device.kind === 'pa');
  const reference = scene.devices.find((device) => device.kind === 'reference');
  const members = [pa, reference, ...phoneIds.map((id) => scene.devices.find((device) => device.id === id))]
    .filter((device) => device !== undefined);
  const ids = new Set(members.map((device) => device.id));
  const peerIdOf = (id: string) => (ids.has(id) ? id : undefined);
  const run = simulateDelivery(scene, scene.network, { deviceIds: phoneIds, mode, transport });
  const planner = new AcousticPlanner(plannerOptions);
  for (const device of members) {
    planner.addMember(device.id, device.kind === 'pa' ? 'host' : 'speaker');
    const entry = run.devices.find((candidate) => candidate.deviceId === device.id);
    const window = device.kind === 'phone' && mode !== 'ideal'
      ? deliveryWindow(entry, scene.network.maxDelayS, scene.network.bandLimited?.bands)
      : { minDelayS: 0, maxDelayS: scene.network.maxDelayS };
    planner.report(device.id, {
      ...capabilitiesOf(device, scene.paLookaheadS, undefined, window),
      observations: arrivalObservations(report.observations[device.id] ?? [], peerIdOf, pa?.id),
      ...(report.hostInaudible?.includes(device.id) ? { hostInaudible: true } : {}),
      ...(report.bandLevelDb?.[device.id] ? { bandLevelDb: report.bandLevelDb[device.id] } : {}),
      ...(channels && device === pa ? { channelLayout: channels.layout } : {}),
      ...(channels?.sides.has(device.id) ? { hostSides: channels.sides.get(device.id)! } : {}),
    }, 0);
  }
  const plans = planner.solve(0);
  return {
    run,
    delays: new Map([...plans].map(([id, plan]) => [id, plan.delayNanos / 1e9])),
    gains: new Map([...plans].map(([id, plan]) => [id, [...plan.bandGainDb]])),
    mixes: new Map([...plans].flatMap(([id, plan]) => (
      plan.channelGain && plan.channelDelayNanos ? [[id, { gains: plan.channelGain, delaysNanos: plan.channelDelayNanos }] as const] : []))),
    status: planner.status(),
    partyLevelDb: planner.partyLevelDb,
  };
}

/** Every mode and transport for the party's phones, planned in process (`planInProcess`). */
export function compareDelivery(
  scene: Scene,
  report: CalibrationReport,
  phoneIds: readonly string[],
  options: { modes: readonly DeliveryMode[]; transports: readonly Transport[] },
): DeliveryOutcome[] {
  const outcomes: DeliveryOutcome[] = [];
  for (const transport of options.transports) {
    for (const mode of options.modes) {
      if (mode === 'ideal' && transport !== options.transports[0]) continue;
      const { run, delays, status } = planInProcess(scene, report, phoneIds, mode, transport);
      const phoneDelays = new Map([...delays].filter(([id]) => phoneIds.includes(id)));
      const states = new Map(status.speakers.map((speaker) => [speaker.peerId, speaker.state]));
      const bandLimited = new Set(status.speakers.filter((speaker) => speaker.bandLimited).map((speaker) => speaker.peerId));
      outcomes.push({ mode, transport, ...summarizeDelivery(scene, run, phoneDelays, states, bandLimited) });
    }
  }
  return outcomes;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
