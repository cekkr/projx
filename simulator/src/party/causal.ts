// A prototype of the causal field's planner (docs/P2P_SoundPropagationProtocol.md §59.7), built on what
// a session's reports carry: one-way times, relevances per band, and delivery windows. It starts from a
// plan of the helper's (who plays, the DJ set's delay, band gains) and replaces its timing and its cuts:
//
// - Which copies are audible is judged at each microphone's zone edge (P2P §58.2: half-way to the next
//   speaker), where its listeners stand; when they arrive is judged at the microphone, so the nearest
//   listeners hear their speaker in step.
// - Every speaker is timed in the order the host's sound reaches it through the speakers that hear each
//   other (a shortest-path search from the host), no more than `compressionS` ahead of the last audible
//   copy its listeners hear, nor of the host's front wherever the host is heard at all (precedence
//   compression with §56.3's lead cap: compressing against the first copy only lets a chain of speakers
//   run ahead of the host, which then lands late where it still carries), never more than `leadS` after
//   the first (no pre-echo), and never so early that it reaches a timed speaker's listeners more than
//   `leadS` before that speaker plays (no audible timelike pair).
// - Where the flow passes `budgetS`, the clock steps down by whole steps of `budgetS − resetS` (a
//   horizon), so past it the field keeps the flow's shape instead of one instant.
// - A speaker whose delivery cannot meet the flow at all is `late` (silent), as in the DJ zone.
// - Cuts, per band and only downwards: at every microphone, a copy louder against the loudest arrival
//   than the masking kernel `maskingDb` allows at its lateness is cut until it is not. The host is never
//   cut: a speaker ahead of the host's sound by more than the precedence window, where the host is
//   audible against it, is muted in that band (a partial cut would leave a ring around it where the two
//   are comparable). Below −24 dB a band is muted.
//
// Pure and deterministic. No product code uses it; the helper's planner (node/src/spatial) is the
// contract.

import type { CalibrationReport } from '../calibration/run.ts';
import type { Scene } from '../world/scene.ts';

export interface CausalOptions {
  /** Precedence compression: how much earlier than the flow's first arrival a speaker may play, seconds. */
  compressionS: number;
  /** How much later than an audible copy's arrival a speaker may play (its listeners hear that copy first), seconds. */
  leadS: number;
  /** The delay budget: no speaker plays later unless its delivery starts later, seconds. */
  budgetS: number;
  /** Where a group no host flow reaches plays, and the lowest a horizon steps the clock down to, seconds. */
  resetS: number;
  /** An arrival counts in the graph from this relevance (−20 dB) under the plan's gains. */
  audibleRelevance: number;
  /** The kernel's floor: the most it asks of a copy far off the loudest arrival, dB (P2P §59.6 proposes −20). */
  maskingFloorDb: number;
  /** Passes of the cut step. */
  passes: number;
}

export const DEFAULT_CAUSAL_OPTIONS: CausalOptions = {
  compressionS: 0.025,
  leadS: 0.005,
  budgetS: 1.5,
  resetS: 0.6,
  audibleRelevance: 0.1,
  maskingFloorDb: -20,
  passes: 6,
};

/** Speed of sound for distances from times, m/s (distance only sets spreading and zone edges here). */
const SPEED_OF_SOUND = 343;
/** Friends' phones closer than this are one group; zone edges as P2P §58.2, metres. */
const GROUP_M = 8;
const ZONE_MAX_M = 40;
/** Any arrival heard at this relevance (−40 dB, the relay field's faint threshold) orders the flow. */
const FLOW_RELEVANCE = 0.01;
/** The floor of a band gain before it is muted, dB (PROTOCOL §9.2). */
const MIN_GAIN_DB = -24;
/** The precedence effect's window: copies this close fuse, whichever comes first, seconds. */
const FUSION_S = 0.03;
/** A cut leaves this much margin under the kernel, dB. */
const MARGIN_DB = 0.5;

/**
 * The masking kernel K(Δt) of P2P §59.6: the loudest a copy may be against the loudest arrival, dB, and
 * go unheard, at lateness `deltaS` (positive late, negative early). Starting values, to be set by ear.
 */
