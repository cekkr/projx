// Air as an acoustic medium. Speed of sound is the shared contract of docs/PROTOCOL.md §3; the
// absorption model is ISO 9613-1, which dominates the range of near-ultrasonic probes.

import type { Vec3 } from './terrain.ts';

type Horizontal = Pick<Vec3, 'x' | 'y'>;

/** Wind at elevation z is base + z·shear. */
export function windAt(base: Horizontal, shear: Horizontal, z: number, c: number): Horizontal {
  const wind = { x: base.x + z * shear.x, y: base.y + z * shear.y };
  const speed = Math.hypot(wind.x, wind.y);
  if (!Number.isFinite(speed) || speed >= c) throw new RangeError('wind velocity must be finite and subsonic');
  return wind;
}

/** First-order change in travel time on a straight leg, exact for a linear wind profile at this order. */
export function windDelayS(wind: Horizontal, a: Vec3, b: Vec3, c: number): number {
  return -(wind.x * (b.x - a.x) + wind.y * (b.y - a.y)) / (c * c);
}

/** Small-bend ray in the vertical plane of the chord. Crosswind bending is outside this model. */
export function refractedRay(a: Vec3, b: Vec3, shear: Horizontal, c: number) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const horizontal = Math.hypot(dx, dy);
  if (horizontal === 0) return undefined;
  const gradient = (shear.x * dx + shear.y * dy) / horizontal;
  if (gradient === 0) return undefined;
  const length = Math.hypot(horizontal, dz);
  // For a displacement u normal to the chord, the travel-time variation is
  // ∫ [u'²/(2c) − gradient·u/c²] ds. Its stationary path is u(s) = gradient·s·(L−s)/(2c).
  const slope = gradient * length / (2 * c);
  const extraLengthM = length * slope ** 2 / 6;
  const nx = -dz * dx / (length * horizontal);
  const ny = -dz * dy / (length * horizontal);
  const nz = horizontal / length;
  const pointAt = (fraction: number) => {
    const offset = slope * length * fraction * (1 - fraction);
    return { x: a.x + dx * fraction + nx * offset, y: a.y + dy * fraction + ny * offset, z: a.z + dz * fraction + nz * offset };
  };
  return {
    pointAt,
    lengthM: length + extraLengthM,
    advanceS: extraLengthM / c,
    departure: { x: b.x + length * slope * nx, y: b.y + length * slope * ny, z: b.z + length * slope * nz },
    arrival: { x: a.x + length * slope * nx, y: a.y + length * slope * ny, z: a.z + length * slope * nz },
  };
}

/** c(T) = 331.3·√(1 + T/273.15) m/s, exactly as docs/PROTOCOL.md §3. */
export function speedOfSound(temperatureCelsius: number): number {
  return 331.3 * Math.sqrt(1 + temperatureCelsius / 273.15);
}

/**
 * Atmospheric absorption in dB per metre for a pure tone (ISO 9613-1:1993, equations 3–5).
 * Grows roughly with the square of frequency: ≈ 0.005 dB/m at 1 kHz but ≈ 0.4 dB/m at 19 kHz.
 */
export function airAbsorptionDbPerMeter(
  frequencyHz: number,
  temperatureCelsius: number,
  relativeHumidityPercent: number,
  pressureKPa = 101.325,
): number {
  const referencePressure = 101.325;
  const referenceTemperature = 293.15;
  const triplePoint = 273.16;
  const temperature = temperatureCelsius + 273.15;
  const pressureRatio = pressureKPa / referencePressure;
  const saturation = 10 ** (-6.8346 * (triplePoint / temperature) ** 1.261 + 4.6151);
  const humidity = (relativeHumidityPercent * saturation) / pressureRatio; // molar concentration, %
  const tRatio = temperature / referenceTemperature;
  const oxygen = pressureRatio * (24 + (4.04e4 * humidity * (0.02 + humidity)) / (0.391 + humidity));
  const nitrogen = pressureRatio * tRatio ** -0.5 * (9 + 280 * humidity * Math.exp(-4.17 * (tRatio ** (-1 / 3) - 1)));
  const f2 = frequencyHz * frequencyHz;
  return 8.686 * f2 * (
    1.84e-11 / pressureRatio * tRatio ** 0.5
    + tRatio ** -2.5 * (
      (0.01275 * Math.exp(-2239.1 / temperature)) / (oxygen + f2 / oxygen)
      + (0.1068 * Math.exp(-3352 / temperature)) / (nitrogen + f2 / nitrogen)
    )
  );
}
