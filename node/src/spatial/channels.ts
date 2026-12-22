// The channel field (docs/PROTOCOL.md §11, P2P §60): which part of a stereo or surround program each
// speaker plays, so that a listener facing the stage, wherever they stand, hears every channel and hears
// the left ones from their left.
//
// Each speaker emits one mix of the program's channels, m ≥ 0 with Σm ≤ 1 (it can never exceed the
// program's own peak, so a mix is never an amplification). Its delay and band gains are §9's and do not
// change. Around that delay each channel keeps a small offset of its own, so that the left channel rides
// the front of the stage's left loudspeaker and the right channel the right one's (`channelDelays`).
//
// Places come from two propagation times per member, from the host's left and right loudspeakers. They
// give the member's place in the stage's own frame (x from the left loudspeaker to the right one, y away
// from the stage) without coordinates or a compass, and which side is left, which distances between
// phones alone cannot tell. Then coordinate descent over the speakers' mixes minimises a cost over
// listeners sampled around every speaker: the image (channels displaced from each other the way the
// layout places them, by the energy vector), much more when it is mirrored, and any channel that is
// missing there. Pure and deterministic.

/** Program layouts. `surround` is 5.1. */
export type ChannelLayout = 'mono' | 'stereo' | 'surround';

export const CHANNEL_LAYOUTS: readonly ChannelLayout[] = ['mono', 'stereo', 'surround'];

/** Channel order on the wire and in PCM: stereo L R; surround L R C LFE Ls Rs. */
export const CHANNELS: Readonly<Record<ChannelLayout, readonly string[]>> = {
  mono: ['M'],
  stereo: ['L', 'R'],
  surround: ['L', 'R', 'C', 'LFE', 'Ls', 'Rs'],
};

/**
 * Where a listener facing the stage should hear each channel: unit vectors (to their right, towards the
 * stage), null for a channel without a direction. Stereo asks only for sides; surround uses the ITU-R
 * BS.775 azimuths (±30°, 0°, ±110°).
 */
export const CHANNEL_DIRECTIONS: Readonly<Record<ChannelLayout, ReadonlyArray<readonly [number, number] | null>>> = {
  mono: [null],
  stereo: [[-1, 0], [1, 0]],
  surround: [azimuth(-30), azimuth(30), azimuth(0), null, azimuth(-110), azimuth(110)],
};

/** Weights of the full downmix before normalization (ITU-R BS.775: centre, surrounds and LFE at −3 dB). */
const DOWNMIX_WEIGHTS: Readonly<Record<ChannelLayout, readonly number[]>> = {
  mono: [1],
  stereo: [1, 1],
  surround: [1, 1, Math.SQRT1_2, Math.SQRT1_2, Math.SQRT1_2, Math.SQRT1_2],
};

/** Mix gains on the wire are multiples of this. */
export const CHANNEL_GAIN_STEP = 0.001;
/** Slack for the sum of a mix read from JSON decimals. */
export const CHANNEL_SUM_TOLERANCE = 1e-9;

/** The whole program in one loudspeaker: what a speaker without a channel mix plays. Σ = 1 at most. */
export function downmix(layout: ChannelLayout): number[] {
  const weights = DOWNMIX_WEIGHTS[layout];
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return weights.map((weight) => wireGain(weight / total));
}

/**
 * Largest offset of a channel from its speaker's common delay (§11.4). Devices hold this much of a
 * stereo or surround program back, so an offset can also be negative.
 */
export const MAX_CHANNEL_DELAY_NANOS = 20_000_000;

/** What one speaker plays of the program: per channel, a linear gain and an offset from its common delay. */
export interface ChannelMix {
  gains: number[];
  delaysNanos: number[];
}

/** Which side of the stage plays each channel at the host: −1 left, 1 right, 0 both. */
const HOST_SIDES: Readonly<Record<ChannelLayout, readonly number[]>> = {
  mono: [0], stereo: [-1, 1], surround: [-1, 1, 0, 0, -1, 1],
};