export function maskingDb(deltaS: number): number {
  const ms = deltaS * 1000;
  // Within the precedence effect's window a lead and a lag fuse, whichever is louder (within about 10 dB).
  if (ms < -FUSION_S * 1000) return -20;
  if (ms <= FUSION_S * 1000) return 0;
  if (ms <= 100) return -10 * Math.log10(ms / 30) / Math.log10(100 / 30);
  if (ms <= 300) return -10 - 10 * Math.log10(ms / 100) / Math.log10(3);
  return -20;
}

export type CausalState = 'host' | 'flow' | 'horizon' | 'root' | 'late' | 'muted';

export interface CausalPlan {
  delays: Map<string, number>;
  gains: Map<string, Array<number | null>>;
  states: Map<string, CausalState>;
  /** Band cuts the kernel made, beyond the base plan's. */
  cuts: number;
}

export interface CausalInput {
  scene: Scene;
  report: CalibrationReport;
  /** The plan it starts from: who plays (with a delay), at what band gains. */
  delays: ReadonlyMap<string, number>;
  gains: ReadonlyMap<string, ReadonlyArray<number | null>>;
  /** Each playing phone's window minimum (its delivery bound), seconds; absent: none. */
  windowMinS: ReadonlyMap<string, number>;
}

interface Edge {
  from: string;
  to: string;
  band: number;
  tauS: number;
  relevance: number;
}

