import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeError, detailRows, formatDelay, formatDistance, formatNumber, formatPlatform, nanosToMillis, softerHint } from '../www/js/format.js';

test('formatNumber uses a fixed number of fraction digits', () => {
  assert.equal(formatNumber(343.2, 1, 'en-US'), '343.2');
  assert.equal(formatNumber(2, 2, 'en-US'), '2.00');
  assert.equal(formatNumber(1234.5, 1, 'de-DE'), '1.234,5');
});

test('formatDistance switches to kilometres at 1 km', () => {
  assert.equal(formatDistance(40.4, 'en-US'), '40 m');
  assert.equal(formatDistance(999.4, 'en-US'), '999 m');
  assert.equal(formatDistance(1250, 'en-US'), '1.3 km');
  assert.equal(formatDistance(1250, 'de-DE'), '1,3 km');
});

test('nanosToMillis converts nanoseconds', () => {
  assert.equal(nanosToMillis(29_137_529), 29.137529);
});

test('describeError explains the browser preview case', () => {
  assert.match(describeError({ code: 'bridge_unavailable' }), /Browser preview/);
  assert.equal(describeError(new Error('bad input')), 'bad input');
  assert.equal(describeError(undefined), 'Something went wrong.');
});

test('describeError explains an unknown party code instead of the helper message', () => {
  assert.equal(describeError({ code: 'session_not_found', message: 'no session ZZZZZZ' }), 'No party has that code. Check it with the DJ and try again.');
});

test('formatDelay switches to seconds at one second', () => {
  assert.equal(formatDelay(142.4, 'en-US'), '142\u00a0ms');
  assert.equal(formatDelay(1400, 'en-US'), '1.40\u00a0s');
});

test('detailRows formats every present fact and nothing else', () => {
  const rows = detailRows({
    playback: { afterStageMs: 1400, timing: 'relay', softerDb: 0 },
    delivery: { route: 'both', codec: 'Opus', kbps: 64, latencyMs: 118, bluetoothPercent: 35.4, lossPercent: 0.4, dropoutsPerMinute: 0 },
    room: { noiseDb: 57.6, speakersHeard: 4 },
  }, 'en-US');
  // Numbers keep their units on the same line (no-break spaces).
  assert.deepEqual(rows.map((row) => ({ ...row, value: row.value.replaceAll('\u00a0', ' ') })), [
    { label: 'Plays', value: '1.40 s after the stage · relaying' },
    { label: 'Music from', value: 'Internet and Bluetooth (35 % by Bluetooth)' },
    { label: 'Stream', value: 'Opus 64 kbit/s · arrives in 118 ms' },
    { label: 'Dropouts', value: 'None · 0.4 % of frames lost' },
    { label: 'Room', value: '58 dB noise · hears 4 speakers' },
  ]);
  assert.equal(rows[0].value.includes('1.40\u00a0s'), true);
  // On the band-limited program (PROTOCOL §10.7) the row says so.
  assert.equal(detailRows({ playback: { afterStageMs: 40, timing: 'stage', softerDb: 0, bandLimited: true } }, 'en-US')[0].value.replaceAll('\u00a0', ' '), '40 ms after the stage · in step with the stage · lighter stream');
  // Nothing lost: no loss figure.
  assert.deepEqual(detailRows({ delivery: { route: null, codec: null, kbps: null, latencyMs: null, bluetoothPercent: null, lossPercent: 0, dropoutsPerMinute: 0 } }), [{ label: 'Dropouts', value: 'None' }]);
  assert.deepEqual(detailRows({ playback: null, delivery: null, room: { noiseDb: null, speakersHeard: 1 } }), [{ label: 'Room', value: 'Hears 1 speaker' }]);
  assert.deepEqual(detailRows({ delivery: { route: 'offline', codec: null, kbps: null, latencyMs: null, bluetoothPercent: null, lossPercent: null, dropoutsPerMinute: null } }),
    [{ label: 'Music from', value: 'Not reaching this phone' }]);
  assert.deepEqual(detailRows(undefined), []);
});

test('softerHint appears from 3 dB down', () => {
  assert.equal(softerHint({ playback: { softerDb: 2.9 } }), null);
  assert.equal(softerHint({ playback: { softerDb: 6.2 } }, 'en-US'), 'Playing 6\u00a0dB softer: speakers near you carry the sound');
  assert.equal(softerHint(undefined), null);
});

test('describeError explains an unanswered bridge call in plain words', () => {
  assert.equal(describeError({ code: 'timeout', message: 'No reply to party.nearby within 10000 ms' }), "projX isn't answering. Check your connection and try again.");
  assert.equal(describeError({ code: 'simulator_unreachable', message: 'connect ECONNREFUSED' }), "projX isn't answering. Check your connection and try again.");
});

test('formatPlatform writes platform names as people do', () => {
  assert.equal(formatPlatform('ios'), 'iOS');
  assert.equal(formatPlatform('android'), 'Android');
  assert.equal(formatPlatform('browser'), 'Browser preview');
  assert.equal(formatPlatform('visionos'), 'visionos');
});
