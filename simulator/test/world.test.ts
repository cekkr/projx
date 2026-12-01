import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { twoWayDistance } from '../src/calibration/estimate.ts';
import { airAbsorptionDbPerMeter, speedOfSound } from '../src/world/atmosphere.ts';
import { metricsFor, toneAt, type Arrival } from '../src/world/field.ts';
import { axisOf, directivityDb, inaudibleAt, loudestPossibleDb, OMNIDIRECTIONAL, propagate, responseDb, sourceOf, speakerResponseDb } from '../src/world/propagation.ts';
import { audibleFloorDb, hillScene, phone, type Scene } from '../src/world/scene.ts';
import { externalSpeaker } from '../src/world/speakers.ts';
import { aroundPaths, barrierAttenuationDb, convexHull, crossing, wallLossDb, type Structure } from '../src/world/structures.ts';
import { groundReflection, obstruction, onGround, type TerrainSpec } from '../src/world/terrain.ts';

const flat: TerrainSpec = { bounds: { minX: -200, maxX: 200, minY: -200, maxY: 200 }, base: 0, slopeX: 0, slopeY: 0, hills: [] };

function flatScene(): Scene {
  return { ...hillScene(), terrain: flat, reflectors: [], structures: [] };
}

/** A 20 × 10 m, 6 m high building centred on the origin. */
const house: Structure = {
  id: 'house', name: 'House', kind: 'building', height: 6, surfaceDensityKgM2: 250, reflectionDb: -3,
  footprint: [{ x: -10, y: -5 }, { x: 10, y: -5 }, { x: 10, y: 5 }, { x: -10, y: 5 }],
};
const phoneAt = (x: number, y: number) => ({ kind: 'phone' as const, facingDeg: 0, x, y, above: 1.5 });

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

  test('uniform wind reverses the timing correction on every path without changing level', () => {
    const scene = flatScene();
    scene.structures = [house];
    scene.reflectors = [{ id: 'wall', name: 'Wall', x1: -60, y1: 50, x2: -60, y2: -50, bottom: -1, top: 20, reflectionDb: -3 }];
    const from = phoneAt(0, -50);
    const to = onGround(flat, 0, 50, 1.5);
    const options = { reflections: true, ground: true };
    const still = propagate(scene, from, to, 1000, options);
    const timed = (x: number, y: number) => propagate({ ...scene, air: { ...scene.air, windMps: { x, y } } }, from, to, 1000, options);
    const downwind = timed(0, 5);
    const upwind = timed(0, -5);
    const c = speedOfSound(scene.air.temperatureC);
    const shift = 500 / c ** 2;
    assert.ok(still.some((path) => path.kind === 'reflection'));
    assert.deepEqual(timed(5, 0), still);
    assert.deepEqual(timed(0, 0), still);
    for (const [index, path] of still.entries()) {
      assert.deepEqual(downwind[index], { ...path, delayS: path.delayS - shift });
      assert.deepEqual(upwind[index], { ...path, delayS: path.delayS + shift });
    }
    assert.throws(() => timed(Infinity, 0), RangeError);
    assert.throws(() => timed(0, c), RangeError);
  });

  test('two-way ranging hides directional wind error', (t) => {
    const scene = flatScene();
    scene.air = { temperatureC: 20, humidityPercent: 65, windMps: { x: 5, y: 0 } };
    const c = speedOfSound(20);
    const times = (fromX: number, toX: number) => propagate(scene, phoneAt(fromX, 0), { x: toX, y: 0, z: 1.5 }, 1000)[0]!.delayS;
    for (const metres of [30, 100, 1_000]) {
      const downwind = times(0, metres);
      const upwind = times(metres, 0);
      // Separate local clocks and emissions. Self paths are equal for both devices.
      const selfM = 0.1;
      const distance = twoWayDistance(12 + selfM / c, 13 + upwind, 23 + selfM / c, 22 + downwind, selfM, selfM, c);
      const errorMs = (distance / c - downwind) * 1000;
      assert.ok(Math.abs(distance - metres) < 1e-9);
      assert.ok(Math.abs(errorMs - metres * 5_000 / c ** 2) < 1e-9);
      assert.ok(Math.abs((upwind - distance / c) * 1000 - errorMs) < 1e-9);
      t.diagnostic(`${metres} m: ${((upwind - downwind) * 1000).toFixed(2)} ms directional difference, ${errorMs.toFixed(2)} ms one-way error from the reciprocal estimate`);
    }
  });

  test('wind shear bends the ray, changes grazing loss, and casts an upwind shadow', (t) => {
    const scene = flatScene();
    const c = speedOfSound(scene.air.temperatureC);
    const grade = 0.2;
    const at = (x: number) => ({ ...phoneAt(x, 0), directivity: OMNIDIRECTIONAL });
    const paths = (a: number, b: number) => propagate(scene, at(a), onGround(flat, b, 0, 1.5), 1_000);
    const still = paths(0, 100)[0]!;
    scene.air.windMps = { x: 2, y: 0 };
    const uniform = paths(0, 100)[0]!;
    scene.air.windShearPerS = { x: 0, y: 0 };
    assert.deepEqual(paths(0, 100)[0], uniform);
    scene.air.windShearPerS = { x: grade, y: 0 };
    const downwind = paths(0, 100)[0]!;
    const upwind = paths(100, 0)[0]!;
    const extraLength = grade ** 2 * 100 ** 3 / (24 * c ** 2);
    const turn = Math.atan(grade * 100 / (2 * c)) * 180 / Math.PI;
    const shift = (2 + 1.5 * grade) * 100 / c ** 2;
    assert.ok(Math.abs(downwind.delayS - (still.delayS - shift - extraLength / c)) < 1e-12);
    assert.ok(Math.abs(upwind.delayS - (still.delayS + shift - extraLength / c)) < 1e-12);
    assert.ok(Math.abs(downwind.lengthM - (100 + extraLength)) < 1e-12);
    assert.ok(Math.abs(downwind.departElevationDeg - turn) < 1e-12);
    assert.ok(Math.abs(downwind.elevationDeg - turn) < 1e-12);
    assert.ok(Math.abs(upwind.departElevationDeg + turn) < 1e-12);
    assert.ok(upwind.gainDb < still.gainDb && still.gainDb < downwind.gainDb);
    assert.equal(paths(-100, 100)[0]?.kind, 'direct');
    assert.deepEqual(paths(100, -100), []);
    assert.deepEqual(propagate(scene, at(0), onGround(flat, 0, 100, 1.5), 1_000), [
      { ...still, azimuthDeg: 180, departAzimuthDeg: 0 },
    ]);
    t.diagnostic(`100 m: ${(downwind.gainDb - upwind.gainDb).toFixed(2)} dB level difference, ${((upwind.delayS - downwind.delayS) * 1_000).toFixed(2)} ms directional timing difference`);
    scene.air.windShearPerS.x = NaN;
    assert.throws(() => paths(0, 100), RangeError);
  });

  test('wind shear integrates the lower wind speed along the ground bounce', () => {
    const scene = flatScene();
    const c = speedOfSound(scene.air.temperatureC);
    const bounce = () => propagate(scene, phoneAt(0, 0), onGround(flat, 100, 0, 1.5), 1_000, { ground: true })
      .find((path) => path.kind === 'ground')!;
    const calm = bounce();
    scene.air.windShearPerS = { x: 0.2, y: 0 };
    const windy = bounce();
    assert.deepEqual(windy, { ...calm, delayS: calm.delayS - 0.2 * 0.75 * 100 / c ** 2 });
  });

  test('a wall can block a wind-bent path where the straight chord clears it', () => {
    const scene = flatScene();
    scene.structures = [{ ...house, kind: 'wall', height: 1, footprint: [{ x: 0, y: -3 }, { x: 0, y: 3 }] }];
    const paths = (from: number, to: number) => propagate(scene, phoneAt(from, 0), onGround(flat, to, 0, 1.5), 1_000);
    assert.equal(paths(50, -50)[0]?.kind, 'direct');
    scene.air.windShearPerS = { x: 0.2, y: 0 };
    assert.equal(paths(-50, 50)[0]?.kind, 'direct');
    assert.deepEqual(paths(50, -50), []);
  });

  test('loudspeakers beam as the wavelength shrinks, wherever their axis points', () => {
    const from = { x: 0, y: 0, z: 3 };
    const pa = { kind: 'pa' as const, facingDeg: 0 };
    const near = (value: number, expected: number, tolerance: number) => Math.abs(value - expected) <= tolerance;
    // The PA's horns: on axis 0 dB, behind it the floor in the treble, while the sub-bass wraps around.
    assert.ok(near(directivityDb(pa, from, { x: 0, y: 50, z: 3 }, 19_000), 0, 1e-9));
    assert.equal(directivityDb(pa, from, { x: 0, y: -50, z: 3 }, 19_000), -25);
    assert.ok(directivityDb(pa, from, { x: 0, y: -50, z: 3 }, 50) > -3);
    // A phone facing north: even at 100 Hz, a cardioid in the announce band (−6 dB sideways).
    const phone = { kind: 'phone' as const, facingDeg: 0 };
    assert.ok(directivityDb(phone, from, { x: 0, y: -50, z: 3 }, 100) > -0.5);
    assert.ok(near(directivityDb(phone, from, { x: 50, y: 0, z: 3 }, 19_000), -6, 0.1));
    assert.equal(directivityDb(phone, from, { x: 0, y: -50, z: 3 }, 19_000), -15);
    // Lying face up on a table: full treble straight up, the same −6 dB towards everyone around it.
    const faceUp = { ...phone, tiltDeg: 90 };
    assert.ok(near(directivityDb(faceUp, from, { x: 0, y: 0, z: 20 }, 19_000), 0, 1e-9));
    for (const [x, y] of [[50, 0], [0, -50], [-35, 35]] as const) {
      assert.ok(near(directivityDb(faceUp, from, { x, y, z: 3 }, 19_000), -6, 0.1), `${x}, ${y}`);
    }
    assert.ok(axisOf(faceUp).z > 0.999);
  });
});

