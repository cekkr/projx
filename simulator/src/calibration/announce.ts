// Announces: short near-ultrasonic signals by which each device identifies itself, so several devices
// can sound at once and a microphone still tells them apart (P2P model §12 and §16). A prototype of a
// design that is not in the contract yet; its findings go to docs/PROTOCOL.md §7.
//
// Design: frequency-hopping codes. The band is split into p sub-bands (p prime) and the announce into p
// chips; code k (1 ≤ k < p) plays chip i in sub-band (k·i) mod p as a short up-chirp across it. Two
// different codes then share exactly one (chip, sub-band) cell at any whole-chip shift, so a matched
// filter for one code sees another at about 1/p of its own peak (0.145 at worst in practice, with
// partial chip overlaps).
//
// Each chip starts at a pseudo-random phase. Linear hopping steps a constant k sub-bands per chip, so
// a code overlaps its own neighbouring-sub-band chips all along a ridge of shifts; with structured
// (for example quadratic) phases those overlaps add up to a sidelobe of 0.41 of the peak, ahead of it.
// Random phases make them add incoherently: 0.216 at worst, which is the flat spectrum's own sinc
// sidelobe. The phase seed was chosen by searching 40 seeds for the lowest worst case.
//
// The chip lasts exactly 1/(sub-band width). Longer chips put a grating lobe of the autocorrelation at
// 1/(sub-band width) before the true peak, at about half its height, and the first-arrival search then
// reports an arrival that early (the simulator's first design, with 10 ms chips over 218 Hz, did).
// At 1/W the hop frequencies are orthogonal over a chip and the grating lobe falls where chips no
// longer overlap.

import type { Waveform } from './probe.ts';

const LOW_HZ = 17_600;
const HIGH_HZ = 20_000;
const PRIME = 17;

export const ANNOUNCE = {
  name: 'Announce 17.6–20 kHz, 17 hops',
  lowHz: LOW_HZ,
  highHz: HIGH_HZ,
  /** Sub-bands, chips, and the code modulus. */
  prime: PRIME,
  /** One over the sub-band width (141 Hz): 7.08 ms, so the announce lasts 120 ms. */
  chipS: PRIME / (HIGH_HZ - LOW_HZ),
  /** Raised-cosine edge of each chip, limiting spectral splatter between sub-bands. */
  rampS: 0.0005,
} as const;

/** Distinct codes: 1 … prime − 1. */
export const ANNOUNCE_CODES = ANNOUNCE.prime - 1;

/** Simulation-only alternative with the same code and less time per chip. */
export const FAST_ANNOUNCE_BAND = { lowHz: 20_500, highHz: 23_400 } as const satisfies AnnounceBand;

/** Sub-band of each chip for `code`. */
export function hopPattern(code: number): number[] {
  if (!Number.isInteger(code) || code < 1 || code >= ANNOUNCE.prime) {
    throw new RangeError(`announce code must be an integer from 1 to ${ANNOUNCE_CODES}`);
  }
  return Array.from({ length: ANNOUNCE.prime }, (_, chip) => (code * chip) % ANNOUNCE.prime);
}

function taper(t: number, chipS: number): number {
  const { rampS } = ANNOUNCE;
  if (t < rampS) return Math.sin((Math.PI * t) / (2 * rampS)) ** 2;
  if (t > chipS - rampS) return Math.sin((Math.PI * (chipS - t)) / (2 * rampS)) ** 2;
  return 1;
}

/** RMS of a unit-peak announce: a sinusoid (1/√2) under the chip tapers. */
function chipRms(chipS: number): number {
  const steps = 10_000;
  let sum = 0;
  for (let i = 0; i < steps; i++) sum += taper(((i + 0.5) / steps) * chipS, chipS) ** 2;
  return Math.sqrt(sum / steps / 2);
}
const ANNOUNCE_RMS = chipRms(ANNOUNCE.chipS);
const FAST_ANNOUNCE_RMS = chipRms(PRIME / (FAST_ANNOUNCE_BAND.highHz - FAST_ANNOUNCE_BAND.lowHz));

export interface AnnounceBand { lowHz: number; highHz: number }
/** Both experimental widths keep the reciprocal chip duration rule. */
export function validateAnnounceBand(band: AnnounceBand): void {
  const width = band.highHz - band.lowHz;
  if (!Number.isFinite(band.lowHz) || band.lowHz <= 0 || !Number.isFinite(band.highHz)
    || (width !== HIGH_HZ - LOW_HZ && width !== FAST_ANNOUNCE_BAND.highHz - FAST_ANNOUNCE_BAND.lowHz)) {
    throw new RangeError('announce band must be positive and 2400 or 2900 Hz wide');
  }
}
const cache = new Map<string, Waveform>();