/**
 * Channel offsets that put each channel on the front of the host loudspeaker that plays it: the common
 * delay meets the middle of the two fronts, each side arrives half their difference before or after it.
 */
export function channelDelays(layout: ChannelLayout, sides: HostSides): number[] {
  const half = Math.trunc((sides.rightNanos - sides.leftNanos) / 2);
  const offset = Math.max(-MAX_CHANNEL_DELAY_NANOS, Math.min(MAX_CHANNEL_DELAY_NANOS, half));
  return HOST_SIDES[layout].map((side) => side * offset || 0);
}

/** Whether a mix can be played safely: finite gains in [0, 1] whose sum is at most 1. */
export function isChannelMix(gains: readonly number[]): boolean {
  return gains.every((gain) => gain >= 0 && gain <= 1) && gains.reduce((sum, gain) => sum + gain, 0) <= 1 + CHANNEL_SUM_TOLERANCE;
}

/** Propagation times from the host's left and right loudspeakers to a member's microphone (§11.2). */
export interface HostSides {
  leftNanos: number;
  rightNanos: number;
  /** One standard deviation of their difference. The clock error common to both is not in it. */
  sigmaNanos: number;
}

/** A place in the stage's frame, metres: x from the left loudspeaker to the right, y away from the stage (< 0 behind it). */
export interface StagePlace {
  x: number;
  y: number;
}

/** Nominal speed of sound: distances here choose channels, nothing is timed with them (m/s). */
const SPEED = 343;
/** Stage widths searched, metres. */
const MIN_STAGE_M = 0.5;
const MAX_STAGE_M = 60;
/** Assumed when no two placed members hear each other. */
export const DEFAULT_STAGE_M = 6;
/** A member's own two ranges place it only when its side is at least this certain, metres. */
export const MAX_SIDE_SIGMA_M = 12;

/** The place in front of the stage that two ranges give, for a stage `stageM` wide. */
export function placeOf(sides: HostSides, stageM: number): StagePlace {
  const left = (Math.max(0, sides.leftNanos) / 1e9) * SPEED;
  const right = (Math.max(0, sides.rightNanos) / 1e9) * SPEED;
  const x = (left * left - right * right) / (2 * stageM);
  const squared = (left * left + right * right) / 2 - (stageM * stageM) / 4 - x * x;
  // Noise can put a member beyond the loudspeakers' axis: keep its range, on the axis.
  const range = Math.sqrt(Math.max(0, (left * left + right * right) / 2 - (stageM * stageM) / 4));
  return squared >= 0 ? { x, y: Math.sqrt(squared) } : { x: Math.sign(x) * range, y: 0 };
}

/** Uncertainty of a place's x, metres: the difference's error grows with range over stage width. */
export function sideSigmaM(sides: HostSides, stageM: number): number {
  const range = ((sides.leftNanos + sides.rightNanos) / 2e9) * SPEED;
  return (range / stageM) * (sides.sigmaNanos / 1e9) * SPEED;
}

/** Two members' distance, metres, as their microphones measured it. */
export interface MemberDistance {
  a: number;
  b: number;
  distanceM: number;
}

/**
 * The distance between the host's left and right loudspeakers that best explains the measured distances
 * between members (nobody types it in): places scale with 1/width across the stage. Robust least
 * squares over a logarithmic grid, refined once; `DEFAULT_STAGE_M` when no pair informs it.
 */
