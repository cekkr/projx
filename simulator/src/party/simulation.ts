// The live simulation: the scene, the parties on the helper (the DJ app's and virtual ones), the
// simulated phones and their party membership, the calibration of the booth party (with each device's
// output check), and the booth's spatial alignment (docs/PROTOCOL.md §9): after each calibration every
// booth device reports to the party's planner (the helper by default) and executes the plan it accepts.
// With `weighting: 'follow'` (P2P model §51) only leaders are planned and the other speakers follow the
// leaders' flow at their microphones. Program delivery (docs/PROTOCOL.md §10) sets each phone's earliest
// delay and shows where the program would freeze. It answers the simulated phones' bridge calls
// (docs/BRIDGE.md) the way native code would.

import type { Dsp } from 'projx-dsp';
import { describePlayer, normalizeSnapshot } from 'projx-mobile-ui/party';
import { isSessionCode } from 'projx-node-helper/protocol';
import { BAND_COUNT, DEFAULT_PLANNER_OPTIONS, parseAcousticStatus, type AcousticStatus } from 'projx-node-helper/spatial';
import { measureAmbience, type Ambience } from '../calibration/ambience.ts';
import { ProgramCapture } from '../calibration/capture.ts';
import { bandNoiseDb } from '../calibration/render.ts';
import { oracleCalibration } from '../calibration/oracle.ts';
import { coarseLocation, runCalibration, type CalibrationOptions, type CalibrationReport } from '../calibration/run.ts';
import { runSoundings, type SoundingReport } from '../calibration/sounding.ts';
import { danceLoop } from '../experiments/codec-bench.ts';
import { waveFile } from '../experiments/metrics.ts';
import { movingCarAudition } from '../experiments/moving-car.ts';
import { compareDelivery, distanceFromPa, summarizeDelivery, wavefrontDelays, type DeliveryOutcome, type DeliverySummary } from '../transport/compare.ts';
import {
  DEFAULT_ADAPTIVE, DELIVERY_MODES, freezeIntervals, playbackStats, programRun, simulateDelivery, TRANSPORTS, type DeliveryDevice, type DeliveryMode, type DeliveryRun, type PlaybackStats, type Transport,
} from '../transport/delivery.ts';
import { listenerTaps, renderResponses } from '../world/auralize.ts';
import { arrivalsAt, computeField, type FieldMap, type Playback } from '../world/field.ts';
import { groundUnder, isPrimary, micPosition, sourceOf, type Path } from '../world/propagation.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, hillScene, LISTENER_HEIGHT_M, PROBES, type Device, type Scene } from '../world/scene.ts';
import { heightAt, onGround } from '../world/terrain.ts';
import { AlignmentClient, audibleTogether, capabilitiesOf, deliveryWindow, type DeliveryWindow, type DeviceAlignment } from './alignment.ts';
import { HelperError, HelperPeer } from './helper-peer.ts';
import { nearbySets, type PartyFootprint } from './reach.ts';
import { privatePeerMap, type LocatedPeer } from './peer-map.ts';
import { classifySpeakers, followFlow, type Following, type SpeakerWeight } from './weights.ts';

/**
 * docs/BRIDGE.md §4. `covered`: the planner found the phone late for the PA's wavefront (§10.2), so it
 * stays silent; `standby`: the planner silenced it (another speaker plays for its listeners);
 * `no_signal`: its delivery promises no delay at all.
 */
export type SyncState = 'joining' | 'calibrating' | 'in_sync' | 'covered' | 'standby' | 'no_signal';
/** Planner states that silence a speaker because another plays for its listeners. */
const SILENCED = new Set(['excluded', 'incoherent', 'infeasible']);
/** Planner states a playing phone's screen names (BRIDGE §4 `details.playback.timing`). */
const TIMINGS: Record<string, 'stage' | 'wavefront' | 'relay'> = { aligned: 'stage', wavefront: 'wavefront', relay: 'relay' };
/** The program's codec as the phone's screen names it (PROTOCOL §10: Opus; the delivery model's frames). */
const PROGRAM_CODEC = 'Opus';
const AUDITION_SECONDS = 4;
const AUDITION_LEVEL = 0.18;
const WHISPER_GAIN_DB = -36;
const WHISPER_NEAR_LEVEL_DB = 65;

/** A joined phone's sound check (docs/BRIDGE.md §4 `details`). */
export interface PhoneDetails {
  /** The native debug link can audition the simulated booth at this phone. */
  simulatorAudio?: true;
  playback: { afterStageMs: number; timing: 'stage' | 'wavefront' | 'relay' | null; softerDb: number | null; bandLimited?: boolean } | null;
  delivery: {
    route: 'internet' | 'bluetooth' | 'both' | 'offline'; codec: string; kbps: number; latencyMs: number | null;
    bluetoothPercent: number; lossPercent: number;
    /** At the delay it plays; null when it does not play. */
    dropoutsPerMinute: number | null;
  } | null;
  room: { noiseDb: number | null; speakersHeard: number | null } | null;
}
/** `planned`: the §9 delays the devices accepted from the planner. */
export type PlaybackMode = 'planned' | 'estimated' | 'ideal' | 'none';
export const PLAYBACK_MODES: readonly PlaybackMode[] = ['planned', 'estimated', 'ideal', 'none'];
/** A playback mode, or the PA alone (to hear what the other speakers add). */
export type ListenMode = PlaybackMode | 'pa';
export const LISTEN_MODES: readonly ListenMode[] = [...PLAYBACK_MODES, 'pa'];

/** What a listener hears at one point (see Simulation.listen). */
export interface ListenView {
  mode: ListenMode;
  point: { x: number; y: number };
  sampleRate: number;
  /** The earliest arrival at the listener after the program's reference instant, ms. */
  firstArrivalMs: number;
  facingDeg: number;
  /** Length of the delivery run's played part, seconds (freezes repeat with this period); 0 without one. */
  playS: number;
  speakers: Array<{
    deviceId: string;
    name: string;
    kind: string;
    /** The external speaker it plays through, if any. */
    route: string | null;
    /** Its playback delay, and its first arrival after the earliest speaker's, ms. */
    delayMs: number;
    offsetMs: number;
    /** Its level at the listener, dB SPL. */
    levelDb: number;
    /** When its program is frozen, [start, end) seconds into the played part. */
    freezes: Array<[number, number]>;
    /** Stereo impulse response at `sampleRate`, little-endian Float32, base64. */
    left: string;
    right: string;
  }>;
}
/**
 * `every`: every speaker reports and is planned (§9 as specified). `follow`: only leaders are planned;
 * followers follow the leaders' flow in time and level (P2P model §51).
 */
export type Weighting = 'every' | 'follow';
/** `fixed`: one stream at the network's bitrate; `adaptive`: the ladder of PROTOCOL §10.6 (DEFAULT_ADAPTIVE). */
export type Bitrate = 'fixed' | 'adaptive';
export const BITRATES: readonly Bitrate[] = ['fixed', 'adaptive'];
export const WEIGHTINGS: readonly Weighting[] = ['every', 'follow'];

interface PhoneState {
  peer: HelperPeer | null;
  alignment: AlignmentClient | null;
  sessionCode: string | null;
  sync: SyncState;
  joinedAt: number;
  pending: boolean;
  /** Last time an open phone UI polled; such phones are driven by the UI, not the auto player. */
  uiSeenAt: number;
  declined: Set<string>;
}

interface VirtualHost {
  peer: HelperPeer;
  sessionCode: string;
  name: string;
  x: number;
  y: number;
  booth: boolean;
  /** The booth PA's side of the alignment, as the DJ app does it. */
  alignment: AlignmentClient | null;
}

/** The floor reference: a microphone at the listening point that joins the booth party to report. */
interface ListenerState {
  peer: HelperPeer | null;
  alignment: AlignmentClient | null;
  sessionCode: string | null;
  pending: boolean;
}

export interface PartyView {
  sessionCode: string;
  name: string;
  x: number;
  y: number;
  source: 'dj-app' | 'virtual';
  booth: boolean;
  speakerCount: number;
  /** Scene phones joined to this party. */
  phoneIds: string[];
}

export interface SessionSource {
  sessions(): Array<{ code: string; hostPeerId: string; members: Array<{ peerId: string; role: string; name: string }> }>;
  /** The helper planner's last `acoustic.status` for a session (in-process; the DJ app gets its own). */
  plannerStatus?(code: string): AcousticStatus | null;
}

