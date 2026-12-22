import assert from 'node:assert/strict';
import test from 'node:test';
import {
  announcedPreSkip, CALIBRATION_FRAMES_10MS, calibrationTone, measureLag, OPUS_RATE, opusPreSkip, withPreSkip,
} from '../src/renderer/audio/codec-delay.ts';

const HEADER_44K1 = Uint8Array.from(Buffer.from('4f707573486561640101380144ac0000000000', 'hex'));

test('the test tone is the same signal at 44.1 and 48 kHz and stays under full scale', () => {
  const at48 = calibrationTone(48_000, 4_800);
  const at44 = calibrationTone(44_100, 4_410);
  // 10 ms apart on both grids: sample 480 at 48 kHz and sample 441 at 44.1 kHz.
  for (const [a, b] of [[0, 0], [480, 441], [4_320, 3_969]] as const) assert.ok(Math.abs(at48[a]! - at44[b]!) < 1e-6);
  assert.ok(Math.max(...at48.map(Math.abs)) < 0.75);
  assert.deepEqual(calibrationTone(48_000, 100), calibrationTone(48_000, 100));
});

test('measures integer and fractional decoder lags within a tenth of a sample', () => {
  const frames = CALIBRATION_FRAMES_10MS * OPUS_RATE / 100;
  for (const lag of [312, 346.8, 2.4, 1_200]) {
    const measured = measureLag(calibrationTone(OPUS_RATE, frames, lag));
    assert.ok(Math.abs(measured.lagSamples - lag) < 0.1, `${lag}: ${measured.lagSamples}`);
    assert.ok(measured.correlation > 0.98);
  }
  assert.throws(() => measureLag(new Float32Array(1_000)), RangeError);
});

test('announces the measured delay, never less than the header, and rejects implausible measurements', () => {
  assert.equal(announcedPreSkip(312, { lagSamples: 346.8, correlation: 0.99 }), 347);
  assert.equal(announcedPreSkip(312, { lagSamples: 311.97, correlation: 0.99 }), 312);
  assert.equal(announcedPreSkip(312, { lagSamples: 310.4, correlation: 0.99 }), 312);
  assert.throws(() => announcedPreSkip(312, { lagSamples: 309.9, correlation: 0.99 }), /disagrees/);
  assert.throws(() => announcedPreSkip(312, { lagSamples: 793, correlation: 0.99 }), /disagrees/);
  assert.throws(() => announcedPreSkip(312, { lagSamples: 347, correlation: 0.5 }), /poorly/);
  assert.throws(() => announcedPreSkip(312, { lagSamples: Number.NaN, correlation: Number.NaN }), /poorly/);
});

test('rewrites only the pre-skip of a mono or stereo OpusHead', () => {
  assert.equal(opusPreSkip(HEADER_44K1), 312);
  const patched = withPreSkip(HEADER_44K1, 347);
  assert.equal(Buffer.from(patched).toString('hex'), '4f7075734865616401015b0144ac0000000000');
  assert.equal(opusPreSkip(patched), 347);
  assert.equal(opusPreSkip(HEADER_44K1), 312, 'the original header is unchanged');
  assert.throws(() => withPreSkip(HEADER_44K1, 65_536), RangeError);
  assert.throws(() => opusPreSkip(HEADER_44K1.subarray(0, 18)), /mono or stereo OpusHead/);
  const stereo = HEADER_44K1.slice();
  stereo[9] = 2;
  assert.equal(opusPreSkip(stereo), 312);
  stereo[9] = 6;
  assert.throws(() => opusPreSkip(stereo), /mono or stereo OpusHead/);
});