export function fitStageWidth(sides: ReadonlyArray<HostSides | undefined>, pairs: readonly MemberDistance[]): number {
  let floor = MIN_STAGE_M;
  for (const entry of sides) {
    // No difference of ranges exceeds the distance between the loudspeakers.
    if (entry) floor = Math.max(floor, ((Math.abs(entry.leftNanos - entry.rightNanos) - 3 * entry.sigmaNanos) / 1e9) * SPEED);
  }
  const usable = pairs.filter(({ a, b, distanceM }) => sides[a] && sides[b] && distanceM > 0);
  const lowest = Math.min(floor, MAX_STAGE_M);
  if (usable.length === 0) return Math.min(MAX_STAGE_M, Math.max(DEFAULT_STAGE_M, lowest));
  const cost = (width: number): number => {
    let sum = 0;
    for (const { a, b, distanceM } of usable) {
      const p = placeOf(sides[a]!, width);
      const q = placeOf(sides[b]!, width);
      const error = Math.hypot(p.x - q.x, p.y - q.y) - distanceM;
      const scale = 1 + 0.1 * distanceM + sideSigmaM(sides[a]!, width) + sideSigmaM(sides[b]!, width);
      sum += robust(error / scale);
    }
    return sum;
  };
  const search = (from: number, to: number, steps: number): number => {
    let best = from;
    let bestCost = Infinity;
    for (let i = 0; i <= steps; i++) {
      const width = from * (to / from) ** (i / steps);
      const value = cost(width);
      if (value < bestCost) {
        bestCost = value;
        best = width;
      }
    }
    return best;
  };
  const coarse = search(lowest, MAX_STAGE_M, 48);
  const ratio = (MAX_STAGE_M / lowest) ** (1 / 48);
  return search(Math.max(lowest, coarse / ratio), Math.min(MAX_STAGE_M, coarse * ratio), 24);
}

/** Neighbours used to place one member: its nearest ones, whose distances say most. */
const PLACE_NEIGHBOURS = 8;
/** Two candidate places closer than this are the same answer, metres. */
const SAME_PLACE_M = 5;
/** A neighbour's evidence, in robust units (0 agrees, 1 rules out): how much better the best candidate must be, and how well it must fit. */
const PLACE_MARGIN = 0.5;
const PLACE_MISFIT = 0.3;
/** Evidence against a place next to someone who does not hear the member, for each of up to two. */
const UNHEARD_COST = 0.4;

/**
 * The members' places from their two ranges and their distances to each other. Two ranges leave two
 * things open that neighbours settle: whether a member stands in front of the stage or behind it (y < 0),
 * and, far out, where along its circle around the stage it is. Members join one at a time, the least
 * ambiguous first, each at whichever of its candidates its placed neighbours agree on: its own place on
 * either side of the stage, or where its circle meets a neighbour's distance. Silence counts too: members
 * placed side by side would hear each other. A group no neighbour links to the others is taken to be in
 * front, unless it would then stand among members it does not hear. Undefined: no usable place.
 */
