// Self-test run by `npm run smoke` (electron . --smoke-test): exercises the real renderer, the
// AudioWorklet + WebAssembly analyzer and the embedded LAN helper, then reports to the main process.

import type { DjApi, SmokeReport } from '../shared/ipc.ts';
import { FFT_SIZE, type AnalysisFrame, type AudioEngine } from './audio/engine.ts';

const TEST_BIN = 43;
const TONE_AMPLITUDE = 0.5;
const EXPECTED_DB = 20 * Math.log10(TONE_AMPLITUDE); // −6.02 dBFS
const EXPECTED_RMS_DB = 20 * Math.log10(TONE_AMPLITUDE / Math.SQRT2); // −9.03 dBFS
const TOLERANCE_DB = 0.5;

function nthFrame(engine: AudioEngine, sourceId: string, n: number): Promise<AnalysisFrame> {
  return new Promise((resolve, reject) => {
    let seen = 0;
    const timer = setTimeout(() => reject(new Error('no analysis frames within 5 s')), 5_000);
    const unsubscribe = engine.onAnalysis((frame) => {
      if (frame.sourceId === sourceId && ++seen === n) {
        clearTimeout(timer);
        unsubscribe();
        resolve(frame);
      }
    });
  });
}

export async function runSmokeTest(api: DjApi, engine: AudioEngine): Promise<SmokeReport> {
  const details: string[] = [];
  let ok = true;
  const check = (passed: boolean, message: string) => {
    ok &&= passed;
    details.push(`${passed ? 'ok  ' : 'FAIL'} ${message}`);
  };

  try {
    const context = await engine.ensureStarted();
    const frequency = (TEST_BIN * context.sampleRate) / FFT_SIZE;
    const tone = await engine.addTestTone(frequency, TONE_AMPLITUDE);
    // Skip the first frames: the ring buffer must be full of tone for a clean spectrum.
    const frame = await nthFrame(engine, tone.id, 6);
    const peakBin = frame.spectrumDb.indexOf(Math.max(...frame.spectrumDb));
    check(peakBin === TEST_BIN, `spectrum peak at bin ${peakBin} (expected ${TEST_BIN}, ${frequency.toFixed(2)} Hz @ ${context.sampleRate} Hz)`);
    check(Math.abs((frame.spectrumDb[TEST_BIN] ?? -120) - EXPECTED_DB) < TOLERANCE_DB, `spectrum level ${frame.spectrumDb[TEST_BIN]?.toFixed(2)} dBFS (expected ${EXPECTED_DB.toFixed(2)})`);
    check(Math.abs((frame.peakDb[0] ?? -120) - EXPECTED_DB) < TOLERANCE_DB, `peak meter ${frame.peakDb[0]?.toFixed(2)} dBFS`);
    check(Math.abs((frame.rmsDb[0] ?? -120) - EXPECTED_RMS_DB) < TOLERANCE_DB, `RMS meter ${frame.rmsDb[0]?.toFixed(2)} dBFS (expected ${EXPECTED_RMS_DB.toFixed(2)})`);
    engine.removeSource(tone.id);
  } catch (error) {
    check(false, `audio analysis: ${String(error)}`);
  }

  try {
    const status = await api.party.start({ kind: 'lan', port: 0 });
    check(status.state === 'live' && /^[A-HJ-NP-Z2-9]{6}$/.test(status.sessionCode ?? ''), `LAN party ${status.state}, session ${status.sessionCode}, ${status.error ?? 'no error'}`);
    check(status.alignment?.planner === 'helper', `alignment planned by ${status.alignment?.planner ?? 'nobody'} (expected the embedded helper)`);
    const stopped = await api.party.stop();
    check(stopped.state === 'idle', `party stopped (${stopped.state})`);
  } catch (error) {
    check(false, `party: ${String(error)}`);
  }

  check(crossOriginIsolated, `crossOriginIsolated = ${crossOriginIsolated}`);
  return { ok, details };
}