export interface SimulationOptions {
  /** Development experiments can replace microphone rendering; no oracle data enters estimators. */
  calibrationOptions?: (scene: Scene, dsp: Dsp) => CalibrationOptions;
  /** Disable audible output checks for ultrasonic-only experiments. */
  outputCheck?: boolean;
  helperUrl: string;
  helper: SessionSource;
  dsp: Dsp;
  scene?: Scene;
  now?: () => number;
  /** Delay between a booth membership or scene change and the calibration it triggers. */
  calibrationDebounceMs?: number;
}

export interface Settings {
  autoPlayers: boolean;
  playback: PlaybackMode;
  weighting: Weighting;
  /** Each device sounds its output check (one chirp per band) when it joins. */
  outputCheck: boolean;
  /** How the program reaches the phones, and over which internet transport (docs/PROTOCOL.md §10). */
  delivery: DeliveryMode;
  transport: Transport;
  /** One stream for everyone, or adaptive bitrate (PROTOCOL §10.6). */
  bitrate: Bitrate;
}

/** The booth party's program delivery as the simulator sees it (docs/PROTOCOL.md §10). */
export interface DeliveryView {
  mode: DeliveryMode;
  transport: Transport;
  bitrate: Bitrate;
  /** The rung the Bluetooth mesh carried, kbit/s; null with one stream or no mesh. */
  meshKbps: number | null;
  computeMs: number;
  summary: DeliverySummary;
  cells: DeliveryRun['cells'];
  links: DeliveryRun['links'];
  devices: Record<string, DeliveryDevice & PlaybackStats & {
    distanceM: number;
    /** When the PA's sound passes the phone (after its look-ahead, PROTOCOL §10.7), ms. */
    wavefrontMs: number | null;
    /** The delay it plays at (accepted plan), ms, and the planner's state for it. */
    plannedMs: number | null;
    bandLimited: boolean;
    state: string | null;
  }>;
}

/** The booth's alignment as the simulator sees it. */
export interface AlignmentView {
  /** The helper planner's `acoustic.status`, when the booth DJ is simulated (the DJ app gets its own). */
  planner: AcousticStatus | null;
  /** Each booth device's plan, and the planner's view of it when the helper plans for a simulated DJ. */
  devices: Record<string, DeviceAlignment & { plannerState: string | null }>;
  /** Spread of the playing speakers' first arrivals at the listening point with the planned delays, ms. */
  listeningPointSpreadMs: number | null;
  /**
   * At every reporting microphone, the true spread of the first arrivals of the playing speakers it
   * measured and that are audible together there (what §9 aligns), ms, with the planned delays and
   * without alignment.
   */
  measuredPoints: Array<{ deviceId: string; speakers: string[]; plannedMs: number; unalignedMs: number }>;
  weighting: Weighting;
  /** Each speaker's weight and role, and how a follower follows (P2P model §51). */
  roles: Record<string, SpeakerWeight & { following: null | { flowFrom: string; gainDb: number } }>;
  /** What the planner is given: members reporting and observations in all reports. */
  graph: { members: number; observations: number };
}

const UI_TIMEOUT_MS = 5_000;
const VIRTUAL_SYNC_MS = 3_000;

type BridgeReply = { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: string; message: string } };

export class Simulation {
  scene: Scene;
  readonly settings: Settings;
  readonly #options: SimulationOptions;
  readonly #now: () => number;
  readonly #phones = new Map<string, PhoneState>();
  readonly #hosts = new Map<string, VirtualHost>();
  readonly #listener: ListenerState = { peer: null, alignment: null, sessionCode: null, pending: false };
  #plannerStatus: AcousticStatus | null = null;
  /** Each device's scene clock-sync residual and uncertainty, before `clockSyncScale`. */
  readonly #baseSync = new Map<string, { errorS: number; uncertaintyS: number }>();
  #clockSyncScale = DEFAULT_CLOCK_SYNC_SCALE;
  #boothPending = false;
  #report: CalibrationReport | null = null;
  #calibratedSessionCode: string | null = null;
  #carAudition: Float32Array | undefined;
  /** The last output checks, and the members and scene revision they were run for. */
  #soundings: { key: string; report: SoundingReport } | null = null;
  #sceneRevision = 0;
  #weights = new Map<string, SpeakerWeight>();
  /** Speakers that can follow the flow (followers that are not islands). */
  #followers = new Set<string>();
  #graph = { members: 0, observations: 0 };
  #calibratedMembers = '';
  #calibrationTimer: ReturnType<typeof setTimeout> | undefined;
  #field = new Map<PlaybackMode, FieldMap>();
  #listen: { key: string; delivery: DeliveryView | null; view: ListenView } | null = null;
  #delivery: DeliveryRun | null = null;
  /** Also keyed on the planner's status: a round where every phone is `late` sends no plan, so no ack bumps the version. */
  #deliveryView: { version: number; status: AcousticStatus | null; view: DeliveryView } | null = null;
  #comparison: { version: number; outcomes: DeliveryOutcome[] } | null = null;
  #wavefront = new Map<string, number>();
  /** Each phone's last ambience measurement, and the state version it was taken at. */
  readonly #ambience = new Map<string, { version: number; ambience: Ambience }>();
  #terrainGrid: { nx: number; ny: number; heights: number[] } | null = null;
  #tick: ReturnType<typeof setInterval> | undefined;
  #stopped = false;
  /** Bumped whenever the field map or the report changes, so the dashboard knows to refetch. */
  #version = 0;