export function placeMembers(
  sides: ReadonlyArray<HostSides | undefined>, pairs: readonly MemberDistance[], stageM: number,
): Array<StagePlace | undefined> {
  const places: Array<StagePlace | undefined> = sides.map(() => undefined);
  const own = sides.map((entry) => entry && placeOf(entry, stageM));
  const sigma = sides.map((entry) => (entry ? sideSigmaM(entry, stageM) : Infinity));
  const neighbours = sides.map((): Array<{ index: number; distanceM: number }> => []);
  for (const { a, b, distanceM } of pairs) {
    if (!own[a] || !own[b] || !(distanceM > 0)) continue;
    neighbours[a]!.push({ index: b, distanceM });
    neighbours[b]!.push({ index: a, distanceM });
  }
  const hears = neighbours.map((list) => new Set(list.map(({ index }) => index)));
  /** As close as the nearest quarter of the pairs that do hear each other. */
  const measured = pairs.map(({ distanceM }) => distanceM).filter((distance) => distance > 0).sort((a, b) => a - b);
  const earshotM = measured[Math.floor(measured.length / 4)] ?? 0;
  /** Placed members that should have heard a member at this place, and did not. */
  const unheard = (index: number, place: StagePlace, among: (other: number) => boolean = () => true): number => {
    let count = 0;
    places.forEach((at, other) => {
      if (at && other !== index && !hears[index]!.has(other) && among(other) && Math.hypot(at.x - place.x, at.y - place.y) < earshotM) count++;
    });
    return count;
  };
  for (const list of neighbours) list.sort((p, q) => p.distanceM - q.distanceM || p.index - q.index);

  /** A member's best candidate among its placed neighbours, and how clearly it beats the others. */
  const judge = (index: number): { place: StagePlace; margin: number } | undefined => {
    const near = neighbours[index]!.filter((entry) => places[entry.index]).slice(0, PLACE_NEIGHBOURS);
    if (near.length === 0) return undefined;
    const { x, y } = own[index]!;
    const range = Math.hypot(x, y);
    const candidates: StagePlace[] = sigma[index]! <= MAX_SIDE_SIGMA_M ? [{ x, y }, { x, y: -y }] : [];
    for (const { index: other, distanceM } of near) {
      const { x: ox, y: oy } = places[other]!;
      const apart = Math.hypot(ox, oy);
      if (apart === 0 || range === 0) continue;
      // Where the member's circle around the stage comes nearest to `distanceM` from this neighbour.
      const cosine = Math.max(-1, Math.min(1, (range * range + apart * apart - distanceM * distanceM) / (2 * range * apart)));
      for (const turn of [Math.acos(cosine), -Math.acos(cosine)]) {
        const angle = Math.atan2(oy, ox) + turn;
        candidates.push({ x: range * Math.cos(angle), y: range * Math.sin(angle) });
      }
    }
    const costs = candidates.map((place) => {
      let sum = robust((place.x - x) / (1 + sigma[index]!)) + UNHEARD_COST * Math.min(2, unheard(index, place));
      for (const { index: other, distanceM } of near) {
        const error = Math.hypot(place.x - places[other]!.x, place.y - places[other]!.y) - distanceM;
        sum += robust(error / (1 + 0.1 * distanceM + Math.min(sigma[other]!, MAX_SIDE_SIGMA_M)));
      }
      return sum;
    });
    let best = 0;
    for (let i = 1; i < costs.length; i++) if (costs[i]! < costs[best]!) best = i;
    if (costs.length === 0 || costs[best]! > PLACE_MISFIT * (near.length + 1)) return undefined;
    let rival = Infinity;
    candidates.forEach((place, i) => {
      if (Math.hypot(place.x - candidates[best]!.x, place.y - candidates[best]!.y) > SAME_PLACE_M) rival = Math.min(rival, costs[i]!);
    });
    return { place: candidates[best]!, margin: rival - costs[best]! };
  };

  const seeds = sides.map((_, index) => index).filter((index) => sigma[index]! <= MAX_SIDE_SIGMA_M)
    .sort((a, b) => sigma[a]! - sigma[b]! || a - b);
  const judged = sides.map((): ReturnType<typeof judge> => undefined);
  let group: number[] = [];
  const settle = (index: number, place: StagePlace) => {
    places[index] = place;
    group.push(index);
    for (const { index: other } of neighbours[index]!) if (!places[other]) judged[other] = judge(other);
  };
  for (;;) {
    let next = -1;
    for (let i = 0; i < judged.length; i++) {
      const entry = judged[i];
      if (!places[i] && entry && entry.margin >= PLACE_MARGIN && (next < 0 || entry.margin > judged[next]!.margin)) next = i;
    }
    if (next >= 0) {
      settle(next, judged[next]!.place);
      continue;
    }
    // The group is complete. Behind the stage it may fit among the others better.
    const outside = (other: number) => !group.includes(other);
    const conflicts = (side: 1 | -1) => group.reduce((sum, index) => (
      sum + unheard(index, { x: places[index]!.x, y: side * places[index]!.y }, outside)), 0);
    if (conflicts(1) > conflicts(-1)) for (const index of group) places[index] = { x: places[index]!.x, y: -places[index]!.y };
    group = [];
    // The surest of the rest starts another.
    const seed = seeds.find((index) => !places[index]);
    if (seed === undefined) return places;
    settle(seed, own[seed]!);
  }
}

/** A squared error that counts at most 1. */
function robust(error: number): number {
  return (error * error) / (1 + error * error);
}

/** One loudspeaker's contribution at a listener: its energy there and the unit vector towards it. */
export interface ChannelContribution {
  energy: number;
  /** Towards the listener's right, and towards the stage. */
  right: number;
  front: number;
  /** Channel gains it plays. */
  mix: readonly number[];
}

