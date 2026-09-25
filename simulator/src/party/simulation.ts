// The live simulation: the scene, the parties on the helper (the DJ app's and virtual ones), the
// simulated phones and their party membership, and the calibration of the booth party. It answers
// the simulated phones' bridge calls (docs/BRIDGE.md) the way native code would.

import type { Dsp } from 'appx-dsp';
import { describePlayer, normalizeSnapshot } from 'appx-mobile-ui/party';
import { isSessionCode } from 'appx-node-helper/protocol';
import { runCalibration, type CalibrationReport } from '../calibration/run.ts';
import { computeField, type FieldMap, type Playback } from '../world/field.ts';
import { groundUnder } from '../world/propagation.ts';
import { hillScene, PROBES, type Device, type Scene } from '../world/scene.ts';
import { heightAt } from '../world/terrain.ts';
import { HelperError, HelperPeer } from './helper-peer.ts';
import { nearbySets, type PartyFootprint } from './reach.ts';

export type SyncState = 'joining' | 'calibrating' | 'in_sync';
export type PlaybackMode = 'estimated' | 'ideal' | 'none';

interface PhoneState {
  peer: HelperPeer | null;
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
}

export interface SimulationOptions {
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
}

const UI_TIMEOUT_MS = 5_000;
const VIRTUAL_SYNC_MS = 3_000;
const BOOTH_NAME = 'Hill booth (simulated DJ)';

type BridgeReply = { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: string; message: string } };

export class Simulation {
  scene: Scene;
  readonly settings: Settings = { autoPlayers: true, playback: 'estimated' };
  readonly #options: SimulationOptions;
  readonly #now: () => number;
  readonly #phones = new Map<string, PhoneState>();
  readonly #hosts = new Map<string, VirtualHost>();
  #boothPending = false;
  #report: CalibrationReport | null = null;
  #calibratedMembers = '';
  #calibrationTimer: ReturnType<typeof setTimeout> | undefined;
  #field = new Map<PlaybackMode, FieldMap>();
  #terrainGrid: { nx: number; ny: number; heights: number[] } | null = null;
  #tick: ReturnType<typeof setInterval> | undefined;
  #stopped = false;
  /** Bumped whenever the field map or the report changes, so the dashboard knows to refetch. */
  #version = 0;

  constructor(options: SimulationOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => performance.now());
    this.scene = options.scene ?? hillScene();
    for (const device of this.scene.devices.filter((entry) => entry.kind === 'phone')) {
      this.#phones.set(device.id, {
        peer: null, sessionCode: null, sync: 'joining', joinedAt: 0, pending: false, uiSeenAt: -Infinity, declined: new Set(),
      });
    }
  }

  /** Opens the virtual parties and starts the once-a-second update loop. */
  async start(): Promise<void> {
    for (const party of this.scene.parties) {
      await this.#openHost(party.id, party.name, party.x, party.y, false);
    }
    await this.update();
    this.#tick = setInterval(() => void this.update(), 1_000);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#tick);
    clearTimeout(this.#calibrationTimer);
    for (const phone of this.#phones.values()) phone.peer?.close();
    for (const host of this.#hosts.values()) host.peer.close();
  }

  async #openHost(id: string, name: string, x: number, y: number, booth: boolean): Promise<void> {
    const peer = await HelperPeer.connect(this.#options.helperUrl);
    const created = await peer.request({ type: 'session.create', name }, 'session.created');
    this.#hosts.set(id, { peer, sessionCode: String(created.sessionCode), name, x, y, booth });
  }

  get #pa(): Device | undefined {
    return this.scene.devices.find((device) => device.kind === 'pa');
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
    const members = this.#calibrationMembers().join(',');
    if (members !== this.#calibratedMembers && !this.#calibrationTimer) this.scheduleCalibration();
  }

  /** The DJ app's party takes the booth; without one, a simulated DJ plays there. */
  async #reconcileBooth(): Promise<void> {
    if (this.#boothPending) return;
    const external = this.#externalSessions().length > 0;
    const virtual = [...this.#hosts].find(([, host]) => host.booth);
    this.#boothPending = true;
    try {
      if (external && virtual) {
        virtual[1].peer.close();
        this.#hosts.delete(virtual[0]);
      } else if (!external && !virtual) {
        const pa = this.#pa;
        await this.#openHost('booth', BOOTH_NAME, pa?.x ?? 0, pa?.y ?? 0, true);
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

  /** Runs one calibration round of the booth party now. */
  calibrate(): CalibrationReport {
    const members = this.#calibrationMembers();
    this.#report = runCalibration(this.scene, this.#options.dsp, { deviceIds: members });
    this.#calibratedMembers = members.join(',');
    this.#field.clear();
    this.#version++;
    const booth = this.#booth();
    for (const [id, phone] of this.#phones) {
      if (!booth || phone.sessionCode !== booth.sessionCode || !members.includes(id)) continue;
      const result = this.#report.devices.find((device) => device.id === id);
      phone.sync = result?.alignment?.calibrated ? 'in_sync' : 'calibrating';
    }
    return this.#report;
  }

  get report(): CalibrationReport | null {
    return this.#report;
  }

  /** What listeners hear across the venue with the chosen playback. Cached until the next change. */
  field(mode: PlaybackMode = this.settings.playback): FieldMap {
    let field = this.#field.get(mode);
    if (!field) {
      const playback = new Map<string, Playback>(Object.entries(this.#report?.playback[mode] ?? {}));
      const pa = this.#pa;
      if (playback.size === 0 && pa) playback.set(pa.id, { delayS: 0, gainDb: 0, timingErrorS: 0 });
      field = computeField(this.scene, playback);
      this.#field.set(mode, field);
    }
    return field;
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
    return {
      location: device.locationOff ? 'denied' : 'ready',
      sets,
      joined: joinedSet ? { ...joinedSet, sync: phone.sync } : null,
    };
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
    const playback = choice('playback', ['estimated', 'ideal', 'none'] as const);

    let acoustic = false;
    if (temperature !== undefined) { this.scene.air.temperatureC = temperature; acoustic = true; }
    if (humidity !== undefined) { this.scene.air.humidityPercent = humidity; acoustic = true; }
    if (assumed !== undefined) { this.scene.estimator.temperatureC = assumed; acoustic = true; }
    if (cancellation !== undefined) { this.scene.programCancellationDb = cancellation; acoustic = true; }
    if (probe !== undefined) { this.scene.probe = PROBES[probe]!; acoustic = true; }
    if (detector !== undefined) { this.scene.estimator.detector = detector; acoustic = true; }
    if (music !== undefined) { this.scene.musicDuringCalibration = music; acoustic = true; }
    if (autoPlayers !== undefined) this.settings.autoPlayers = autoPlayers;
    if (playback !== undefined) this.settings.playback = playback;
    if (acoustic) this.#sceneChanged();
  }

  #sceneChanged(): void {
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
      },
      parties: this.parties(),
      phones: Object.fromEntries([...this.#phones].map(([id, phone]) => [id, {
        sessionCode: phone.sessionCode, sync: phone.sync, ui: now - phone.uiSeenAt <= UI_TIMEOUT_MS,
      }])),
      report: this.#report,
    };
  }
}

function fail(code: string, message: string): BridgeReply {
  return { ok: false, error: { code, message } };
}