describe('structures', () => {
  test('a building in the way is crossed twice, a wall once, and passing beside or above is clear', () => {
    const a = onGround(flat, 0, -30, 1.5);
    const b = onGround(flat, 0, 30, 1.5);
    assert.equal(crossing(flat, house, a, b)?.walls, 2);
    assert.equal(crossing(flat, house, onGround(flat, 20, -30, 1.5), onGround(flat, 20, 30, 1.5)), null);
    assert.equal(crossing(flat, house, onGround(flat, 0, -30, 12), onGround(flat, 0, 30, 12)), null);
    const wall: Structure = { ...house, id: 'wall', kind: 'wall', height: 3, footprint: [{ x: -10, y: 0 }, { x: 10, y: 0 }] };
    assert.equal(crossing(flat, wall, a, b)?.walls, 1);
  });

  test('mass law: heavier walls and higher frequencies lose more, capped', () => {
    assert.ok(Math.abs(wallLossDb(100, 1000) - 53) < 1e-9);
    assert.ok(wallLossDb(100, 100) < wallLossDb(100, 1000));
    assert.equal(wallLossDb(1, 20), 0);
    assert.equal(wallLossDb(1000, 20_000), 60);
  });

  test('ISO 9613-2 barrier attenuation grows with path difference and frequency, capped at 20 / 25 dB', () => {
    assert.ok(Math.abs(barrierAttenuationDb(0, 0.34, 0) - 10 * Math.log10(3)) < 1e-9);
    assert.ok(barrierAttenuationDb(1, 0.034, 0) > barrierAttenuationDb(1, 3.4, 0));
    assert.equal(barrierAttenuationDb(100, 0.017, 0), 20);
    assert.equal(barrierAttenuationDb(100, 0.017, 10), 25);
  });

  test('around the corners: the shortest detours past the footprint on each side', () => {
    const a = onGround(flat, -30, 0, 1.5);
    const b = onGround(flat, 30, 0, 1.5);
    const paths = aroundPaths(house, a, b, 0.34);
    assert.equal(paths.length, 2);
    // Via (−10, ±5) and (10, ±5): 2 · √(20² + 5²) + 20.
    for (const path of paths) assert.ok(Math.abs(path.lengthM - (2 * Math.hypot(20, 5) + 20)) < 1e-9, String(path.lengthM));
    assert.deepEqual(convexHull([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0.5, y: 0.2 }, { x: 1, y: 1 }, { x: 0, y: 1 }]).length, 4);
  });

  test('behind a building: sound comes through the walls, over the roof and around; treble suffers most', () => {
    const scene = flatScene();
    scene.structures = [house];
    const listener = onGround(scene.terrain, 0, 30, 1.5);
    const paths = (frequency: number) => propagate(scene, phoneAt(0, -30), listener, frequency);
    const low = paths(125);
    const high = paths(8_000);
    assert.deepEqual(low.map((path) => path.kind).sort(), ['around', 'around', 'over', 'transmitted']);
    const through = (list: typeof low) => list.find((path) => path.kind === 'transmitted')!;
    const over = (list: typeof low) => list.find((path) => path.kind === 'over')!;
    // The straight path through the walls arrives first.
    assert.ok(Math.abs(through(low).lengthM - 60) < 1e-9);
    assert.ok(low.every((path) => path.delayS >= through(low).delayS));
    // Over the 6 m roof: 1.5 m ears, edges above both walls.
    assert.ok(Math.abs(over(low).lengthM - (2 * Math.hypot(25, 4.5) + 10)) < 1e-9);
    // Two 250 kg/m² walls pass bass (−78 dB) but not treble (−120 dB); diffraction also favours bass.
    assert.ok(through(low).gainDb - through(high).gainDb > 30);
    assert.ok(over(low).gainDb - over(high).gainDb > 10);
    // Without the house the treble keeps up with the bass; behind it the tone turns dull.
    const playback = new Map([['p1', { delayS: 0, gainDb: 0, timingErrorS: 0 }]]);
    scene.devices = [{ ...scene.devices.find((device) => device.id === 'p1')!, x: 0, y: -30, speaker: { lowCutHz: 20, highCutHz: 20_000, drive: 0 } }];
    const behind = toneAt(scene, playback, listener);
    scene.structures = [];
    const open = toneAt(scene, playback, listener);
    assert.ok(open - behind > 10, `open ${open} dB, behind ${behind} dB`);
  });

  test('facades reflect outwards only; a leg blocked by another structure loses the echo', () => {
    const scene = flatScene();
    scene.structures = [house];
    const reflections = (x: number, y: number, rx: number, ry: number) => propagate(scene, phoneAt(x, y), onGround(scene.terrain, rx, ry, 1.5), 1000, { reflections: true })
      .filter((path) => path.kind === 'reflection');
    // South of the house: the south facade echoes.
    const south = reflections(-15, -20, 15, -20);
    assert.equal(south.length, 1);
    assert.equal(south[0]!.via, 'house:0');
    assert.ok(Math.abs(south[0]!.lengthM - Math.hypot(30, 30)) < 1e-9);
    // A fence across the way from the source to that facade removes the echo.
    scene.structures = [house, { ...house, id: 'fence', kind: 'wall', height: 3, footprint: [{ x: -12, y: -14 }, { x: -6, y: -14 }] }];
    assert.equal(reflections(-15, -20, 15, -20).length, 0);
  });
});

