import { readFile } from 'node:fs/promises';
import { Dsp } from 'projx-dsp';
import { argument, localProgram } from './local-track.ts';
import { runPassiveCalibration } from './passive-calibration.ts';

const music = argument('--music', process.env.SIM_MUSIC);
if (!music) throw new Error('usage: npm run experiment:passive-calibration -w projx-simulator -- --music <file> [--offset <s>]');
const offset = Number(argument('--offset', '1200'));
const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const program = await localProgram(dsp, music, offset, 10);
const seeds = [20261202, 20261203, 20261204];
const trials = seeds.map((seed) => runPassiveCalibration(dsp, program.pcm, seed));
console.log(`${program.title}. Seeds ${seeds.join(', ')}. Four booth phones per seed.\n`);
console.log('| Scenario | Correlation | Accurate / found / total | Median / worst absolute error (ms) | Rate fits / worst error (ppm) | False controls | Clipped samples | Mean ms per capture pair |');
console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const [index, { name }] of trials[0]!.entries()) {
  const receivers = trials.flatMap((trial) => trial[index]!.receivers);
  for (const [mode, label] of [['uncorrected', '48 kHz, uncorrected'], ['corrected', '48 kHz, corrected'], ['lowRate', '6 kHz, corrected']] as const) {
    const results = receivers.flatMap((receiver) => receiver[mode] ?? []);
    const arrivals = results.flatMap(({ arrival }) => arrival ? [arrival] : []);
    const accurate = arrivals.filter(({ within1Ms }) => within1Ms).length;
    const errors = arrivals.flatMap(({ errorMs }) => errorMs === null ? [] : [errorMs]).sort((a, b) => a - b);
    const middle = Math.floor(errors.length / 2);
    const median = errors.length % 2 ? errors[middle] : errors.length
      ? (errors[middle - 1]! + errors[middle]!) / 2 : undefined;
    const worst = errors.at(-1);
    const controls = results.filter(({ falseDetection }) => falseDetection).length;
    const clipped = receivers.reduce((sum, receiver) => sum + receiver.clipped, 0);
    const rateErrors = receivers.flatMap(({ rateErrorPpm }) => rateErrorPpm === null ? [] : [Math.abs(rateErrorPpm)]);
    const rates = mode === 'uncorrected' ? '—' : `${rateErrors.length} / ${rateErrors.length ? Math.max(...rateErrors).toFixed(1) : '—'}`;
    const workMs = results.length ? results.reduce((sum, result) => sum + result.correlationMs, 0) / results.length : null;
    console.log(`| ${name} | ${label} | ${accurate} / ${arrivals.length} / ${receivers.length} | ${median?.toFixed(3) ?? '—'} / ${worst?.toFixed(3) ?? '—'} | ${rates} | ${controls} / ${results.length} | ${clipped} | ${workMs?.toFixed(1) ?? '—'} |`);
  }
}