export interface ChannelImage {
  /**
   * How far the channels are displaced from each other the way the layout places them: 1 when each is
   * exactly in its direction, 0 when they coincide (mono), negative when mirrored.
   */
  image: number;
  /** The quietest channel against its share of the program (the downmix's), dB; 0 at best. */
  weakestDb: number;
}

/** What a listener hears of the channel field, from the loudspeakers' energies (Gerzon's energy vectors). */
export function channelImage(layout: ChannelLayout, contributions: Iterable<ChannelContribution>): ChannelImage {
  const field = new Float64Array(3 * CHANNELS[layout].length);
  for (const { energy, right, front, mix } of contributions) addToField(field, mix, energy, right, front, 1);
  return imageOf(LAYOUTS[layout], field);
}

export interface ChannelSource extends StagePlace {
  /** Acoustic power: energy at 1 m, any scale shared by all. */
  power: number;
  /** The mix it had; undefined for a new speaker (the downmix). */
  previous?: readonly number[] | undefined;
  /** It plays the downmix whatever is planned (a speaker on the band-limited program). */
  fixed?: boolean;
}

export interface ChannelFieldOptions {
  /** Listeners sampled on each ring around a speaker. */
  directions: number;
  /** Rings, as shares of the distance to the nearest other speaker. */
  rings: readonly number[];
  /** Bounds of a ring's reference distance, metres. */
  minGapM: number;
  maxGapM: number;
  /** Loudspeakers this far under the loudest at a listener are left out, dB. */
  audibleDb: number;
  /** Extra cost of a mirrored image. */
  mirrorWeight: number;
  /** A channel may be this far under its share for free, dB. */
  missingDb: number;
  /** Cost per dB² beyond it. */
  missingWeight: number;
  /** A speaker changes its mix only when its listeners' mean cost falls by this. */
  hysteresis: number;
  sweeps: number;
}

export const DEFAULT_CHANNEL_FIELD_OPTIONS: Readonly<ChannelFieldOptions> = {
  directions: 8,
  rings: [0.35, 0.7],
  minGapM: 2,
  maxGapM: 80,
  audibleDb: 20,
  mirrorWeight: 2,
  missingDb: 3,
  missingWeight: 0.05,
  hysteresis: 0.002,
  sweeps: 12,
};

/**
 * Every speaker's channel mix. `host` is the stage: its power per loudspeaker and width; it plays every
 * channel from its own loudspeakers (surrounds from the front ones). Returns one mix per source.
 */
