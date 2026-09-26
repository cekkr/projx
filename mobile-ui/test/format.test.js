import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeError, formatDistance, formatNumber, nanosToMillis } from '../www/js/format.js';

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
