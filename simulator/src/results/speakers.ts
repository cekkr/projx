// RESULTS.md's speaker sections: the garden party's rendered round (every catalogue speaker through
// calibration, the output check, and the helper's planner), and the sweep of one speaker at a time
// against the PA by kind, power, aperture, aim, and distance. A group sweep adds a wall reflection.

import type { Dsp } from 'projx-dsp';
import { coarseLocation, firstArrival, runCalibration } from '../calibration/run.ts';
import { runSoundings } from '../calibration/sounding.ts';
import { DEFAULT_PLANNER_OPTIONS } from 'projx-node-helper/spatial';
import { audibleTogether } from '../party/alignment.ts';
import { planInProcess } from '../transport/compare.ts';
import { AIMS, coverageAgainstPa, echoSafeGain, judgedAtHz, sweepScene, sweptSpeaker, wavefrontEchoes, type Aim, type Coverage } from '../world/coverage.ts';
import { gardenScene } from '../world/garden.ts';
import { arrivalsAt, PROGRAM_FREQUENCY_HZ, type Playback } from '../world/field.ts';
import { devicePosition, isPrimary, micPosition, propagate, sourceOf, type Path } from '../world/propagation.ts';
import { plannedPlayback } from './report.ts';
import { DEFAULT_CLOCK_SYNC_SCALE, scaleClockSync, type Device, type Scene } from '../world/scene.ts';
import { azimuthOf, coverageDirectivity, SPEAKER_MODELS, type SpeakerModelId } from '../world/speakers.ts';

/** The sweep's speaker stands this far out on the PA's axis, metres; listeners within 60 m of it. */
export const SWEEP_DISTANCE_M = 80;
const MODELS: ReadonlyArray<SpeakerModelId | 'phone'> = ['phone', ...(Object.keys(SPEAKER_MODELS) as SpeakerModelId[])];

export function speakerSections(dsp: Dsp, table: Table): string[] {
  return [...gardenSection(dsp, table), ...sweepSection(table), ...reflectionSection(table)];
}

type Table = (head: readonly string[], rows: ReadonlyArray<readonly string[]>) => string;

// ---- the garden --------------------------------------------------------------------------------