export function assignChannels(
  layout: ChannelLayout,
  sources: readonly ChannelSource[],
  host: { power: number; stageM: number },
  options: Partial<ChannelFieldOptions> = {},
): number[][] {
  const settings = { ...DEFAULT_CHANNEL_FIELD_OPTIONS, ...options };
  const neutral = downmix(layout);
  if (layout === 'mono') return sources.map(() => neutral);
  const model = LAYOUTS[layout];
  const candidates = candidateMixes(layout);
  const mixes = sources.map(({ previous, fixed }) => (fixed || !previous ? undefined : candidates.find((mix) => sameMix(mix, previous))) ?? candidates[0]!);

  // Listeners around every speaker, and who is heard at each.
  const cellM = 40;
  const grid = new Map<string, number[]>();
  sources.forEach((source, index) => {
    const key = `${Math.floor(source.x / cellM)}:${Math.floor(source.y / cellM)}`;
    const cell = grid.get(key);
    if (cell) cell.push(index);
    else grid.set(key, [index]);
  });
  const loudestPower = Math.max(0, ...sources.map((source) => source.power));
  const near = (x: number, y: number, radiusM: number): number[] => {
    if (radiusM > 12 * cellM) return sources.map((_, index) => index);
    const found: number[] = [];
    for (let i = Math.floor((x - radiusM) / cellM); i <= Math.floor((x + radiusM) / cellM); i++) {
      for (let j = Math.floor((y - radiusM) / cellM); j <= Math.floor((y + radiusM) / cellM); j++) {
        found.push(...(grid.get(`${i}:${j}`) ?? []));
      }
    }
    return found.sort((a, b) => a - b);
  };
  const fields: Float64Array[] = [];
  const pointsOf: Array<Array<{ point: number; energy: number; right: number; front: number }>> = sources.map(() => []);
  const audible = 10 ** (-settings.audibleDb / 10);
  sources.forEach((source, index) => {
    let gap = settings.maxGapM;
    sources.forEach((other, at) => {
      const distance = Math.hypot(other.x - source.x, other.y - source.y);
      if (at !== index) gap = Math.min(gap, distance);
    });
    gap = Math.max(settings.minGapM, gap);
    for (const ring of settings.rings) {
      for (let k = 0; k < settings.directions; k++) {
        const angle = (2 * Math.PI * (k + 0.5)) / settings.directions;
        const x = source.x + ring * gap * Math.cos(angle);
        const y = source.y + ring * gap * Math.sin(angle);
        const [facingX, facingY] = facing(x, y);
        const own = source.power / Math.max(1, ring * gap) ** 2;
        const heard: Array<{ at: number; energy: number; right: number; front: number }> = [];
        const reach = Math.sqrt(loudestPower / (own * audible));
        for (const at of near(x, y, reach)) {
          const other = sources[at]!;
          heard.push({ at, ...seenFrom(x, y, facingX, facingY, other.x, other.y, other.power) });
        }
        const field = new Float64Array(3 * neutral.length);
        const stage = stageContributions(layout, x, y, host);
        const loudest = Math.max(...heard.map((entry) => entry.energy), ...stage.map((entry) => entry.energy));
        for (const entry of stage) {
          if (entry.energy >= loudest * audible) addToField(field, entry.mix, entry.energy, entry.right, entry.front, 1);
        }
        const point = fields.length;
        fields.push(field);
        for (const { at, energy, right, front } of heard) {
          if (energy < loudest * audible) continue;
          addToField(field, mixes[at]!, energy, right, front, 1);
          pointsOf[at]!.push({ point, energy, right, front });
        }
      }
    }
  });

  const costAt = listenerCost(model, settings);
  const costs = fields.map(costAt);
  const energiesOf = new Map(candidates.map((mix) => [mix, mix.map((gain) => gain * gain)]));
  const trial = new Float64Array(3 * neutral.length);
  for (let sweep = 0; sweep < settings.sweeps; sweep++) {
    let moved = false;
    for (const index of sources.keys()) {
      const at = pointsOf[index]!;
      if (at.length === 0 || sources[index]!.fixed) continue;
      const current = mixes[index]!;
      const playing = energiesOf.get(current)!;
      const before = at.reduce((sum, { point }) => sum + costs[point]!, 0);
      let best = current;
      let bestCost = before - settings.hysteresis * at.length;
      for (const mix of candidates) {
        if (mix === current) continue;
        const energies = energiesOf.get(mix)!;
        let total = 0;
        // Costs are never negative: a mix already worse than the best one needs no more listeners.
        for (let i = 0; i < at.length && total < bestCost; i++) {
          const { point, energy, right, front } = at[i]!;
          const field = fields[point]!;
          for (let channel = 0; channel < energies.length; channel++) {
            const change = (energies[channel]! - playing[channel]!) * energy;
            trial[3 * channel] = field[3 * channel]! + change;
            trial[3 * channel + 1] = field[3 * channel + 1]! + change * right;
            trial[3 * channel + 2] = field[3 * channel + 2]! + change * front;
          }
          total += costAt(trial);
        }
        if (total < bestCost) {
          bestCost = total;
          best = mix;
        }
      }
      if (best === current) continue;
      moved = true;
      mixes[index] = best;
      for (const { point, energy, right, front } of at) {
        const field = fields[point]!;
        addToField(field, current, energy, right, front, -1);
        addToField(field, best, energy, right, front, 1);
        costs[point] = costAt(field);
      }
    }
    if (!moved) break;
  }
  return mixes.map((mix) => [...mix]);
}

