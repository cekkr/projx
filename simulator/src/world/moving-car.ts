import { festivalScene } from './festival.ts';
import { phone, type Device, type Scene } from './scene.ts';

export const CAR_TRIAL_SECONDS = 14;
export const CAR_ROAD_OFFSET_M = 60;
export const CAR_ROUTE_LATENCY_S = 0.06;
export const CAR_TEMPERATURE_C = 20;

/** The full festival with two car routes, shown on the map at closest approach to the PA. */
export function movingCarScene(): Scene {
  const scene = festivalScene();
  // Match the DJ's local 64 kbit/s Opus producer while keeping the festival's offload and cell loads.
  scene.network = { ...scene.network, bitrateKbps: 64, frameS: 0.01 };
  const car = (id: string, name: string, x: number, y: number, index: number): Device => ({
    ...phone(id, name, x, y, index), audition: 'moving-car', outputLatencyS: CAR_ROUTE_LATENCY_S,
  });
  const eastM = 33;
  scene.devices.push(car('c1', 'North road car', 0, CAR_ROAD_OFFSET_M, 0),
    car('c2', 'Northeast road car', eastM, Math.sqrt(CAR_ROAD_OFFSET_M ** 2 - eastM ** 2), 1));
  scene.noise.push({ id: 'road', name: 'Road noise', x: 30, y: 30, levelDb: 66, slopeDbPerOctave: -8 });
  return scene;
}
