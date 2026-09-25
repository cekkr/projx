// Air as an acoustic medium. Speed of sound is the shared contract of docs/PROTOCOL.md §3; the
// absorption model is ISO 9613-1, which dominates the range of near-ultrasonic probes.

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