/** The stage's loudspeakers at a listener: the host plays each channel itself. */
export function stageContributions(
  layout: ChannelLayout, x: number, y: number, host: { power: number; stageM: number },
): ChannelContribution[] {
  const [facingX, facingY] = facing(x, y);
  const side = (at: number, mix: readonly number[]) => ({ ...seenFrom(x, y, facingX, facingY, at, 0, host.power), mix });
  if (layout === 'mono') return [side(0, [1])];
  if (layout === 'stereo') return [side(-host.stageM / 2, [1, 0]), side(host.stageM / 2, [0, 1])];
  const half = Math.SQRT1_2;
  // The centre as a phantom between the fronts, the surrounds folded into their side.
  return [side(-host.stageM / 2, [1, 0, 0.5, 0.5, half, 0]), side(host.stageM / 2, [0, 1, 0.5, 0.5, 0, half])];
}

/** Unit vector from a place towards the stage (straight ahead on the stage itself). */
export function facing(x: number, y: number): [number, number] {
  const distance = Math.hypot(x, y);
  return distance > 0 ? [-x / distance, -y / distance] : [0, -1];
}

/** A source's energy at (x, y) and its direction for a listener facing (fx, fy). */
export function seenFrom(
  x: number, y: number, fx: number, fy: number, sx: number, sy: number, power: number,
): { energy: number; right: number; front: number } {
  const dx = sx - x;
  const dy = sy - y;
  const distance = Math.max(Math.hypot(dx, dy), 1e-6);
  // The stage frame has y away from the stage, so a listener facing −y has +x at their right.
  return {
    energy: power / Math.max(1, distance) ** 2,
    right: (-fy * dx + fx * dy) / distance,
    front: (fx * dx + fy * dy) / distance,
  };
}

/** Channels a surround speaker may lean towards together: a side, the front, the back. */
const CHANNEL_GROUPS: Readonly<Record<ChannelLayout, ReadonlyArray<readonly number[]>>> = {
  mono: [],
  stereo: [[0], [1]],
  surround: [[0], [1], [2], [0, 4], [1, 5], [4, 5]],
};
/** How far a mix leans from the downmix towards its channels alone. */
const LEANS: readonly number[] = [0.25, 0.5, 1];

/** The mixes a speaker may play: the downmix, and leaning by steps towards one direction or a side. */
export function candidateMixes(layout: ChannelLayout): number[][] {
  const neutral = downmix(layout);
  const lfe = CHANNELS[layout].indexOf('LFE');
  // Every speaker keeps the LFE's share: it has no direction, and any loudspeaker may be the only one near.
  const reserved = lfe >= 0 ? neutral[lfe]! : 0;
  const result = [neutral];
  for (const group of CHANNEL_GROUPS[layout]) {
    const total = group.reduce((sum, channel) => sum + neutral[channel]!, 0);
    for (const lean of LEANS) {
      result.push(neutral.map((gain, channel) => {
        if (channel === lfe) return gain;
        const alone = group.includes(channel) ? (gain / total) * (1 - reserved) : 0;
        return wireGain(gain + lean * (alone - gain));
      }));
    }
  }
  return result;
}

export function sameMix(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((gain, index) => Math.abs(gain - b[index]!) < CHANNEL_GAIN_STEP / 2);
}

interface LayoutModel {
  /** Directional channels, their targets relative to the targets' mean, and the squared sum of those. */
  directional: number[];
  targets: Array<[number, number]>;
  extent: number;
  /** Each channel's share of the downmix's energy. */
  share: number[];
}

function layoutModel(layout: ChannelLayout): LayoutModel {
  const directions = CHANNEL_DIRECTIONS[layout];
  const directional = directions.flatMap((direction, index) => (direction ? [index] : []));
  const mean = (axis: 0 | 1) => directional.reduce((sum, index) => sum + directions[index]![axis], 0) / Math.max(1, directional.length);
  const [meanX, meanY] = [mean(0), mean(1)];
  const targets = directional.map((index): [number, number] => [directions[index]![0] - meanX, directions[index]![1] - meanY]);
  const energies = downmix(layout).map((gain) => gain * gain);
  const total = energies.reduce((sum, energy) => sum + energy, 0);
  return {
    directional, targets,
    extent: targets.reduce((sum, [x, y]) => sum + x * x + y * y, 0),
    share: energies.map((energy) => energy / total),
  };
}

