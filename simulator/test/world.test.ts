import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { airAbsorptionDbPerMeter, speedOfSound } from '../src/world/atmosphere.ts';
import { directivityDb, propagate } from '../src/world/propagation.ts';
import { hillScene, type Scene } from '../src/world/scene.ts';
import { obstruction, onGround, type TerrainSpec } from '../src/world/terrain.ts';

const flat: TerrainSpec = { bounds: { minX: -200, maxX: 200, minY: -200, maxY: 200 }, base: 0, slopeX: 0, slopeY: 0, hills: [] };

function flatScene(): Scene {
  return { ...hillScene(), terrain: flat, reflectors: [] };
}

describe('atmosphere', () => {
  test('speed of sound follows docs/PROTOCOL.md §3', () => {
    assert.ok(Math.abs(speedOfSound(20) - 343.21) < 0.01);
    assert.ok(Math.abs(speedOfSound(0) - 331.3) < 1e-9);
  });

  test('air absorption matches the ISO 9613-2 table at 20 °C and 70 % humidity', () => {
    for (const [frequency, dbPerKm] of [[1000, 5.0], [4000, 22.9], [8000, 76.6]] as const) {
      const value = airAbsorptionDbPerMeter(frequency, 20, 70) * 1000;
      assert.ok(Math.abs(value - dbPerKm) / dbPerKm < 0.05, `${frequency} Hz: ${value} dB/km`);
    }
    // Near-ultrasonic probes lose about 0.4 dB per metre: the reason their range is short.
    assert.ok(airAbsorptionDbPerMeter(19_000, 20, 70) > 0.3);
  });
});

describe('terrain and propagation', () => {
  test('a hill between two points blocks the line of sight and costs diffraction loss', () => {
    const hill: TerrainSpec = { ...flat, hills: [{ x: 0, y: 0, height: 10, radius: 15 }] };
    const a = onGround(hill, -60, 0, 1.5);
    const b = onGround(hill, 60, 0, 1.5);
    const blocked = obstruction(hill, a, b, 0.34);
    assert.ok(blocked.edge && blocked.lossDb > 15, `loss ${blocked.lossDb}`);
    assert.equal(obstruction(flat, onGround(flat, -60, 0, 1.5), onGround(flat, 60, 0, 1.5), 0.34).edge, null);
  });

  test('direct path delay is distance over c, and a wall adds a longer reflected path', () => {
    const scene = flatScene();
    scene.reflectors = [{ id: 'wall', name: 'Wall', x1: -50, y1: 50, x2: 50, y2: 50, bottom: -1, top: 20, reflectionDb: -3 }];
    const source = { kind: 'phone' as const, facingDeg: 0, x: 0, y: 0, above: 1.5 };
    const paths = propagate(scene, source, onGround(scene.terrain, 30, 0, 1.5), 1000, { reflections: true, ground: true });
    const direct = paths.find((path) => path.kind === 'direct')!;
    assert.ok(Math.abs(direct.lengthM - 30) < 1e-9);
    assert.ok(Math.abs(direct.delayS - 30 / speedOfSound(scene.air.temperatureC)) < 1e-12);
    const reflection = paths.find((path) => path.kind === 'reflection')!;
    assert.ok(Math.abs(reflection.lengthM - Math.hypot(30, 100)) < 1e-6);
    // It arrives from the reflection point (15, 50), seen from (30, 0): north-north-west.
    assert.ok(Math.abs(reflection.azimuthDeg - (360 - (Math.atan2(15, 50) * 180) / Math.PI)) < 1e-6, `${reflection.azimuthDeg}°`);
    assert.ok(paths.some((path) => path.kind === 'ground'));
  });

  test('the PA is directional; phones are not', () => {
    const from = { x: 0, y: 0, z: 3 };
    assert.equal(directivityDb({ kind: 'pa', facingDeg: 0 }, from, { x: 0, y: 50, z: 1 }), 0);
    assert.equal(directivityDb({ kind: 'pa', facingDeg: 0 }, from, { x: 0, y: -50, z: 1 }), -25);
    assert.equal(directivityDb({ kind: 'phone', facingDeg: 0 }, from, { x: 0, y: -50, z: 1 }), 0);
  });
});