describe('ground and devices', () => {
  test('grazing ground bounces come back nearly inverted, and the ground absorbs more steeply', () => {
    const grazing = groundReflection(1000, (1 * Math.PI) / 180);
    assert.ok(grazing.gainDb > -3 && Math.abs(Math.abs(grazing.phaseRad) - Math.PI) < 0.3, JSON.stringify(grazing));
    assert.ok(groundReflection(1000, (30 * Math.PI) / 180).gainDb < grazing.gainDb);
    // Soft grass reflects the high band less than hard-packed earth.
    assert.ok(groundReflection(19_000, 0.2, 200).gainDb < groundReflection(19_000, 0.2, 20_000).gainDb);
  });

  test('loudspeaker response: −3 dB at each corner, flat between', () => {
    assert.ok(Math.abs(responseDb(250, 250, 20_000) + 3.0103) < 0.01);
    assert.ok(Math.abs(responseDb(2_000, 250, 20_000)) < 0.05);
    assert.ok(responseDb(60, 250, 20_000) < -24);
  });
});

describe('what a listener hears', () => {
  const arrival = (deviceId: string, timeS: number, levelDb: number): Arrival => ({ deviceId, kind: 'direct', timeS, levelDb, azimuthDeg: 0 });

  test('a copy over 20 ms before the loudest is a pre-echo; one after it, or just before, is not', () => {
    // The loudest at 1.00 s; a copy 8 dB under it 300 ms earlier: the louder sound comes second.
    const early = metricsFor([arrival('far', 0.7, 62), arrival('near', 1.0, 70)]);
    assert.equal(early.preEchoDb, -8);
    // It is an echo too, counted from the earlier copy (the loudest comes 300 ms after it).
    assert.equal(early.echoDb, 0);
    // 10 ms early fuses (backward masking), and a late copy is an echo, not a pre-echo.
    assert.equal(metricsFor([arrival('far', 0.99, 62), arrival('near', 1.0, 70)]).preEchoDb, -Infinity);
    const late = metricsFor([arrival('near', 1.0, 70), arrival('far', 1.3, 62)]);
    assert.equal(late.preEchoDb, -Infinity);
    assert.equal(late.echoDb, -8);
    // More than 20 dB under the loudest it does not count.
    assert.equal(metricsFor([arrival('far', 0.7, 45), arrival('near', 1.0, 70)]).preEchoDb, -Infinity);
  });

  test('no path is louder than loudestPossibleDb, over hills, past buildings, off facades and the ground', () => {
    const scene = hillScene();
    for (const device of scene.devices.filter((entry) => entry.kind !== 'reference')) {
      const source = sourceOf(device);
      for (const [x, y] of [[-150, 80], [0, 0], [120, -90], [180, 130]] as const) {
        const point = onGround(scene.terrain, x, y, 1.7);
        for (const frequency of [125, 1_000, 8_000]) {
          const bound = loudestPossibleDb(scene, source, point, frequency);
          for (const path of propagate(scene, source, point, frequency, { ground: true, reflections: true })) {
            assert.ok(source.programLevelDb + speakerResponseDb(source, frequency) + path.gainDb <= bound + 1e-9, `${device.id} at (${x}, ${y}), ${frequency} Hz, ${path.kind}`);
          }
        }
      }
    }
  });

  test('a phone is left out where it stays under the ambient noise; a PA top at the same place is not', () => {
    const scene: Scene = { ...flatScene(), skipInaudiblePhones: true };
    const quiet = phone('q', 'Phone', 0, 0, 0);
    const loud = { ...phone('t', 'PA top', 0, 0, 1), external: externalSpeaker('pa-top', { dx: 0, dy: 0, above: 2.4, aim: 0 }) };
    const far = onGround(scene.terrain, 0, 1_500, 1.7);
    const near = onGround(scene.terrain, 0, 30, 1.7);
    assert.ok(loudestPossibleDb(scene, sourceOf(quiet), far, 1_000) < audibleFloorDb(scene, 1_000));
    assert.equal(inaudibleAt(scene, quiet, sourceOf(quiet), far, 1_000, 0), true);
    assert.equal(inaudibleAt(scene, quiet, sourceOf(quiet), near, 1_000, 0), false);
    assert.equal(inaudibleAt(scene, loud, sourceOf(loud), far, 1_000, 0), false);
    // Turned down by its plan, the PA top fades under the noise too; without the option nothing is left out.
    assert.equal(inaudibleAt(scene, loud, sourceOf(loud), far, 1_000, -60), true);
    assert.equal(inaudibleAt({ ...scene, skipInaudiblePhones: false }, quiet, sourceOf(quiet), far, 1_000, 0), false);
  });
});