const LAYOUTS: Readonly<Record<ChannelLayout, LayoutModel>> = {
  mono: layoutModel('mono'), stereo: layoutModel('stereo'), surround: layoutModel('surround'),
};

/** Per channel: energy, and energy times direction (right, front). */
function addToField(field: Float64Array, mix: readonly number[], energy: number, right: number, front: number, sign: number): void {
  for (let channel = 0; channel < mix.length; channel++) {
    const part = sign * mix[channel]! * mix[channel]! * energy;
    field[3 * channel]! += part;
    field[3 * channel + 1]! += part * right;
    field[3 * channel + 2]! += part * front;
  }
}

/** Shares are clamped here so a silent channel stays comparable, dB. */
const SILENT_DB = -30;

/** A channel's level against its share of the program there, dB: at most 0. */
function shareDb(energy: number, total: number, share: number): number {
  return Math.min(0, Math.max(SILENT_DB, 10 * Math.log10(Math.max(energy / total, 1e-12) / share)));
}

function programEnergy(field: Float64Array): number {
  let total = 0;
  for (let at = 0; at < field.length; at += 3) total += Math.max(0, field[at]!);
  return total;
}

function imageOf(model: LayoutModel, field: Float64Array): ChannelImage {
  const total = programEnergy(field);
  if (!(total > 0)) return { image: 0, weakestDb: SILENT_DB };
  return {
    image: displacement(model, field, total),
    weakestDb: Math.min(...model.share.map((share, channel) => shareDb(field[3 * channel]!, total, share))),
  };
}

function displacement({ directional, targets, extent }: LayoutModel, field: Float64Array, total: number): number {
  if (!(extent > 0)) return 0;
  // A channel nobody plays here has no direction: it sits at the others' mean and earns nothing.
  let meanX = 0;
  let meanY = 0;
  let count = 0;
  for (const channel of directional) {
    const energy = field[3 * channel]!;
    if (!(energy > total * 1e-6)) continue;
    meanX += field[3 * channel + 1]! / energy;
    meanY += field[3 * channel + 2]! / energy;
    count++;
  }
  let sum = 0;
  for (let index = 0; index < directional.length; index++) {
    const channel = directional[index]!;
    const energy = field[3 * channel]!;
    if (!(energy > total * 1e-6)) continue;
    const target = targets[index]!;
    sum += (field[3 * channel + 1]! / energy - meanX / count) * target[0] + (field[3 * channel + 2]! / energy - meanY / count) * target[1];
  }
  return sum / extent;
}

/** What a listener there would lose: the image short of the layout's, more when mirrored, and channels missing. */
function listenerCost(model: LayoutModel, settings: ChannelFieldOptions): (field: Float64Array) => number {
  const free = 10 ** (-settings.missingDb / 10);
  return (field) => {
    const total = programEnergy(field);
    const image = total > 0 ? displacement(model, field, total) : 0;
    let cost = (1 - image) ** 2 + (image < 0 ? settings.mirrorWeight * image * (image - 1) : 0);
    for (let channel = 0; channel < model.share.length; channel++) {
      const share = model.share[channel]!;
      if (total > 0 && field[3 * channel]! >= total * share * free) continue;
      const missing = -settings.missingDb - (total > 0 ? shareDb(field[3 * channel]!, total, share) : SILENT_DB);
      cost += settings.missingWeight * missing * missing;
    }
    return cost;
  };
}

function azimuth(degrees: number): [number, number] {
  const angle = (degrees * Math.PI) / 180;
  return [Math.sin(angle), Math.cos(angle)];
}

/** A gain on the wire's grid, rounded down so a mix's sum never grows. */
function wireGain(gain: number): number {
  return Math.floor(gain / CHANNEL_GAIN_STEP + 1e-9) / Math.round(1 / CHANNEL_GAIN_STEP);
}