function gardenSection(dsp: Dsp, table: Table): string[] {
  const scene = scaleClockSync(gardenScene(), DEFAULT_CLOCK_SYNC_SCALE);
  const { gps, altitude } = coarseLocation(scene, scene.devices);
  const coarse = new Map(scene.devices.map((device, index) => [device.id, { ...gps[index]!, z: altitude[index]! }]));
  const soundings = runSoundings(scene, dsp, { coarse });
  const report = runCalibration(scene, dsp, { soundings });
  const phones = scene.devices.filter((device) => device.kind === 'phone').map((device) => device.id);
  const planned = planInProcess(scene, report, phones, 'ideal', 'tcp');
  const withoutSub = planInProcess(scene, report, phones.filter((id) => id !== 'g7'), 'ideal', 'tcp');
  const delaysOnly = planInProcess(scene, report, phones, 'ideal', 'tcp', { equalize: false, thinByLevel: false });
  const pa = scene.devices.find((device) => device.kind === 'pa')!;
  const heardBy = (id: string) => Object.entries(report.observations)
    .filter(([receiver, list]) => receiver !== id && list.some((observation) => observation.emitterId === id)).length;
  const paHeardAt = (id: string) => (report.observations[id] ?? []).some((observation) => observation.emitterId === pa.id);
  const state = (plan: typeof planned, id: string) => plan.status.speakers.find((speaker) => speaker.peerId === id)?.state ?? '—';
  const delay = (plan: typeof planned, id: string) => (plan.delays.has(id) ? ms(plan.delays.get(id)!) : '—');
  const rows = scene.devices.filter((device) => device.kind === 'phone').map((device) => {
    const check = soundings.devices.find((entry) => entry.deviceId === device.id);
    const round = report.devices.find((entry) => entry.id === device.id);
    const model = device.external?.model;
    return [
      device.name,
      model ? `${SPEAKER_MODELS[model as SpeakerModelId].name} (${device.external!.kind})` : 'its own loudspeaker',
      `${Math.round(sourceOf(device).programLevelDb)} dB`,
      aperture(device),
      aimAgainstFlow(scene, device),
      round?.latency.errorMs === null || round?.latency.errorMs === undefined ? '—' : `${fixed(round.latency.errorMs, 1)} ms`,
      check ? `${bands(check.supportedBands.estimated)} / ${bands(check.supportedBands.true)}` : '—',
      check?.axis ? `${Math.round(check.axis.errorDeg)}° (${Math.round(check.axis.ambiguityDeg)}°)` : '—',
      String(heardBy(device.id)),
      paHeardAt(device.id) ? 'yes' : 'no',
      `${state(planned, device.id)} ${delay(planned, device.id)}`.trim(),
      planned.gains.has(device.id) ? gains(planned.gains.get(device.id)!) : '—',
      `${state(withoutSub, device.id)} ${delay(withoutSub, device.id)}`.trim(),
      ms(paArrivalAtLoudspeaker(scene, pa, device)),
    ];
  });
  return [
    '## Garden',
    '',
    `\`--scene garden\`: a PA and ${phones.length} phones on a flat lawn, each guest playing through a different loudspeaker from the catalogue (\`world/speakers.ts\`): kinds, powers (music at 1 m on axis at full volume), apertures (−6 dB coverage, horizontal × vertical), and aims against the flow of the PA's sound past them (0° is away from the PA, 180° back at it). Coded announces with output checks, delivery \`ideal\`, the PA's look-ahead 0 (the DJ app as it is). The same round is planned again without the subwoofer, as if the stack's two speakers were one.`,
    '',
    '"Latency error" is the estimate minus the true latency. For external routes it includes the bias from the speaker-to-phone path, which cancels in playback. "Bands" gives the §9 bands measured and reproduced (40 Hz → 16 kHz). "Axis error" gives the error against the true axis and, in parentheses, the farthest alternative within 0.5 dB RMS of the fitted axis. The external route fit searches several effective aperture radii and requires an improvement over an omnidirectional fit. "Heard at" counts other microphones with an observation of the speaker. "PA heard" indicates whether its own microphone timed the PA. "PA arrival" is when the PA’s sound reaches its loudspeaker.',
    '',
    table(['Phone', 'Plays through', 'Power', 'Aperture', 'Aim', 'Latency error', 'Bands', 'Axis error', 'Heard at', 'PA heard', 'Planned', 'Band gains', 'Planned without the sub', 'PA arrival'], rows),
    '',
    '"Band gains": the plan\'s gain per §9 band, dB (0 neutral, − not reproduced or muted): the planner cuts a band where that speaker cannot be timed right and would otherwise be heard (P2P §56.4).',
    '',
    '### Where §9 aligned in the garden',
    '',
    'At every reporting microphone, the true spread of the first arrivals of the playing speakers audible together there under their planned band gains, with equalization, with delays only (`equalize: false, thinByLevel: false`, the first §9 slice with the echo guard), and unaligned. An empty cell: fewer than two speakers audible together there.',
    '',
    table(['Microphone', 'With equalization', 'Delays only', 'Unaligned'], gardenPoints(scene, report, planned, delaysOnly)),
    '',
  ];
}

/** Per reporting microphone: the audible speakers and their spread under two plans, and unaligned. */
function gardenPoints(scene: Scene, report: Parameters<typeof plannedPlayback>[1], equalized: ReturnType<typeof planInProcess>, delaysOnly: ReturnType<typeof planInProcess>): string[][] {
  const withEq = plannedPlayback(scene, report, equalized.delays, equalized.gains);
  const without = plannedPlayback(scene, report, delaysOnly.delays, delaysOnly.gains);
  // Unaligned: the same speakers as with equalization, every one at 0 and neutral gains.
  const unaligned = new Map([...withEq].map(([id, play]): [string, Playback] => [id, { delayS: 0, gainDb: 0, timingErrorS: play.timingErrorS }]));
  const cell = (deviceId: string, playback: ReadonlyMap<string, Playback>) => {
    const speakers = audibleTogether(report.observations[deviceId]!, (id) => (playback.has(id) ? playback.get(id)!.bandGainsDb : null), DEFAULT_PLANNER_OPTIONS.minRelevance);
    if (speakers.length < 2) return '';
    const subset = new Map(speakers.map((id) => [id, playback.get(id)!]));
    const device = scene.devices.find((entry) => entry.id === deviceId)!;
    const first = new Map<string, number>();
    for (const arrival of arrivalsAt(scene, subset, micPosition(scene, device), undefined, {})) {
      if (isPrimary(arrival.kind as Path['kind'])) first.set(arrival.deviceId, Math.min(first.get(arrival.deviceId) ?? Infinity, arrival.timeS));
    }
    const times = [...first.values()];
    const spread = times.length < 2 ? 0 : (Math.max(...times) - Math.min(...times)) * 1000;
    return `${fixed(spread, 2)} ms (${speakers.map((id) => nameOrId(scene, id)).join(', ')})`;
  };
  return Object.keys(report.observations)
    .map((id) => [nameOrId(scene, id), cell(id, withEq), cell(id, without), cell(id, unaligned)])
    .filter((row) => row.slice(1).some((value) => value !== ''));
}