/** The announce of `code`, unit peak. */
export function announceWaveform(code: number, band: AnnounceBand = ANNOUNCE): Waveform {
  validateAnnounceBand(band);
  const key = `${code}:${band.lowHz}:${band.highHz}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const hops = hopPattern(code);
  const chipPhases = hops.map((_, chip) => chipPhase(code, chip));
  const chipS = PRIME / (band.highHz - band.lowHz);
  const subBandHz = (band.highHz - band.lowHz) / PRIME;
  const durationS = PRIME * chipS;
  const sweep = subBandHz / chipS;
  const segmentAt = (t: number) => Math.min(PRIME - 1, Math.max(0, Math.floor(t / chipS)));
  const name = band.lowHz === ANNOUNCE.lowHz && band.highHz === ANNOUNCE.highHz
    ? ANNOUNCE.name : `Announce ${band.lowHz}–${band.highHz} Hz, 17 hops`;
  const waveform: Waveform = {
    name: `${name}, code ${code}`,
    durationS,
    lowHz: band.lowHz,
    highHz: band.highHz,
    rms: chipS === ANNOUNCE.chipS ? ANNOUNCE_RMS : FAST_ANNOUNCE_RMS,
    segmentsHz: hops.map((hop) => band.lowHz + (hop + 0.5) * subBandHz),
    segmentAt,
    at(t, phaseRad = 0) {
      if (t < 0 || t >= durationS) return 0;
      const chip = segmentAt(t);
      const local = t - chip * chipS;
      const start = band.lowHz + hops[chip]! * subBandHz;
      const phase = 2 * Math.PI * (start * local + 0.5 * sweep * local * local) + chipPhases[chip]! + phaseRad;
      return taper(local, chipS) * Math.sin(phase);
    },
  };
  cache.set(key, waveform);
  return waveform;
}

/**
 * Near-far limit: codes leak into each other at up to about −17 dB, so a device more than this much
 * louder than a neighbour must not sound in the same slot, or it buries the neighbour's code.
 */
export const NEAR_FAR_DB = 12;
/** Start offset between the devices sharing a slot, so their announces overlap less at a microphone. */
export const STAGGER_S = 0.25;

/** Seed of the chip phases (see the design note above). */
const PHASE_SEED = 35;

/** Pseudo-random starting phase of `chip` of `code`, radians: a 32-bit integer hash, portable to any language. */
export function chipPhase(code: number, chip: number): number {
  let h = Math.imul((code * 0x9e3779b1) ^ (chip * 0x85ebca6b) ^ PHASE_SEED, 0xc2b2ae35);
  h ^= h >>> 15;
  h = Math.imul(h, 0x27d4eb2f);
  h ^= h >>> 13;
  return (2 * Math.PI * (h >>> 0)) / 4294967296;
}

/** An announce resource: a shared time slot, a start offset in it, and a code (P2P model §16's colour). */
export interface AnnounceColor {
  slot: number;
  code: number;
  /** Start within the slot, seconds. */
  offsetS: number;
  /** No free colour was left among the device's neighbours, so it shares one with a neighbour. */
  conflicted: boolean;
}

/**
 * Greedy graph colouring of announce resources (P2P model §16): devices with the most neighbours go
 * first, and each takes a (slot, code) that no neighbour holds, in a slot where no neighbour is more
 * than NEAR_FAR_DB louder or quieter. Among the allowed colours it prefers the slot with the fewest
 * neighbours already in it, then the emptiest slot overall, so neighbours spread over time and rarely
 * need to hear each other while they are sounding themselves, and a code not yet used in that slot.
 * Devices sharing a slot then start STAGGER_S apart, in colouring order.
 *
 * `neighbours` must be symmetric; "neighbours" are devices whose announces could reach a common
 * microphone. `levelsDb` are announce levels (missing: all equal). Deterministic: ties follow `ids`.
 */
export function assignAnnounceColors(
  ids: readonly string[],
  neighbours: ReadonlyMap<string, ReadonlySet<string>>,
  slots: number,
  levelsDb: ReadonlyMap<string, number> = new Map(),
  codes = ANNOUNCE_CODES,
): Map<string, AnnounceColor> {
  if (!Number.isInteger(slots) || slots < 1) throw new RangeError('slots must be a positive integer');
  const degree = (id: string) => neighbours.get(id)?.size ?? 0;
  const order = ids.map((id, index) => ({ id, index })).sort((a, b) => degree(b.id) - degree(a.id) || a.index - b.index);
  const result = new Map<string, AnnounceColor>();
  const slotMembers: string[][] = Array.from({ length: slots }, () => []);
  const level = (id: string) => levelsDb.get(id) ?? 0;
  for (const { id } of order) {
    const aroundIds = [...(neighbours.get(id) ?? [])].filter((other) => result.has(other));
    const around = aroundIds.map((other) => result.get(other)!);
    const neighbourLoad = new Array<number>(slots).fill(0);
    const nearFar = new Array<number>(slots).fill(0);
    aroundIds.forEach((other, index) => {
      const slot = around[index]!.slot;
      neighbourLoad[slot]!++;
      if (Math.abs(level(other) - level(id)) > NEAR_FAR_DB) nearFar[slot]!++;
    });
    const conflicts = (slot: number, code: number) => around.filter((color) => color.slot === slot && color.code === code).length;
    const reuse = (slot: number, code: number) => slotMembers[slot]!.filter((other) => result.get(other)!.code === code).length;
    let best: { slot: number; code: number; key: number[] } | undefined;
    for (let slot = 0; slot < slots; slot++) {
      for (let code = 1; code <= codes; code++) {
        const key = [conflicts(slot, code) + nearFar[slot]!, neighbourLoad[slot]!, slotMembers[slot]!.length, reuse(slot, code), slot, code];
        if (!best || compare(key, best.key) < 0) best = { slot, code, key };
      }
    }
    result.set(id, { slot: best!.slot, code: best!.code, offsetS: 0, conflicted: best!.key[0]! > 0 });
    slotMembers[best!.slot]!.push(id);
  }
  for (const members of slotMembers) {
    members.forEach((id, index) => {
      result.get(id)!.offsetS = index * STAGGER_S;
    });
  }
  return result;
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return 0;
}