  constructor(options: SimulationOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => performance.now());
    this.scene = options.scene ?? hillScene();
    this.settings = {
      autoPlayers: true, playback: 'planned', weighting: 'every', outputCheck: true,
      delivery: this.scene.network.mode, transport: this.scene.network.transport,
      bitrate: this.scene.network.adaptive ? 'adaptive' : 'fixed',
    };
    if (options.outputCheck !== undefined) this.settings.outputCheck = options.outputCheck;
    for (const device of this.scene.devices) {
      this.#baseSync.set(device.id, { errorS: device.syncErrorS, uncertaintyS: device.clockUncertaintyS });
      device.syncErrorS *= this.#clockSyncScale;
      device.clockUncertaintyS *= this.#clockSyncScale;
    }
    for (const device of this.scene.devices.filter((entry) => entry.kind === 'phone')) {
      this.#phones.set(device.id, {
        peer: null, alignment: null, sessionCode: null, sync: 'joining', joinedAt: 0, pending: false, uiSeenAt: -Infinity, declined: new Set(),
      });
    }
  }

  /** Opens the virtual parties and starts the once-a-second update loop. */
  async start(): Promise<void> {
    for (const party of this.scene.parties) {
      await this.#openHost(party.id, party.name, party.x, party.y, false);
    }
    await this.update();
    // A failed step (a helper connection that timed out while the embedded planner solved hundreds of
    // members on the same event loop) is retried on the next tick rather than ending the process.
    this.#tick = setInterval(() => this.update().catch(() => undefined), 1_000);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#tick);
    clearTimeout(this.#calibrationTimer);
    for (const phone of this.#phones.values()) phone.peer?.close();
    for (const host of this.#hosts.values()) host.peer.close();
    this.#listener.peer?.close();
  }

  /** Monotonic nanoseconds, for plan trajectories. */
  #nowNanos = (): number => Math.round(this.#now() * 1e6);

  /** A plan was answered: the planned field changes. */
  #alignmentChanged = (): void => {
    this.#field.delete('planned');
    this.#version++;
  };

  async #openHost(id: string, name: string, x: number, y: number, booth: boolean): Promise<void> {
    const peer = await HelperPeer.connect(this.#options.helperUrl);
    const created = await peer.request({ type: 'session.create', name }, 'session.created');
    const pa = this.#pa;
    const alignment = booth && pa ? new AlignmentClient(peer, capabilitiesOf(pa, this.scene.paLookaheadS), this.#nowNanos, this.#alignmentChanged) : null;
    if (booth) {
      peer.onMessage((message) => {
        if (message.type !== 'acoustic.status') return;
        const status = parseAcousticStatus(message);
        if (status.ok) this.#plannerStatus = status.value;
      });
      // Like the DJ app: the PA joins the alignment straight away, before any measurement.
      alignment?.report([], () => undefined);
    }
    this.#hosts.set(id, { peer, sessionCode: String(created.sessionCode), name, x, y, booth, alignment });
  }

  get #pa(): Device | undefined {
    return this.scene.devices.find((device) => device.kind === 'pa');
  }

  /**
   * The booth planner's status: the simulated DJ's, or, when the DJ app holds the booth and the helper
   * plans its party, the status the helper last sent the DJ app. Phones have their own wire state.
   */
  #boothStatus(booth = this.#booth()): AcousticStatus | null {
    if (this.#plannerStatus) return this.#plannerStatus;
    return booth ? this.#options.helper.plannerStatus?.(booth.sessionCode) ?? null : null;
  }

  /** Sessions on the helper that the simulator did not create: the DJ app's parties. */
  #externalSessions() {
    const own = new Set([...this.#hosts.values()].map((host) => host.peer.peerId));
    return this.#options.helper.sessions().filter((session) => !own.has(session.hostPeerId));
  }

  parties(): PartyView[] {
    const sessions = this.#options.helper.sessions();
    const speakers = (code: string) => sessions.find((session) => session.code === code)
      ?.members.filter((member) => member.role === 'speaker').length ?? 0;
    const phoneIds = (code: string) => [...this.#phones].filter(([, phone]) => phone.sessionCode === code).map(([id]) => id);
    const pa = this.#pa;
    const views: PartyView[] = this.#externalSessions().map((session, index) => ({
      sessionCode: session.code,
      name: session.members[0]?.name || 'DJ app',
      // The first DJ-app party plays through the booth PA; any others sit just behind it.
      x: (pa?.x ?? 0) + index * 12,
      y: (pa?.y ?? 0) - index * 12,
      source: 'dj-app',
      booth: index === 0,
      speakerCount: speakers(session.code),
      phoneIds: phoneIds(session.code),
    }));
    for (const host of this.#hosts.values()) {
      views.push({
        sessionCode: host.sessionCode, name: host.name, x: host.x, y: host.y, source: 'virtual',
        booth: host.booth, speakerCount: speakers(host.sessionCode), phoneIds: phoneIds(host.sessionCode),
      });
    }
    return views;
  }

  #booth(): PartyView | undefined {
    return this.parties().find((party) => party.booth);
  }

  /** One step: booth ownership, auto players, sync states, and calibration scheduling. */
  async update(): Promise<void> {
    if (this.#stopped) return;
    await this.#reconcileBooth();
    const now = this.#now();
    const booth = this.#booth();
    for (const [id, phone] of this.#phones) {
      if (phone.sessionCode && booth?.sessionCode !== phone.sessionCode && phone.sync !== 'in_sync'
        && now - phone.joinedAt > VIRTUAL_SYNC_MS) {
        // Only the booth party is simulated acoustically; other parties sync after a short wait.
        phone.sync = 'in_sync';
      }
      if (this.settings.autoPlayers && !phone.sessionCode && !phone.pending && now - phone.uiSeenAt > UI_TIMEOUT_MS) {
        const { autoJoinCode } = describePlayer(normalizeSnapshot(this.nearby(id)), { autoJoin: true, declined: phone.declined });
        if (autoJoinCode) await this.join(id, autoJoinCode).catch(() => phone.declined.add(autoJoinCode));
      }
    }
    for (const [id, phone] of this.#phones) {
      if (phone.sessionCode && phone.sessionCode === booth?.sessionCode) {
        // In the booth party a phone plays only once it has accepted a plan (docs/PROTOCOL.md §8–§9),
        // or, when following, once it follows the leaders' flow.
        const follows = this.#following() && this.#followers.has(id);
        const state = phone.alignment?.plannerState?.state;
        const delivery = this.#delivery?.devices.find((entry) => entry.deviceId === id);
        const undelivered = this.settings.delivery !== 'ideal' && delivery !== undefined
          && delivery.boundS === null && delivery.limitedBoundS === null;
        phone.sync = undelivered ? 'no_signal'
          : state && SILENCED.has(state) ? this.#whisper(id) ? 'in_sync' : 'standby'
            : state === 'late' ? 'covered'
              : follows || phone.alignment?.playableDelayS() != null ? 'in_sync' : 'calibrating';
      }
    }
    await this.#reconcileListener(booth?.sessionCode ?? null);
    const members = this.#calibrationMembers().join(',');
    if (members !== this.#calibratedMembers && !this.#calibrationTimer) this.scheduleCalibration();
  }

  /** Keeps the floor reference's microphone in the booth party, so it can report what it hears. */
  async #reconcileListener(boothCode: string | null): Promise<void> {
    const listener = this.#listener;
    const device = this.scene.devices.find((entry) => entry.kind === 'reference');
    if (listener.pending || listener.sessionCode === boothCode || !device) return;
    listener.pending = true;
    try {
      listener.alignment?.close();
      listener.peer?.close();
      Object.assign(listener, { peer: null, alignment: null, sessionCode: null });
      if (!boothCode) return;
      const peer = await HelperPeer.connect(this.#options.helperUrl);
      try {
        await peer.request({ type: 'session.join', sessionCode: boothCode, name: device.name }, 'session.joined');
      } catch {
        peer.close();
        return;
      }
      listener.peer = peer;
      listener.sessionCode = boothCode;
      listener.alignment = new AlignmentClient(peer, capabilitiesOf(device, this.scene.paLookaheadS), this.#nowNanos, this.#alignmentChanged);
      peer.onMessage((message) => {
        if ((message.type === 'session.closed' || message.type === 'socket.closed') && listener.peer === peer) {
          listener.alignment?.close();
          Object.assign(listener, { peer: null, alignment: null, sessionCode: null });
        }
      });
    } finally {
      listener.pending = false;
    }
  }

  /** The DJ app's party takes the booth; without one, a simulated DJ plays there. */
  async #reconcileBooth(): Promise<void> {
    if (this.#boothPending) return;
    const external = this.#externalSessions().length > 0;
    const virtual = [...this.#hosts].find(([, host]) => host.booth);
    this.#boothPending = true;
    try {
      if (external && virtual) {
        virtual[1].alignment?.close();
        virtual[1].peer.close();
        this.#hosts.delete(virtual[0]);
        this.#plannerStatus = null;
      } else if (!external && !virtual) {
        const pa = this.#pa;
        // The hill's booth keeps its name; other scenes name their DJ after the PA.
        const name = pa?.id === 'pa' && pa.name === 'DJ booth PA' ? 'Hill booth (simulated DJ)' : `${pa?.name ?? 'Booth'} (simulated DJ)`;
        await this.#openHost('booth', name, pa?.x ?? 0, pa?.y ?? 0, true);
      }
    } finally {
      this.#boothPending = false;
    }
  }

  /** PA, floor reference, and the phones in the booth party. */
  #calibrationMembers(): string[] {
    const booth = this.#booth();
    const fixed = this.scene.devices.filter((device) => device.kind !== 'phone').map((device) => device.id);
    return [...fixed, ...(booth?.phoneIds ?? [])];
  }

  scheduleCalibration(delayMs = this.#options.calibrationDebounceMs ?? 1_500): void {
    clearTimeout(this.#calibrationTimer);
    this.#calibrationTimer = setTimeout(() => {
      this.#calibrationTimer = undefined;
      if (!this.#stopped) this.calibrate();
    }, delayMs);
  }

  /** Runs one calibration round of the booth party now (and output checks for new or moved members). */
  calibrate(): CalibrationReport {
    const members = this.#calibrationMembers();
    if (this.scene.calibrationMode === 'oracle') {
      this.#report = oracleCalibration(this.scene, { deviceIds: members });
    } else {
      const soundings = this.settings.outputCheck ? this.#outputChecks(members) : undefined;
      this.#report = runCalibration(this.scene, this.#options.dsp, {
        ...this.#options.calibrationOptions?.(this.scene, this.#options.dsp),
        deviceIds: members, ...(soundings ? { soundings } : {}),
      });
    }
    this.#calibratedSessionCode = this.#booth()?.sessionCode ?? null;
    this.#calibratedMembers = members.join(',');
    this.#runDelivery();
    this.#classify();
    this.#field.clear();
    this.#version++;
    this.#sendReports();
    return this.#report;
  }

  /** The booth phones' program delivery in the chosen mode (docs/PROTOCOL.md §10). */
  #runDelivery(): void {
    const phones = this.#booth()?.phoneIds ?? [];
    this.#delivery = simulateDelivery(this.scene, this.scene.network, {
      deviceIds: phones, mode: this.settings.delivery, transport: this.settings.transport,
    });
    this.#wavefront = wavefrontDelays(this.scene, phones);
    this.#comparison = null;
  }

  /** A phone's delay window from its delivery bound; unbounded below while delivery is ideal. */
  #deliveryWindow(id: string): DeliveryWindow {
    const maxDelayS = this.scene.network.maxDelayS;
    if (this.settings.delivery === 'ideal') return { minDelayS: 0, maxDelayS };
    const entry = this.#delivery?.devices.find((device) => device.deviceId === id);
    return entry ? deliveryWindow(entry, maxDelayS, this.scene.network.bandLimited?.bands) : { minDelayS: 0, maxDelayS };
  }

  /**
   * When the DJ set plays, seconds after the content epoch: the simulated DJ's accepted look-ahead, or
   * the one the DJ app last acknowledged in the helper's status (PROTOCOL §10.7); 0 before either.
   */
  #paDelayS(): number {
    const pa = this.#pa;
    const simulated = pa ? new Map(this.#alignmentClients()).get(pa.id) : undefined;
    if (simulated) return simulated.targetDelayS() ?? 0;
    const booth = this.#booth();
    const host = this.#externalSessions().find((session) => session.code === booth?.sessionCode)?.hostPeerId;
    const entry = host ? this.#boothStatus(booth)?.speakers.find((speaker) => speaker.peerId === host) : undefined;
    return entry && entry.delayNanos !== null && entry.ackedVersion >= entry.planVersion ? entry.delayNanos / 1e9 : 0;
  }

  /** The members' output checks, rerun only when the members or the scene changed. */
  #outputChecks(members: string[]): SoundingReport {
    const key = `${members.join(',')}|${this.#sceneRevision}`;
    if (this.#soundings?.key !== key) {
      const devices = this.scene.devices.filter((device) => members.includes(device.id));
      const { gps, altitude } = coarseLocation(this.scene, devices);
      const coarse = new Map(devices.map((device, index) => [device.id, { ...gps[index]!, z: altitude[index]! }]));
      this.#soundings = { key, report: runSoundings(this.scene, this.#options.dsp, { deviceIds: members, coarse }) };
    }
    return this.#soundings.report;
  }

  /** Weights and roles from the last report; which followers can follow (P2P model §51). */
  #classify(): void {
    const report = this.#report;
    const pa = this.#pa;
    this.#weights = report ? classifySpeakers(report.observations, new Set(pa ? [pa.id] : [])) : new Map();
    const leaders = new Map<string, Playback>();
    for (const [id, weight] of this.#weights) if (weight.role !== 'follower') leaders.set(id, { delayS: 0, gainDb: 0, timingErrorS: 0 });
    const followers = this.scene.devices.filter((device) => this.#weights.get(device.id)?.role === 'follower');
    this.#followers = new Set(this.#follow(leaders, followers).keys());
  }

  /** Followers in step with the leaders' flow; islands (flow too weak to follow) are left out. */
  #follow(leaders: ReadonlyMap<string, Playback>, followers: readonly Device[]): Map<string, Following> {
    // The flow is measured against the ambient noise, not the program (which is what it is).
    const quiet = { ...this.scene, musicDuringCalibration: false };
    return followFlow(this.scene, leaders, followers, (device) => bandNoiseDb(quiet, device, 300, 5_000), this.scene.estimator.phoneSelfDistanceM);
  }

  #following(): boolean {
    return this.settings.weighting === 'follow';
  }

  /** Every booth device reports what its microphone measured (docs/PROTOCOL.md §9.3). */
  #sendReports(): void {
    const booth = this.#booth();
    const report = this.#report;
    if (!booth || !report) return;
    const boothHost = [...this.#hosts.values()].find((host) => host.booth);
    const djHostId = this.#externalSessions().find((session) => session.code === booth.sessionCode)?.hostPeerId;
    const peerIdOf = (deviceId: string): string | undefined => {
      const device = this.scene.devices.find((entry) => entry.id === deviceId);
      if (device?.kind === 'pa') return boothHost?.peer.peerId ?? djHostId;
      const phone = this.#phones.get(deviceId);
      return phone?.sessionCode === booth.sessionCode ? phone.peer?.peerId : undefined;
    };
    // Following: followers are not planned, so nobody reports them as emitters; they still report
    // what they hear, as listening points.
    const planned = (observation: { emitterId: string }) => !this.#following() || !this.#followers.has(observation.emitterId);
    // A follower's masked time of the PA would only place it on the PA's wavefront (§10.3), a plan
    // it would ignore while it follows: it keeps that one to itself.
    const pa = this.#pa;
    const wanted = (id: string) => (observation: { emitterId: string; relevance: number }) => planned(observation)
      && !(this.#following() && this.#followers.has(id) && observation.emitterId === pa?.id
        && observation.relevance < DEFAULT_PLANNER_OPTIONS.minRelevance);
    let members = 0;
    let observations = 0;
    for (const [id, client] of this.#alignmentClients()) {
      const device = this.scene.devices.find((entry) => entry.id === id);
      if (!device) continue;
      const check = this.#soundings?.report.devices.find((entry) => entry.deviceId === id);
      client.capabilities = capabilitiesOf(device, this.scene.paLookaheadS, device.external ? check?.supportedBands.estimated : undefined,
        this.#deliveryWindow(id));
      const reported = (report.observations[id] ?? []).filter(wanted(id));
      client.report(reported, peerIdOf, this.#pa?.id, report.hostInaudible?.includes(id) ?? false, report.bandLevelDb?.[id]);
      members++;
      observations += Math.min(reported.length, 32);
    }
    this.#graph = { members, observations };
  }

  /** The booth's devices that take part in alignment, by scene id. */
  #alignmentClients(): Array<[string, AlignmentClient]> {
    const booth = this.#booth();
    if (!booth) return [];
    const clients: Array<[string, AlignmentClient]> = [];
    const pa = this.#pa;
    const boothHost = [...this.#hosts.values()].find((host) => host.booth);
    if (pa && boothHost?.alignment) clients.push([pa.id, boothHost.alignment]);
    const reference = this.scene.devices.find((entry) => entry.kind === 'reference');
    if (reference && this.#listener.alignment && this.#listener.sessionCode === booth.sessionCode) {
      clients.push([reference.id, this.#listener.alignment]);
    }
    for (const [id, phone] of this.#phones) {
      if (phone.alignment && phone.sessionCode === booth.sessionCode) clients.push([id, phone.alignment]);
    }
    return clients;
  }

  /** A local fallback for a conflicting speaker, using a measured appointment and on-time program. */
  #whisper(id: string): (Playback & { timing: 'wavefront' | 'relay' }) | null {
    if (!this.#report || (this.#following() && this.#followers.has(id))) return null;
    const phone = this.#phones.get(id);
    const state = phone?.alignment?.plannerState?.state;
    if (!state || !SILENCED.has(state) || phone?.sessionCode !== this.#calibratedSessionCode) return null;
    const device = this.scene.devices.find((entry) => entry.id === id);
    const { minDelayS, maxDelayS } = this.#deliveryWindow(id);
    if (!device || minDelayS === null) return null;
    const paId = this.#pa?.id;
    const observation = this.#report.observations[id]?.filter((row) => row.emitterId === paId
      && row.sigmaS * 1e9 <= DEFAULT_PLANNER_OPTIONS.wavefrontMaxSigmaNanos).sort((a, b) => a.sigmaS - b.sigmaS)[0];
    const timing = observation ? 'wavefront' : 'relay';
    if (!observation && !this.#report.hostInaudible?.includes(id)) return null;
    const delayS = observation ? this.#paDelayS() + observation.propagationS
      : Math.max(minDelayS, this.#paDelayS() + DEFAULT_PLANNER_OPTIONS.relayDelayNanos / 1e9);
    const relayCeilingS = DEFAULT_PLANNER_OPTIONS.relayMaxDelayNanos / 1e9;
    const latestS = Math.min(maxDelayS, Math.max(minDelayS, relayCeilingS));
    if (delayS < minDelayS || delayS > latestS) return null;
    const nearLevelDb = sourceOf(device).programLevelDb - 20 * Math.log10(Math.max(0.05, device.selfDistanceM));
    const gainDb = Math.min(WHISPER_GAIN_DB, WHISPER_NEAR_LEVEL_DB - nearLevelDb);
    const latencyErrorS = (this.#report.devices.find((entry) => entry.id === id)?.latency.errorMs ?? 0) / 1000;
    return { delayS, gainDb, timingErrorS: device.syncErrorS - latencyErrorS, timing };
  }

  /**
   * How the booth plays with the delays its devices accepted. A DJ-app PA plays at 0: the DJ app does
   * not feed it, so that is the only delay it accepts. The booth PA is the DJ's live sound, so it plays
   * at its window minimum before any plan. A phone uses its accepted plan's band gains only when
   * its own planner state permits playback (P2P §56.4, PROTOCOL §6).
   */
  #plannedPlayback(): Map<string, Playback> {
    const playback = new Map<string, Playback>();
    const report = this.#report;
    const latencyError = (id: string) => (report?.devices.find((device) => device.id === id)?.latency.errorMs ?? 0) / 1000;
    const clients = new Map(this.#alignmentClients());
    const following = this.#following();
    for (const device of this.scene.devices) {
      if (device.kind === 'reference' || (following && this.#followers.has(device.id))) continue;
      const client = clients.get(device.id);
      const live = device.kind === 'pa' && this.#booth() ? this.#paDelayS() : null;
      const delayS = device.kind === 'phone' ? client?.playableDelayS() ?? null : client?.targetDelayS() ?? live;
      if (delayS === null) {
        const whisper = this.#whisper(device.id);
        if (whisper) playback.set(device.id, whisper);
        continue;
      }
      const bandGainsDb = client?.targetBandGainsDb();
      playback.set(device.id, { delayS, gainDb: 0, timingErrorS: device.syncErrorS - latencyError(device.id), ...(bandGainsDb ? { bandGainsDb } : {}) });
    }
    if (following) {
      // Followers in the booth party play in step with the leaders' flow; they need no plan.
      const followers = this.scene.devices.filter((device) => this.#followers.has(device.id) && clients.has(device.id));
      for (const [id, follow] of this.#follow(playback, followers)) playback.set(id, follow.playback);
    }
    return playback;
  }

  alignment(): AlignmentView {
    const devices: AlignmentView['devices'] = {};
    const status = this.#boothStatus();
    for (const [id, client] of this.#alignmentClients()) {
      const planned = status?.speakers.find((speaker) => speaker.peerId === client.peer.peerId);
      devices[id] = { ...client.status(), plannerState: client.plannerState?.state ?? planned?.state ?? null };
    }
    const playback = this.#plannedPlayback();
    let spread: number | null = null;
    if (playback.size > 0) {
      const listening = onGround(this.scene.terrain, this.scene.listeningPoint.x, this.scene.listeningPoint.y, LISTENER_HEIGHT_M);
      const arrivals = arrivalsAt(this.scene, playback, listening).filter((arrival) => isPrimary(arrival.kind as Path['kind']));
      const loudest = Math.max(...arrivals.map((arrival) => arrival.levelDb));
      // Speakers more than 10 dB under the loudest are masked there, as in the spread map.
      const heard = arrivals.filter((arrival) => arrival.levelDb >= loudest - 10).map((arrival) => arrival.timeS);
      if (heard.length) spread = Math.round((Math.max(...heard) - Math.min(...heard)) * 1e6) / 1000;
    }
    const roles: AlignmentView['roles'] = {};
    for (const [id, weight] of this.#weights) {
      const follow = this.#following() && this.#followers.has(id) ? playback.get(id) : undefined;
      const from = follow ? this.#follow(new Map([...playback].filter(([other]) => !this.#followers.has(other))), this.scene.devices.filter((device) => device.id === id)).get(id) : undefined;
      roles[id] = {
        ...weight,
        role: weight.role === 'follower' && !this.#followers.has(id) ? 'island' : weight.role,
        following: follow && from ? { flowFrom: from.flowFrom, gainDb: Math.round(follow.gainDb * 10) / 10 } : null,
      };
    }
    return {
      planner: status, devices, listeningPointSpreadMs: spread, measuredPoints: this.#measuredPoints(playback),
      weighting: this.settings.weighting, roles, graph: this.#graph,
    };
  }

  #measuredPoints(planned: ReadonlyMap<string, Playback>): AlignmentView['measuredPoints'] {
    const report = this.#report;
    if (!report) return [];
    const spreadAt = (point: ReturnType<typeof micPosition>, playback: ReadonlyMap<string, Playback>) => {
      const first = new Map<string, number>();
      for (const arrival of arrivalsAt(this.scene, playback, point, undefined, {})) {
        if (isPrimary(arrival.kind as Path['kind'])) first.set(arrival.deviceId, Math.min(first.get(arrival.deviceId) ?? Infinity, arrival.timeS));
      }
      const times = [...first.values()];
      return times.length < 2 ? 0 : Math.round((Math.max(...times) - Math.min(...times)) * 1e6) / 1000;
    };
    const result: AlignmentView['measuredPoints'] = [];
    for (const [deviceId, observations] of Object.entries(report.observations)) {
      const device = this.scene.devices.find((entry) => entry.id === deviceId);
      const speakers = audibleTogether(observations, (id) => {
        const play = planned.get(id);
        if (!play) return null;
        if (!('timing' in play)) return play.bandGainsDb;
        return Array.from({ length: BAND_COUNT }, (_, band) => {
          const gain = play.bandGainsDb?.[band];
          return gain === null ? null : play.gainDb + (gain ?? 0);
        });
      }, DEFAULT_PLANNER_OPTIONS.minRelevance);
      if (!device || speakers.length < 2) continue;
      const subset = (source: ReadonlyMap<string, Playback>) => new Map(speakers.map((id) => [id, source.get(id)!]));
      const unaligned = new Map(speakers.map((id) => [id, { delayS: 0, gainDb: 0, timingErrorS: planned.get(id)!.timingErrorS }]));
      const point = micPosition(this.scene, device);
      result.push({ deviceId, speakers, plannedMs: spreadAt(point, subset(planned)), unalignedMs: spreadAt(point, unaligned) });
    }
    return result;
  }

  get report(): CalibrationReport | null {
    return this.#report;
  }

  /** Where the program reaches the booth's phones, and what they make of it at the delays they play. */
  delivery(): DeliveryView | null {
    const run = this.#delivery;
    if (!run) return null;
    const status = this.#boothStatus();
    if (this.#deliveryView?.version === this.#version && this.#deliveryView.status === status) return this.#deliveryView.view;
    const clients = new Map(this.#alignmentClients());
    const pa = this.#pa;
    const delays = new Map<string, number>();
    const states = new Map<string, string>();
    const bandLimited = new Set<string>();
    for (const entry of run.devices) {
      const client = clients.get(entry.deviceId);
      const whisper = this.#whisper(entry.deviceId);
      if (whisper) {
        delays.set(entry.deviceId, whisper.delayS);
        states.set(entry.deviceId, whisper.timing);
        continue;
      }
      const delay = client?.playableDelayS();
      if (delay !== null && delay !== undefined) delays.set(entry.deviceId, delay);
      if (delays.has(entry.deviceId) && run.bandLimitedRun && client?.usesBandLimited()) bandLimited.add(entry.deviceId);
      const state = client?.plannerState?.state ?? (client?.status().state === 'accepted' ? 'aligned' : null);
      if (state) states.set(entry.deviceId, state);
    }
    const devices: DeliveryView['devices'] = {};
    const paDelay = this.#paDelayS();
    for (const entry of run.devices) {
      const device = this.scene.devices.find((candidate) => candidate.id === entry.deviceId);
      if (!device) continue;
      const delay = delays.get(device.id);
      const selected = programRun(run, bandLimited.has(device.id));
      const delivered = selected === run ? entry : selected.devices.find((candidate) => candidate.deviceId === device.id)!;
      const stats = delay === undefined
        ? { stalledFraction: 0, frozenFraction: 0, freezes: 0, longestFreezeS: 0 }
        : playbackStats(selected, this.scene.network, device, delay, pa?.outputLatencyS ?? 0);
      const front = this.#wavefront.get(device.id);
      const wavefront = front === undefined ? undefined : front + paDelay;
      devices[device.id] = {
        ...delivered, ...stats,
        limitedBoundS: entry.limitedBoundS,
        limitedMinDelayS: entry.limitedMinDelayS,
        bandLimited: bandLimited.has(device.id),
        distanceM: Math.round(distanceFromPa(this.scene, device.id)),
        wavefrontMs: wavefront === undefined ? null : Math.round(wavefront * 1e4) / 10,
        plannedMs: delay === undefined ? null : Math.round(delay * 1e4) / 10,
        state: states.get(device.id) ?? null,
      };
    }
    const view: DeliveryView = {
      mode: run.mode, transport: run.transport, bitrate: this.settings.bitrate, meshKbps: run.meshKbps, computeMs: run.computeMs,
      summary: summarizeDelivery(this.scene, run, delays, states, bandLimited),
      cells: run.cells, links: run.links, devices,
    };
    this.#deliveryView = { version: this.#version, status, view };
    return view;
  }

  /** Every delivery mode and transport for the booth's phones, planned in process (a what-if). */
  compareDelivery(): DeliveryOutcome[] {
    const report = this.#report;
    if (!report) return [];
    if (this.#comparison?.version !== this.#version) {
      const phones = this.#booth()?.phoneIds ?? [];
      this.#comparison = { version: this.#version, outcomes: compareDelivery(this.scene, report, phones, { modes: DELIVERY_MODES, transports: TRANSPORTS }) };
    }
    return this.#comparison.outcomes;
  }

  /** What listeners hear across the venue with the chosen playback. Cached until the next change. */
  field(mode: PlaybackMode = this.settings.playback): FieldMap {
    let field = this.#field.get(mode);
    if (!field) {
      field = computeField(this.scene, this.#playbackFor(mode));
      this.#field.set(mode, field);
    }
    return field;
  }

  /** Who plays how in a playback mode; the PA alone, live, when nobody else would play. */
  #playbackFor(mode: ListenMode): Map<string, Playback> {
    const pa = this.#pa;
    const playback = mode === 'planned'
      ? this.#plannedPlayback()
      : mode === 'pa' ? new Map<string, Playback>()
        : new Map<string, Playback>(Object.entries(this.#report?.playback[mode] ?? {}));
    if ((playback.size === 0 || mode === 'pa') && pa) playback.set(pa.id, { delayS: 0, gainDb: 0, timingErrorS: 0 });
    return playback;
  }

  /**
   * What a listener at (x, y) hears in a playback mode, as sound: each playing speaker's stereo impulse
   * response (world/auralize.ts), facing the PA, and when each phone's program freezes during the
   * delivery run's played minute (§10; none with ideal delivery). The dashboard plays a track through
   * them. Cached for the last point and mode until the next change.
   */
  listen(x: number, y: number, mode: ListenMode): ListenView {
    const { bounds } = this.scene.terrain;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) {
      throw new RangeError('the listener must stand inside the venue');
    }
    const key = `${this.#version}:${mode}:${x}:${y}`;
    const delivery = mode === 'planned' ? this.delivery() : null;
    if (this.#listen?.key === key && this.#listen.delivery === delivery) return this.#listen.view;
    const playback = this.#playbackFor(mode);
    const point = onGround(this.scene.terrain, x, y, LISTENER_HEIGHT_M);
    const pa = this.#pa;
    const facingDeg = pa ? (((Math.atan2(pa.x - x, pa.y - y) * 180) / Math.PI) + 360) % 360 : 0;
    const rendered = renderResponses(listenerTaps(this.scene, playback, point), facingDeg);
    const run = this.#delivery;
    const view: ListenView = {
      mode,
      point: { x, y },
      sampleRate: rendered.sampleRate,
      firstArrivalMs: Math.round(rendered.firstArrivalS * 10_000) / 10,
      facingDeg: Math.round(facingDeg),
      playS: run ? run.playFrames * run.frameS : 0,
      speakers: rendered.speakers.map((speaker) => {
        const device = this.scene.devices.find((entry) => entry.id === speaker.deviceId)!;
        const delayS = playback.get(device.id)!.delayS;
        return {
          deviceId: device.id,
          name: device.name,
          kind: device.kind,
          route: device.external?.name ?? null,
          delayMs: Math.round(delayS * 10_000) / 10,
          offsetMs: Math.round(speaker.offsetS * 10_000) / 10,
          levelDb: speaker.levelDb,
          freezes: run && device.kind === 'phone' && mode === 'planned'
            ? freezeIntervals(programRun(run, delivery?.devices[device.id]?.bandLimited), this.scene.network, device, delayS, pa?.outputLatencyS ?? 0) : [],
          left: Buffer.from(speaker.left.buffer, speaker.left.byteOffset, speaker.left.byteLength).toString('base64'),
          right: Buffer.from(speaker.right.buffer, speaker.right.byteOffset, speaker.right.byteLength).toString('base64'),
        };
      }),
    };
    this.#listen = { key, delivery, view };
    return view;
  }

  terrainGrid(): { nx: number; ny: number; heights: number[] } {
    if (!this.#terrainGrid) {
      const { bounds } = this.scene.terrain;
      const nx = 160;
      const ny = 120;
      const heights: number[] = [];
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const x = bounds.minX + ((i + 0.5) / nx) * (bounds.maxX - bounds.minX);
          const y = bounds.minY + ((j + 0.5) / ny) * (bounds.maxY - bounds.minY);
          heights.push(Math.round(heightAt(this.scene.terrain, x, y) * 100) / 100);
        }
      }
      this.#terrainGrid = { nx, ny, heights };
    }
    return this.#terrainGrid;
  }

  /** The planned `party.nearby` result for a simulated phone (docs/BRIDGE.md §4). */
  nearby(deviceId: string): Record<string, unknown> {
    const device = this.scene.devices.find((entry) => entry.id === deviceId);
    const phone = this.#phones.get(deviceId);
    if (!device || !phone) {
      return { location: 'unavailable', sets: [], joined: null };
    }
    const footprints: PartyFootprint[] = this.parties().map((party) => ({
      sessionCode: party.sessionCode,
      name: party.name,
      speakerCount: party.speakerCount,
      members: [
        { id: `dj:${party.sessionCode}`, x: party.x, y: party.y },
        ...party.phoneIds.map((id) => this.scene.devices.find((entry) => entry.id === id)!).map(({ id, x, y }) => ({ id, x, y })),
      ],
    }));
    const sets = device.locationOff ? [] : nearbySets(device, footprints, this.scene.reachMeters);
    const joinedParty = phone.sessionCode ? this.parties().find((party) => party.sessionCode === phone.sessionCode) : undefined;
    const joinedSet = joinedParty && (sets.find((set) => set.sessionCode === joinedParty.sessionCode)
      ?? { sessionCode: joinedParty.sessionCode, name: joinedParty.name, speakerCount: joinedParty.speakerCount, distanceMeters: null, reachable: true });
    const peers: LocatedPeer[] = [];
    for (const id of joinedParty?.phoneIds ?? []) {
      if (id === deviceId) continue;
      const member = this.scene.devices.find((entry) => entry.id === id);
      const state = this.#phones.get(id);
      if (member && state?.peer) peers.push({ peerId: state.peer.peerId, name: member.name,
        sync: state.sync, x: member.x, y: member.y });
    }
    const details = joinedParty?.booth ? this.details(deviceId) : null;
    return {
      location: device.locationOff ? 'denied' : 'ready',
      sets,
      joined: joinedSet ? { ...joinedSet, sync: phone.sync, ...(details ? { details } : {}),
        peerMap: privatePeerMap(device, peers, Math.max(0, joinedSet.speakerCount - 1)) } : null,
    };
  }

  /**
   * A booth phone's sound check (docs/BRIDGE.md §4 `details`): its accepted plan, its program delivery
   * at the delay it plays, and what its microphone measured (other speakers identified in the last
   * round, and the room's noise while it was silent). Null outside the booth party.
   */
  details(deviceId: string): PhoneDetails | null {
    const device = this.scene.devices.find((entry) => entry.id === deviceId);
    const phone = this.#phones.get(deviceId);
    if (!device || !phone?.alignment || phone.sessionCode !== this.#booth()?.sessionCode) return null;
    const client = phone.alignment;
    const whisper = this.#whisper(deviceId);
    const delayS = whisper?.delayS ?? client.playableDelayS();
    const view = this.delivery()?.devices[deviceId];
    const state = client.plannerState?.state;
    const gains = client.targetBandGainsDb()?.filter((gain): gain is number => gain !== null) ?? [];
    // After the stage: after the DJ set plays, which may wait for the DJ zone (PROTOCOL §10.7).
    const playback = delayS === null || phone.sync !== 'in_sync' ? null : {
      afterStageMs: Math.round(Math.max(0, delayS - this.#paDelayS()) * 1e4) / 10,
      timing: whisper?.timing ?? ((state && TIMINGS[state]) ?? (state ? null : 'stage')),
      softerDb: whisper ? Math.round(-whisper.gainDb * 10) / 10 : gains.length ? Math.round(-Math.max(...gains) * 10) / 10 : null,
      ...(view?.bandLimited ? { bandLimited: true } : {}),
    };
    const delivery = !view ? null : {
      route: view.route === 'offline' ? 'offline' as const : view.viaBluetooth >= 0.9 ? 'bluetooth' as const : view.viaBluetooth <= 0.1 ? 'internet' as const : 'both' as const,
      codec: PROGRAM_CODEC,
      kbps: view.kbps,
      latencyMs: view.boundS === null ? null : Math.round(view.boundS * 1000),
      bluetoothPercent: Math.round(view.viaBluetooth * 1000) / 10,
      lossPercent: Math.round(view.lossFraction * 1000) / 10,
      dropoutsPerMinute: playback === null ? null
        : this.settings.delivery === 'ideal' ? 0 : Math.round((view.freezes / (this.scene.network.playS / 60)) * 10) / 10,
    };
    const observations = this.#report?.observations[deviceId];
    const room = !this.#report ? null : {
      noiseDb: this.#ambienceOf(device).noiseDb,
      speakersHeard: observations ? new Set(observations.map((entry) => entry.emitterId).filter((id) => id !== deviceId)).size : 0,
    };
    return { playback, delivery, room, ...(this.#auditionReady(deviceId, phone.sessionCode) ? { simulatorAudio: true } : {}) };
  }

  #auditionReady(deviceId: string, sessionCode: string | null): boolean {
    return sessionCode !== null && sessionCode === this.#calibratedSessionCode && this.#report?.deviceIds.includes(deviceId) === true;
  }

  /** A finite monitor of the venue at the phone, or the reference car's cabin program. */
  #audition(deviceId: string): BridgeReply {
    const phone = this.#phones.get(deviceId);
    const device = this.scene.devices.find((entry) => entry.id === deviceId);
    if (!device || !phone?.alignment || phone.sessionCode !== this.#booth()?.sessionCode || !this.#auditionReady(deviceId, phone.sessionCode)) {
      return fail('simulator_audio_unavailable', 'Join the simulated DJ set and wait for Sound check.');
    }
    const car = device.audition === 'moving-car';
    const track = car ? (this.#carAudition ??= movingCarAudition(this.#options.dsp, AUDITION_SECONDS, this.scene.seed))
      : danceLoop(AUDITION_SECONDS, this.scene.seed);
    const capture = new ProgramCapture(this.scene, this.#options.dsp, track);
    const copies = car ? [] : capture.copiesAt(device, this.#plannedPlayback());
    const recording = capture.render(device, copies, 0, track.length, 'phone-audition');
    const carLevel = 10 ** ((car ? this.#whisper(deviceId)?.gainDb ?? 0 : 0) / 20);
    const fade = Math.round(this.scene.sampleRate * 0.02);
    for (let index = 0; index < recording.length; index++) {
      const sample = car ? Math.max(-1, Math.min(1, recording[index]! + track[index]! * carLevel)) : recording[index]!;
      recording[index] = sample * AUDITION_LEVEL * Math.min(1, index / fade, (recording.length - 1 - index) / fade);
    }
    return { ok: true, result: { waveBase64: Buffer.from(waveFile(recording, 'pcm16')).toString('base64') } };
  }

  /** The room's noise at a phone's microphone, measured with its own loudspeaker silent (calibration/ambience.ts). */
  #ambienceOf(device: Device): Ambience {
    const cached = this.#ambience.get(device.id);
    if (cached?.version === this.#version) return cached.ambience;
    const playback = this.#plannedPlayback();
    playback.delete(device.id);
    const ambience = measureAmbience(this.scene, this.#options.dsp, device, playback);
    this.#ambience.set(device.id, { version: this.#version, ambience });
    return ambience;
  }

  async join(deviceId: string, sessionCode: string): Promise<void> {
    const phone = this.#phones.get(deviceId);
    const device = this.scene.devices.find((entry) => entry.id === deviceId);
    if (!phone || !device) throw new HelperError('invalid_params', `no simulated phone ${deviceId}`);
    if (phone.pending) throw new HelperError('busy', 'a join is already in progress');
    phone.pending = true;
    try {
      this.#disconnect(phone);
      const peer = await HelperPeer.connect(this.#options.helperUrl);
      try {
        await peer.request({ type: 'session.join', sessionCode, name: device.name }, 'session.joined');
      } catch (error) {
        peer.close();
        throw error;
      }
      phone.peer = peer;
      phone.alignment = new AlignmentClient(peer, capabilitiesOf(device, this.scene.paLookaheadS), this.#nowNanos, this.#alignmentChanged);
      phone.sessionCode = sessionCode;
      phone.sync = 'joining';
      phone.joinedAt = this.#now();
      peer.onMessage((message) => {
        if ((message.type === 'session.closed' || message.type === 'socket.closed') && phone.peer === peer) {
          this.#disconnect(phone);
        }
      });
      if (this.#booth()?.sessionCode === sessionCode) phone.sync = 'calibrating';
      this.scheduleCalibration();
    } finally {
      phone.pending = false;
    }
  }

  leave(deviceId: string): void {
    const phone = this.#phones.get(deviceId);
    if (!phone) return;
    // Like the phone UI: after leaving, do not auto-join any party already around.
    for (const set of (this.nearby(deviceId).sets as Array<{ sessionCode: string }>)) phone.declined.add(set.sessionCode);
    this.#disconnect(phone);
    this.scheduleCalibration();
  }

  #disconnect(phone: PhoneState): void {
    const peer = phone.peer;
    phone.alignment?.close();
    phone.alignment = null;
    phone.peer = null;
    phone.sessionCode = null;
    phone.sync = 'joining';
    peer?.close();
  }

  /** Answers one bridge request from a simulated phone's web UI, like the native BridgeRouter. */
  async bridge(deviceId: string, method: unknown, params: unknown): Promise<BridgeReply> {
    const phone = this.#phones.get(deviceId);
    if (!phone) return fail('invalid_params', `no simulated phone ${deviceId}`);
    phone.uiSeenAt = this.#now();
    const args = params !== null && typeof params === 'object' ? params as Record<string, unknown> : {};
    switch (method) {
      case 'app.info':
        return { ok: true, result: { platform: 'android', appVersion: '0.1.0-simulator', bridgeVersion: 1 } };
      case 'party.nearby':
        return { ok: true, result: this.nearby(deviceId) };
      case 'party.join': {
        const code = typeof args.sessionCode === 'string' ? args.sessionCode.trim().toUpperCase() : '';
        if (!isSessionCode(code)) return fail('invalid_params', 'sessionCode must be a 6-character party code');
        try {
          await this.join(deviceId, code);
          return { ok: true, result: {} };
        } catch (error) {
          return error instanceof HelperError ? fail(error.code, error.message) : fail('invalid_response', String(error));
        }
      }
      case 'party.leave':
        this.leave(deviceId);
        return { ok: true, result: {} };
      case 'simulator.listen':
        return this.#audition(deviceId);
      default:
        return fail('unknown_method', `Unknown method ${String(method)}`);
    }
  }

  moveDevice(id: string, x: number, y: number): void {
    const device = this.scene.devices.find((entry) => entry.id === id);
    const { bounds } = this.scene.terrain;
    if (!device) throw new RangeError(`no device ${id}`);
    device.x = Math.min(bounds.maxX, Math.max(bounds.minX, x));
    device.y = Math.min(bounds.maxY, Math.max(bounds.minY, y));
    if (device.kind === 'reference') this.scene.listeningPoint = { x: device.x, y: device.y };
    this.#sceneChanged();
  }

  setLocationOff(id: string, off: boolean): void {
    const device = this.scene.devices.find((entry) => entry.id === id);
    if (!device) throw new RangeError(`no device ${id}`);
    device.locationOff = off;
  }

  /** Applies validated settings from the dashboard. Unknown or out-of-range values throw RangeError. */
  updateSettings(changes: Record<string, unknown>): void {
    const number = (key: string, min: number, max: number): number | undefined => {
      const value = changes[key];
      if (value === undefined) return undefined;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        throw new RangeError(`${key} must be a number between ${min} and ${max}`);
      }
      return value;
    };
    const flag = (key: string): boolean | undefined => {
      const value = changes[key];
      if (value === undefined) return undefined;
      if (typeof value !== 'boolean') throw new RangeError(`${key} must be true or false`);
      return value;
    };
    const choice = <T extends string>(key: string, options: readonly T[]): T | undefined => {
      const value = changes[key];
      if (value === undefined) return undefined;
      if (!options.includes(value as T)) throw new RangeError(`${key} must be one of ${options.join(', ')}`);
      return value as T;
    };
    const temperature = number('temperatureC', -20, 45);
    const humidity = number('humidityPercent', 5, 100);
    const assumed = number('assumedTemperatureC', -20, 45);
    const cancellation = number('programCancellationDb', 0, 40);
    const probe = choice('probe', Object.keys(PROBES));
    const detector = choice('detector', ['matched', 'phat'] as const);
    const music = flag('musicDuringCalibration');
    const autoPlayers = flag('autoPlayers');
    const playback = choice('playback', PLAYBACK_MODES);
    const weighting = choice('weighting', WEIGHTINGS);
    const outputCheck = flag('outputCheck');
    const delivery = choice('delivery', DELIVERY_MODES);
    const transport = choice('transport', TRANSPORTS);
    const bitrate = choice('bitrate', BITRATES);
    const dopplerSearch = flag('dopplerSearch');
    const mode = choice('calibrationMode', ['probe', 'announce', 'oracle'] as const);
    const slots = number('announceSlots', 1, 6);
    const lookahead = number('paLookaheadS', 0, 2);
    const syncScale = number('clockSyncScale', 0.05, 2);
    if (slots !== undefined && !Number.isInteger(slots)) throw new RangeError('announceSlots must be an integer');

    let acoustic = false;
    if (temperature !== undefined) { this.scene.air.temperatureC = temperature; acoustic = true; }
    if (humidity !== undefined) { this.scene.air.humidityPercent = humidity; acoustic = true; }
    if (assumed !== undefined) { this.scene.estimator.temperatureC = assumed; acoustic = true; }
    if (cancellation !== undefined) { this.scene.programCancellationDb = cancellation; acoustic = true; }
    if (probe !== undefined) { this.scene.probe = PROBES[probe]!; acoustic = true; }
    if (detector !== undefined) { this.scene.estimator.detector = detector; acoustic = true; }
    if (music !== undefined) { this.scene.musicDuringCalibration = music; acoustic = true; }
    if (mode !== undefined) { this.scene.calibrationMode = mode; acoustic = true; }
    if (slots !== undefined) { this.scene.announce.slots = slots; acoustic = true; }
    if (lookahead !== undefined) {
      this.scene.paLookaheadS = lookahead;
      const pa = this.#pa;
      const boothHost = [...this.#hosts.values()].find((host) => host.booth);
      if (pa && boothHost?.alignment) {
        boothHost.alignment.capabilities = capabilitiesOf(pa, lookahead);
        acoustic = true;
      }
    }
    if (syncScale !== undefined) {
      // How well §2 clock sync works: scales every device's residual and the uncertainty it reports.
      this.#clockSyncScale = syncScale;
      for (const device of this.scene.devices) {
        const base = this.#baseSync.get(device.id);
        if (!base) continue;
        device.syncErrorS = base.errorS * syncScale;
        device.clockUncertaintyS = base.uncertaintyS * syncScale;
      }
      acoustic = true;
    }
    if (outputCheck !== undefined) { this.settings.outputCheck = outputCheck; acoustic = true; }
    if (dopplerSearch !== undefined) { this.scene.estimator.dopplerSearch = dopplerSearch; acoustic = true; }
    if (autoPlayers !== undefined) this.settings.autoPlayers = autoPlayers;
    if (playback !== undefined) this.settings.playback = playback;
    if ((delivery !== undefined && delivery !== this.settings.delivery) || (transport !== undefined && transport !== this.settings.transport)
      || (bitrate !== undefined && bitrate !== this.settings.bitrate)) {
      // Delivery sets the phones' windows: measure it again, report again, and the plans follow.
      if (delivery !== undefined) this.settings.delivery = delivery;
      if (transport !== undefined) this.settings.transport = transport;
      if (bitrate !== undefined) {
        this.settings.bitrate = bitrate;
        this.scene.network.adaptive = bitrate === 'adaptive' ? { ...DEFAULT_ADAPTIVE } : null;
      }
      if (this.#report) this.#runDelivery();
      this.#field.clear();
      this.#version++;
      this.#sendReports();
    }
    if (weighting !== undefined && weighting !== this.settings.weighting) {
      // Who is planned changes: report again, and the plans follow.
      this.settings.weighting = weighting;
      this.#field.clear();
      this.#version++;
      this.#sendReports();
    }
    if (acoustic) this.#sceneChanged();
  }

  #sceneChanged(): void {
    this.#sceneRevision++;
    this.#field.clear();
    this.#version++;
    this.scheduleCalibration(300);
  }

  /** Everything the dashboard draws, except the field map. */
  state(): Record<string, unknown> {
    const now = this.#now();
    const probeKey = Object.entries(PROBES).find(([, probe]) => probe === this.scene.probe)?.[0] ?? 'ultrasonic';
    return {
      helperUrl: this.#options.helperUrl,
      version: this.#version,
      settings: this.settings,
      calibrating: Boolean(this.#calibrationTimer),
      scene: {
        bounds: this.scene.terrain.bounds,
        devices: this.scene.devices.map((device) => ({ ...device, ground: groundUnder(this.scene, device.x, device.y) })),
        reflectors: this.scene.reflectors,
        structures: this.scene.structures,
        calibrationMode: this.scene.calibrationMode,
        announceSlots: this.scene.announce.slots,
        paLookaheadS: this.scene.paLookaheadS,
        clockSyncScale: this.#clockSyncScale,
        noise: this.scene.noise,
        listeningPoint: this.scene.listeningPoint,
        air: this.scene.air,
        reachMeters: this.scene.reachMeters,
        probe: probeKey,
        probes: Object.fromEntries(Object.entries(PROBES).map(([key, probe]) => [key, probe.name])),
        detector: this.scene.estimator.detector,
        assumedTemperatureC: this.scene.estimator.temperatureC,
        musicDuringCalibration: this.scene.musicDuringCalibration,
        programCancellationDb: this.scene.programCancellationDb,
        dopplerSearch: this.scene.estimator.dopplerSearch,
        network: {
          cells: this.scene.network.cells.map(({ id, name, x, y, rangeM }) => ({ id, name, x, y, rangeM })),
          maxDelayS: this.scene.network.maxDelayS,
          bluetoothRangeM: this.scene.network.bluetooth.rangeM,
        },
      },
      soundings: this.settings.outputCheck ? this.#soundings?.report ?? null : null,
      parties: this.parties(),
      phones: Object.fromEntries([...this.#phones].map(([id, phone]) => [id, {
        sessionCode: phone.sessionCode, sync: phone.sync, ui: now - phone.uiSeenAt <= UI_TIMEOUT_MS,
      }])),
      // Observations and playback maps are the bulk of a large round and the dashboard draws none; the
      // calibrate route returns the whole report.
      report: this.#report && { ...this.#report, observations: undefined, playback: undefined },
      alignment: this.alignment(),
      delivery: this.delivery(),
    };
  }
}

function fail(code: string, message: string): BridgeReply {
  return { ok: false, error: { code, message } };
}