function nameOrId(scene: Scene, id: string): string {
  return scene.devices.find((device) => device.id === id)?.name ?? id;
}

/** A plan's band gains, "0 / −4.9 / …" with "−" for a muted or unreproduced band. */
function gains(values: ReadonlyArray<number | null>): string {
  return values.map((value) => (value === null ? '−' : value === 0 ? '0' : fixed(value, 1))).join(' / ');
}

/** "90° × 50°", from the catalogue's nominal coverage; a phone's own loudspeaker is a cardioid. */
function aperture(device: Device): string {
  const coverage = device.external?.directivity?.coverage;
  return coverage ? `${coverage.horizontalDeg}° × ${coverage.verticalDeg}°` : '180° × 180°';
}

/** Where a device's loudspeaker points against the PA's flow past it: 0° away from the PA, 180° at it. */
function aimAgainstFlow(scene: Scene, device: Device): string {
  const source = sourceOf(device);
  if (Math.abs(source.tiltDeg) >= 80) return source.tiltDeg > 0 ? 'up' : 'down';
  const pa = scene.devices.find((entry) => entry.kind === 'pa')!;
  const flow = azimuthOf(source.x - pa.x, source.y - pa.y);
  const off = Math.abs(((source.facingDeg - flow + 540) % 360) - 180);
  return `${Math.round(off)}°`;
}

function paArrivalAtLoudspeaker(scene: Scene, pa: Device, device: Device): number {
  return firstArrival(propagate(scene, sourceOf(pa), devicePosition(scene, sourceOf(device)), PROGRAM_FREQUENCY_HZ, {}))?.delayS ?? NaN;
}

// ---- the sweep ---------------------------------------------------------------------------------

function sweepSection(table: Table): string[] {
  const { scene, pa } = sweepScene();
  const cover = (model: SpeakerModelId | 'phone', aim: Aim, volumeDb = 0, distanceM = SWEEP_DISTANCE_M) =>
    coverageAgainstPa(scene, pa, sweptSpeaker(model, distanceM, aim, volumeDb), { frequencyHz: judgedAtHz(model) });
  const shares = (coverage: Coverage) => [percent(coverage.reinforced), percent(coverage.smeared), percent(coverage.echo), percent(coverage.strongEcho), percent(coverage.dominant), `+${fixed(coverage.maxGainDb, 1)} dB`];
  const head = ['Reinforced', 'Smeared', 'Echo', 'Strong echo', 'Louder than the PA', 'Most added'];
  const aims = Object.keys(AIMS) as Aim[];
  const byModel = MODELS.flatMap((model) => aims.map((aim) => [modelName(model), `${modelPower(model)} dB`, AIMS[aim].label, ...shares(cover(model, aim))]));
  const volumes = [0, -6, -12, -18, -24];
  const byVolume = (['bt-party', 'pa-top'] as const).flatMap((model) => (['away', 'back'] as const).flatMap((aim) =>
    volumes.map((volumeDb) => [modelName(model), AIMS[aim].label, `${volumeDb} dB`, ...shares(cover(model, aim, volumeDb))])));
  const apertures = [60, 90, 120, 180, 360];
  const byAperture = apertures.flatMap((horizontalDeg) => (['away', 'back'] as const).map((aim) => {
    const speaker = sweptSpeaker('bt-party', SWEEP_DISTANCE_M, aim, -12, coverageDirectivity(horizontalDeg, 60, 0.15, -18));
    return [`${horizontalDeg}° × 60°`, AIMS[aim].label, ...shares(coverageAgainstPa(scene, pa, speaker))];
  }));
  const distances = [40, 80, 160, 240];
  const byDistance = distances.flatMap((distanceM) => [0, -12].map((volumeDb) =>
    [`${distanceM} m`, `${volumeDb} dB`, ...shares(cover('bt-party', 'away', volumeDb, distanceM))]));
  const safeDistances = [40, 80, 160];
  const safe = (MODELS.filter((model) => model !== 'phone') as SpeakerModelId[]).flatMap((model) => (['away', 'back', 'up'] as const).map((aim) => [
    modelName(model), AIMS[aim].label,
    ...safeDistances.map((distanceM) => {
      const found = echoSafeGain(scene, pa, (volumeDb) => sweptSpeaker(model, distanceM, aim, volumeDb), { frequencyHz: judgedAtHz(model) });
      if (!found) return 'none ≥ −45 dB';
      return `${found.gainDb} dB (${found.marginDb >= 0 ? '+' : ''}${fixed(found.marginDb, 0)}; reinforces ${percent(found.coverage.reinforced)})${found.gainDb < -24 ? ' ✗' : ''}`;
    }),
  ]));
  return [
    '## Speakers against the PA',
    '',
    `One speaker at a time on a flat lawn, ${SWEEP_DISTANCE_M} m out on the axis of the garden's PA (118 dB), playing on the PA's wavefront at its own position (what §9 and §10 plan for it). Listeners on a 3 m grid within 60 m of it, direct sound only, at 1 kHz (a subwoofer at 63 Hz). "Reinforced": it adds at least 1 dB within 5 ms of the PA. "Smeared": it adds at least 1 dB 5–50 ms off. "Echo" / "strong echo": a copy more than 50 ms off the louder one, within 20 dB (as the dashboard's echo map) / within 10 dB of it. "Most added": the largest level it adds anywhere. See [\`world/coverage.ts\`](src/world/coverage.ts).`,
    '',
    '### Kind and aim, at full volume',
    '',
    table(['Speaker', 'Power', 'Aim', ...head], byModel),
    '',
    '### Power: the owner\'s volume',
    '',
    table(['Speaker', 'Aim', 'Volume', ...head], byVolume),
    '',
    '### Aperture: a party speaker\'s horizontal coverage, 12 dB down',
    '',
    table(['Coverage', 'Aim', ...head], byAperture),
    '',
    '### Distance from the PA: a party speaker aimed with the flow',
    '',
    table(['Distance', 'Volume', ...head], byDistance),
    '',
    '### The echo-safe gain',
    '',
    `The loudest gain at which strong echoes stay on at most 1 % of the listeners, at each distance from the PA; in brackets, the speaker's on-axis level at 1 m over the PA's level at the speaker, dB, and the share it still reinforces. ✗: below §9's −24 dB band-gain floor, so no plan can make it safe.`,
    '',
    table(['Speaker', 'Aim', ...safeDistances.map((distanceM) => `${distanceM} m`)], safe),
    '',
  ];
}

