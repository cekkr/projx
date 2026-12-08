import { DEFAULT_PLANNER_OPTIONS, MINIMUM_BAND_GAIN_DB } from 'projx-node-helper/spatial';
import type { CalibrationReport } from '../calibration/run.ts';
import { speedOfSound } from '../world/atmosphere.ts';

const { levelGroupM, levelZoneMaxM, minRelevance } = DEFAULT_PLANNER_OPTIONS;
const MASKED_DB = 20 * Math.log10(minRelevance);
const MASK_ROUNDING_MARGIN_DB = 0.01;
const DOMINANCE_DB = 10.1;
const NEAR_RADIUS_M = 3;
const LATE_ECHO_S = 0.05;
const EARLY_ECHO_S = 0.02;
const SIGMA_MARGIN = 3;

interface RelayDominanceInput {
  hostId: string;
  report: Pick<CalibrationReport, 'observations' | 'bandLevelDb' | 'assumedTemperatureC'>;
  delays: ReadonlyMap<string, number>;
  gains: ReadonlyMap<string, ReadonlyArray<number | null>>;
}

interface Source {
  id: string;
  key: string;
  gainDb: number;
  levelDb: number;
  distanceM: number;
  arrivalS: number;
  sigmaS: number;
}

export interface RelayDominanceResult {
  gains: Map<string, Array<number | null>>;
  leaderBands: number;
  conflicts: number;
  resolvedConflicts: number;
  cutBands: number;
}

const bandKey = (id: string, band: number) => `${id}:${band}`;

/** Fixed leaders at reporting speakers' zone edges, using only existing per-band reports and plans. */
export function relayDominance(input: RelayDominanceInput, nearCoverageDb = 60): RelayDominanceResult {
  const { hostId, report, gains, delays } = input;
  const playing = new Set([...gains].filter(([id, bands]) => delays.has(id) && bands.some((gain) => gain !== null)).map(([id]) => id));
  const c = speedOfSound(report.assumedTemperatureC);
  const nearest = new Map<string, number>();
  const floor = new Map<string, number>();
  const leaders = new Set<string>();
  const measuredOwnBands = new Set<string>();
  const conflicts: Array<{ source: Source; targetGainDb: number }> = [];

  for (const [reporter, observations] of Object.entries(report.observations)) {
    if (reporter === hostId || !playing.has(reporter)) continue;
    for (const { emitterId, propagationS } of observations) {
      if (emitterId === hostId || emitterId === reporter || !playing.has(emitterId)) continue;
      const distance = propagationS * c;
      if (distance <= levelGroupM) continue;
      nearest.set(reporter, Math.min(distance, nearest.get(reporter) ?? Infinity));
      nearest.set(emitterId, Math.min(distance, nearest.get(emitterId) ?? Infinity));
    }
  }

  const protect = (source: Source, gainDb: number) => {
    floor.set(source.key, Math.min(source.gainDb, Math.max(gainDb, floor.get(source.key) ?? MINIMUM_BAND_GAIN_DB)));
  };
  for (const [reporter, observations] of Object.entries(report.observations)) {
    const levels = report.bandLevelDb?.[reporter];
    const bands = new Map<number, Source[]>();
    for (const { emitterId, band, propagationS, relevance, sigmaS } of observations) {
      const reference = levels?.[band];
      const base = gains.get(emitterId);
      const gainDb = base ? base[band] : emitterId === hostId ? 0 : undefined;
      const delay = delays.get(emitterId) ?? (emitterId === hostId ? 0 : undefined);
      if (gainDb == null || delay === undefined || relevance <= 0) continue;
      if (reference != null && emitterId === reporter) measuredOwnBands.add(bandKey(emitterId, band));
      const sources = bands.get(band) ?? [];
      sources.push({
        id: emitterId, key: bandKey(emitterId, band), gainDb, levelDb: (reference ?? 0) + 20 * Math.log10(relevance) + gainDb,
        distanceM: Math.max(1, propagationS * c), arrivalS: delay + propagationS, sigmaS,
      });
      bands.set(band, sources);
    }

    const hasSpeaker = reporter !== hostId && playing.has(reporter);
    const radiusM = Math.min(levelZoneMaxM, Math.max(levelGroupM / 2, (nearest.get(reporter) ?? Infinity) / 2));
    for (const [band, sources] of bands) {
      const peak = strongest(sources, 0);
      // One witness must remain loud enough to keep all originally masked observations below the gate.
      for (const source of sources) {
        if (source.levelDb < peak.levelDb + MASKED_DB) {
          protect(peak, peak.gainDb + source.levelDb - peak.levelDb - MASKED_DB + MASK_ROUNDING_MARGIN_DB);
        }
      }

      const nearRadius = hasSpeaker ? NEAR_RADIUS_M : 0;
      const nearPeak = strongest(sources, nearRadius);
      if (levels?.[band] == null) {
        protect(nearPeak, nearPeak.gainDb);
        continue;
      }
      protect(nearPeak, nearPeak.gainDb + nearCoverageDb - projectedDb(nearPeak, nearRadius));
      if (!hasSpeaker) continue;

      const leader = strongest(sources, radiusM);
      const targetDb = projectedDb(leader, radiusM) - DOMINANCE_DB;
      for (const source of sources) {
        const lateS = source.arrivalS - leader.arrivalS;
        const uncertainty = SIGMA_MARGIN * (source.sigmaS + leader.sigmaS);
        if (!(lateS - uncertainty > LATE_ECHO_S || lateS + uncertainty < -EARLY_ECHO_S)) continue;
        const targetGainDb = source.gainDb + targetDb - projectedDb(source, radiusM);
        if (targetGainDb >= source.gainDb) continue;
        leaders.add(leader.key);
        conflicts.push({ source, targetGainDb });
      }
    }
  }

  // Leaders are fixed before any cuts, so a cut cannot weaken the reference for another area's cut.
  const caps = new Map<string, number>();
  for (const { source, targetGainDb } of conflicts) {
    if (source.id === hostId || leaders.has(source.key) || !measuredOwnBands.has(source.key)) continue;
    const cut = Math.max(floor.get(source.key) ?? MINIMUM_BAND_GAIN_DB, targetGainDb);
    if (cut < source.gainDb) caps.set(source.key, Math.min(cut, caps.get(source.key) ?? source.gainDb));
  }
  return {
    gains: new Map([...gains].map(([id, bands]) => [id, bands.map((gain, band) => caps.get(bandKey(id, band)) ?? gain)])),
    leaderBands: leaders.size,
    conflicts: conflicts.length,
    resolvedConflicts: conflicts.filter(({ source, targetGainDb }) => (caps.get(source.key) ?? source.gainDb) <= targetGainDb).length,
    cutBands: caps.size,
  };
}

function projectedDb(source: Source, radiusM: number): number {
  const d = source.distanceM;
  return source.levelDb + 20 * Math.log10(d / Math.hypot(d, radiusM));
}

function strongest(sources: readonly Source[], radiusM: number): Source {
  return sources.reduce((first, second) => {
    const difference = projectedDb(second, radiusM) - projectedDb(first, radiusM);
    return difference > 0 || (difference === 0 && second.id < first.id) ? second : first;
  });
}
