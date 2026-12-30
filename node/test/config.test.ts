import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, DEFAULT_CONFIG, loadConfig } from '../src/config.ts';

test('defaults bind to loopback', () => {
  assert.deepEqual(loadConfig({}), DEFAULT_CONFIG);
  assert.equal(DEFAULT_CONFIG.host, '127.0.0.1');
});

test('reads overrides', () => {
  const config = loadConfig({
    PROJX_HOST: '0.0.0.0',
    PROJX_PORT: '9000',
    PROJX_MAX_SESSIONS: '10',
    PROJX_MAX_PEERS_PER_SESSION: '8',
  });
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.port, 9000);
  assert.equal(config.maxSessions, 10);
  assert.equal(config.maxPeersPerSession, 8);
});

test('the planner is on by default and can be turned off', () => {
  assert.equal(loadConfig({}).planner, true);
  assert.equal(loadConfig({ PROJX_PLANNER: 'OFF' }).planner, false);
  assert.equal(loadConfig({ PROJX_PLANNER: 'on' }).planner, true);
  assert.throws(() => loadConfig({ PROJX_PLANNER: 'yes' }), ConfigError);
});

test('program datagrams are on by default and can be turned off', () => {
  assert.equal(loadConfig({}).datagrams, true);
  assert.equal(loadConfig({ PROJX_DATAGRAMS: 'off' }).datagrams, false);
  assert.throws(() => loadConfig({ PROJX_DATAGRAMS: 'maybe' }), ConfigError);
});

test('rejects invalid numbers', () => {
  for (const env of [{ PROJX_PORT: 'http' }, { PROJX_PORT: '70000' }, { PROJX_PORT: '-1' }, { PROJX_MAX_PEERS_PER_SESSION: '1' }]) {
    assert.throws(() => loadConfig(env), ConfigError, JSON.stringify(env));
  }
});