export function causalPlan(input: CausalInput, options: Partial<CausalOptions> = {}): CausalPlan {
  const o = { ...DEFAULT_CAUSAL_OPTIONS, ...options };
  const { scene, report } = input;
  const host = scene.devices.find((device) => device.kind === 'pa')!.id;
  const gains = new Map([...input.gains].map(([id, bands]) => [id, [...bands]]));
  const playing = new Set([...input.delays.keys()].filter((id) => gains.has(id) || id === host));
  const gainOf = (id: string, band: number): number | null => (id === host ? 0 : gains.get(id)?.[band] ?? null);

  // Every observed arrival of a playing emitter at a microphone, per band.
  const edges: Edge[] = [];
  for (const [reporter, observations] of Object.entries(report.observations)) {
    for (const observation of observations) {
      if (!playing.has(observation.emitterId)) continue;
      edges.push({ from: observation.emitterId, to: reporter, band: observation.band, tauS: observation.propagationS, relevance: observation.relevance });
    }
  }
  // Each microphone's zone edge (P2P §58.2): half-way to the nearest playing speaker beyond 8 m, 4–40 m.
  // Which copies are audible is judged there, where its listeners stand, not 1 m from its own loudspeaker;
  // when they arrive is judged at the microphone, so its nearest listeners hear it in step (timed at the
  // edge, a speaker plays up to r/c early for them: on one ring around a speaker it can be in step, and
  // the nearest listeners are the ones it serves).
  const radius = new Map<string, number>();
  for (const edge of edges) {
    const d = edge.tauS * SPEED_OF_SOUND;
    if (edge.from !== edge.to && d > GROUP_M) radius.set(edge.to, Math.min(radius.get(edge.to) ?? ZONE_MAX_M, Math.max(GROUP_M / 2, d / 2)));
  }
  const amplitude = (edge: Edge) => {
    const gain = gainOf(edge.from, edge.band);
    if (gain === null) return 0;
    // Its amplitude falls from its distance d to the edge's, √(d² + r²).
    const d = Math.max(1, edge.tauS * SPEED_OF_SOUND);
    const r = radius.get(edge.to) ?? ZONE_MAX_M;
    return edge.relevance * 10 ** (gain / 20) * d / Math.hypot(d, r);
  };
  const loudestAt = new Map<string, number>();
  for (const edge of edges) {
    const key = `${edge.to}:${edge.band}`;
    loudestAt.set(key, Math.max(loudestAt.get(key) ?? 0, amplitude(edge)));
  }
  // Timing rows between two playing speakers: audible at the hearer's zone edge in some band (within
  // 20 dB of the loudest there), with the shortest referred time. The flow's order uses every arrival heard.
  const into = new Map<string, Map<string, number>>();
  const outOf = new Map<string, Map<string, number>>();
  const heardBy = new Map<string, Map<string, number>>();
  const add = (map: Map<string, Map<string, number>>, a: string, b: string, value: number) => {
    const inner = map.get(a) ?? new Map<string, number>();
    inner.set(b, Math.min(inner.get(b) ?? Infinity, value));
    map.set(a, inner);
  };
  // Where each speaker hears the host at all, the host's front there.
  const hostTau = new Map<string, number>();
  for (const edge of edges) {
    if (edge.from === edge.to || !playing.has(edge.to)) continue;
    if (edge.relevance >= FLOW_RELEVANCE) add(heardBy, edge.from, edge.to, edge.tauS);
    if (edge.from === host && edge.relevance >= FLOW_RELEVANCE) hostTau.set(edge.to, Math.min(hostTau.get(edge.to) ?? Infinity, edge.tauS));
    if (amplitude(edge) < o.audibleRelevance * loudestAt.get(`${edge.to}:${edge.band}`)!) continue;
    add(into, edge.to, edge.from, edge.tauS);
    add(outOf, edge.from, edge.to, edge.tauS);
  }

  // The flow order: the host's sound through every speaker that hears another (Dijkstra; the graph is small).
  const order = new Map<string, number>([[host, 0]]);
  const done = new Set<string>();
  while (true) {
    let next: string | undefined;
    for (const [id, t] of order) if (!done.has(id) && (next === undefined || t < order.get(next)!)) next = id;
    if (next === undefined) break;
    done.add(next);
    for (const [to, tau] of heardBy.get(next) ?? []) {
      const t = order.get(next)! + tau;
      if (t < (order.get(to) ?? Infinity)) order.set(to, t);
    }
  }

  // Timing, in flow order, then whatever no flow reaches.
  const delays = new Map<string, number>([[host, input.delays.get(host) ?? 0]]);
  const states = new Map<string, CausalState>([[host, 'host']]);
  const time = (id: string) => {
    const parents = [...(into.get(id) ?? [])].filter(([from]) => delays.has(from));
    const arrivals = parents.map(([from, tau]) => delays.get(from)! + tau);
    // The flow's first arrival bounds it from above (no pre-echo); its last audible one from below, so no
    // copy its listeners hear lands more than the compression late (compressing against the first only
    // lets a chain of speakers run ahead of the host's own front, which then lands late where it carries).
    const windowMin = input.windowMinS.get(id) ?? 0;
    const budget = Math.max(o.budgetS, windowMin);
    // The host's front, wherever it is heard at all and the budget still reaches it, counts as an arrival
    // too: no chain of speakers runs ahead of it by more than the compression (P2P §56.3's lead cap).
    // Beyond the budget a horizon has cut it off, and the flow grows again from the speakers that stepped down.
    const front = hostTau.has(id) ? delays.get(host)! + hostTau.get(id)! : undefined;
    const counted = front !== undefined && front - o.compressionS <= budget ? [front] : [];
    const arrival = arrivals.length ? Math.min(...arrivals) : undefined;
    const lastArrival = arrivals.length || counted.length ? Math.max(...arrivals, ...counted) : undefined;
    // Not so early that its copy reaches a timed speaker's listeners before that speaker plays.
    const notBefore = Math.max(0, ...[...(outOf.get(id) ?? [])].filter(([to]) => delays.has(to)).map(([to, tau]) => delays.get(to)! - tau - o.leadS));
    if (arrival === undefined) {
      // Nothing timed is audible here: past a horizon (the host's front beyond the budget), or a root.
      delays.set(id, Math.min(budget, Math.max(o.resetS, windowMin, notBefore, counted[0] !== undefined ? counted[0] - o.compressionS : 0)));
      states.set(id, front !== undefined && !counted.length ? 'horizon' : 'root');
      return;
    }
    if (windowMin > arrival + o.leadS) {
      states.set(id, 'late');
      return;
    }
    const latest = Math.min(arrival + o.leadS, budget);
    const earliest = Math.max(windowMin, notBefore, lastArrival! - o.compressionS);
    if (lastArrival! - o.compressionS <= budget) {
      // Compressed against the last audible arrival; where the arrivals spread wider than the compression
      // and the lead, as late as no pre-echo allows, and the cuts judge the copies still late.
      delays.set(id, Math.max(windowMin, notBefore, Math.min(earliest, latest)));
      states.set(id, 'flow');
    } else {
      // The flow arrives after the budget: a horizon. The clock steps down by whole steps (budget − reset),
      // so past it the field keeps the flow's shape (one cone shifted, not one instant), and never lower
      // than the timed neighbours that hear it allow.
      const step = o.budgetS - o.resetS;
      const wrapped = o.resetS + ((((lastArrival! - o.compressionS - o.resetS) % step) + step) % step);
      delays.set(id, Math.max(windowMin, Math.min(budget, Math.max(notBefore, wrapped))));
      states.set(id, 'horizon');
    }
  };
  const reached = [...order].filter(([id]) => id !== host && playing.has(id)).sort((a, b) => a[1] - b[1]).map(([id]) => id);
  for (const id of reached) time(id);
  const rest = [...playing].filter((id) => !states.has(id)).sort();
  while (rest.length) {
    // The next one a timed speaker is heard by, or else a root.
    const index = Math.max(0, rest.findIndex((id) => [...(into.get(id) ?? [])].some(([from]) => delays.has(from))));
    time(rest.splice(index, 1)[0]!);
  }
  for (const [id, state] of states) if (state === 'late') { gains.delete(id); delays.delete(id); }

  // Cuts by the kernel at every microphone, per band, only downwards.
  let cuts = 0;
  const byMicrophone = new Map<string, Edge[]>();
  for (const edge of edges) byMicrophone.set(edge.to, [...(byMicrophone.get(edge.to) ?? []), edge]);
  const cut = (id: string, band: number, db: number) => {
    const bands = gains.get(id);
    if (!bands || bands[band] === null || db <= 0) return false;
    const next = Number.isFinite(db) ? bands[band]! - db : -Infinity;
    bands[band] = next < MIN_GAIN_DB ? null : Math.round(next * 10) / 10;
    cuts++;
    return true;
  };
  for (let pass = 0; pass < o.passes; pass++) {
    let changed = false;
    for (const heard of byMicrophone.values()) {
      for (let band = 0; band < 6; band++) {
        const copies = heard.flatMap((edge) => {
          if (edge.band !== band || !delays.has(edge.from)) return [];
          const amp = amplitude(edge);
          return amp > 0 ? [{ id: edge.from, timeS: delays.get(edge.from)! + edge.tauS, amplitude: amp }] : [];
        });
        // At its own microphone (its nearest listeners): a speaker ahead of the host's sound, with the host
        // audible there against it at that lateness, cannot play that band (its copy and the host's are
        // comparable on a ring around it, wherever its zone edge is masked).
        const own = heard.find((edge) => edge.band === band && edge.from === edge.to && delays.has(edge.from) && edge.from !== host);
        const hostHere = heard.find((edge) => edge.band === band && edge.from === host);
        if (own && hostHere) {
          const gain = gainOf(own.from, band);
          const lateS = delays.get(host)! + hostHere.tauS - (delays.get(own.from)! + own.tauS);
          if (gain !== null && lateS > FUSION_S && 20 * Math.log10(hostHere.relevance / (own.relevance * 10 ** (gain / 20))) > Math.max(o.maskingFloorDb, maskingDb(lateS))) {
            changed = cut(own.from, band, Infinity) || changed;
          }
        }
        if (copies.length < 2) continue;
        const loudest = copies.reduce((a, b) => (b.amplitude > a.amplitude ? b : a));
        for (const copy of copies) {
          if (copy === loudest || copy.id === loudest.id) continue;
          const excess = 20 * Math.log10(copy.amplitude / loudest.amplitude) - Math.max(o.maskingFloorDb, maskingDb(copy.timeS - loudest.timeS));
          if (excess <= 0) continue;
          if (copy.id !== host) changed = cut(copy.id, band, excess + MARGIN_DB) || changed;
          else {
            // The host is never cut: the loudest speaker yields. Ahead of the host's sound it is muted in the
            // band (a partial cut masks it at its zone edge, but near itself it stays loud and early, and on
            // a ring between the two it is a pre-echo of the host); behind it, it comes down until the
            // kernel lets the host's earlier copy stand.
            const deltaS = loudest.timeS - copy.timeS;
            const over = deltaS < -FUSION_S ? Infinity : 20 * Math.log10(loudest.amplitude / copy.amplitude) - Math.max(o.maskingFloorDb, maskingDb(deltaS));
            changed = cut(loudest.id, band, over + MARGIN_DB) || changed;
          }
        }
      }
    }
    if (!changed) break;
  }
  for (const [id, bands] of gains) {
    if (id !== host && bands.every((gain) => gain === null)) {
      gains.delete(id);
      delays.delete(id);
      states.set(id, 'muted');
    }
  }
  return { delays, gains, states, cuts };
}