function reflectionSection(table: Table): string[] {
  const { scene, pa } = sweepScene();
  const center = { x: 0, y: SWEEP_DISTANCE_M };
  scene.reflectors = [{ id: 'wall', name: 'Wall', x1: 65, x2: 65, y1: -10, y2: 180, bottom: 0, top: 8, reflectionDb: -3 }];
  const first = sweptSpeaker('bt-party', center.y, 'away', -6);
  const second = { ...sweptSpeaker('bt-party', center.y + 12, 'back', -6), id: 'second', x: -18 };
  const third = { ...sweptSpeaker('pa-top', center.y + 25, 'across', -12), id: 'third', x: 15 };
  const configs = [
    { name: 'PA alone', speakers: [] },
    { name: 'One boombox', speakers: [first] },
    { name: 'Two boomboxes and a PA top', speakers: [first, second, third] },
  ];
  const rows = configs.flatMap(({ name, speakers }) => [false, true].map((reflections) => {
    const result = wavefrontEchoes(scene, pa, speakers, center, { reflections });
    return [name, reflections ? 'On' : 'Off', String(result.listeners), percent(result.echo), percent(result.strongEcho), percent(result.strongPreEcho)];
  }));
  return [
    '### Several speakers and a wall reflection',
    '',
    'A 190 m wall sits 65 m to the side of the PA axis and reflects at −3 dB. The same 3 m listener grid within 60 m of the first boombox is sampled at 1 kHz for every row. Each guest speaker starts on the PA’s wavefront at its own position. The boomboxes play 6 dB below full volume and the PA top 12 dB below full volume. The field metrics count late copies more than 50 ms after the first significant arrival, within 20 dB of the loudest copy (10 dB for strong echoes). Strong pre-echoes are within 10 dB of the loudest copy and precede it by more than 20 ms.',
    '',
    table(['Playing with the PA', 'Wall reflection', 'Listeners', 'Echo', 'Strong echo', 'Strong pre-echo'], rows),
    '',
  ];
}

function modelName(model: SpeakerModelId | 'phone'): string {
  return model === 'phone' ? 'Phone (its own loudspeaker)' : SPEAKER_MODELS[model].name;
}

function modelPower(model: SpeakerModelId | 'phone'): number {
  return model === 'phone' ? sweptSpeaker('phone', 0, 'away').programLevelDb : SPEAKER_MODELS[model].programLevelDb;
}

const bands = (list: readonly boolean[]) => list.map((on) => (on ? '▮' : '▯')).join('');
const fixed = (value: number, digits: number) => value.toFixed(digits);
const percent = (value: number) => `${(value * 100).toFixed(1)} %`;
const ms = (seconds: number) => `${(seconds * 1000).toFixed(1)} ms`;
