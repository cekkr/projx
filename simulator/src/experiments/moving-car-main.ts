import { readFile, writeFile } from 'node:fs/promises';
import { Dsp } from 'projx-dsp';
import { danceLoop, FS } from './codec-bench.ts';
import { argument, localProgram } from './local-track.ts';
import { waveFile } from './metrics.ts';
import { CAR_RENDER_BLOCK, runMovingCar } from './moving-car.ts';
import { CAR_ROAD_OFFSET_M, CAR_TRIAL_SECONDS } from '../world/moving-car.ts';

const dsp = await Dsp.instantiate(await readFile(new URL(import.meta.resolve('projx-dsp/projx-dsp.wasm'))));
const music = argument('--music', process.env.SIM_MUSIC);
const offset = Number(argument('--offset', '0'));
const out = argument('--out');
const seconds = CAR_TRIAL_SECONDS + 1;
const program = music ? await localProgram(dsp, music, offset, seconds)
  : { title: 'Seeded dance loop', pcm: danceLoop(seconds) };
const trial = runMovingCar(dsp, program.pcm);
const blockBudgetMs = 1000 * CAR_RENDER_BLOCK / FS;
const timings = trial.blockTimesMs.toSorted((a, b) => a - b);
const p99 = timings[Math.ceil(0.99 * timings.length) - 1]!;
const overBudget = timings.filter((ms) => ms > blockBudgetMs).length;

console.log(`${program.title}. ${CAR_TRIAL_SECONDS} s at 100 km/h, road ${CAR_ROAD_OFFSET_M} m from the PA.`);
console.log(`Peak cabin timing error ${trial.maxErrorMs.toFixed(3)} ms (fixed delay ${trial.maxFixedErrorMs.toFixed(1)} ms).`);
console.log(`Playback rate ${trial.minRate.toFixed(4)}–${trial.maxRate.toFixed(4)}×. Source advance ${trial.minCursorStep.toFixed(4)}–${trial.maxCursorStep.toFixed(4)} samples per output sample.`);
console.log(`${trial.unavailableFrames} unavailable samples. ${trial.fadedFrames} samples below full gain including the startup fade.`);
console.log(`Render block p99 ${p99.toFixed(3)} ms, worst ${timings.at(-1)!.toFixed(3)} ms. ${overBudget}/${timings.length} over the ${blockBudgetMs.toFixed(3)} ms block budget.`);
if (out) await writeFile(out, waveFile(trial.pcm), { flag: 'wx' });
if (trial.maxErrorMs > 1 || trial.unavailableFrames || trial.minCursorStep <= 0) process.exitCode = 1;
