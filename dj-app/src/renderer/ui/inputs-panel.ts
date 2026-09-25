// Audio inputs panel: pick capture devices, see per-channel meters, and the spectrum of one source.

import { AudioEngine, type AnalysisFrame } from '../audio/engine.ts';
import { h } from './dom.ts';
import { drawSpectrum } from './spectrum.ts';

const METER_FLOOR_DB = -60;

export function renderInputsPanel(root: HTMLElement, engine: AudioEngine): void {
  const deviceList = h('ul', { class: 'devices' });
  const meters = h('div', { class: 'meters' });
  const canvas = h('canvas', { class: 'spectrum', width: 960, height: 240 });
  const status = h('p', { class: 'muted' }, 'Select inputs to start capturing.');
  const latest = new Map<string, AnalysisFrame>();
  let spectrumSource: string | undefined;

  async function refreshDevices(): Promise<void> {
    let devices: MediaDeviceInfo[];
    try {
      devices = await AudioEngine.listInputDevices();
    } catch (error) {
      status.textContent = `Cannot list inputs: ${String(error)}`;
      return;
    }
    const active = new Set(engine.sources.map((source) => source.id));
    deviceList.replaceChildren(
      ...devices.map((device) => {
        const id = `device:${device.deviceId}`;
        const toggle = h('input', { type: 'checkbox', checked: active.has(id) });
        toggle.addEventListener('change', () => {
          void (toggle.checked ? engine.addInputDevice(device).then(() => refreshDevices()) : Promise.resolve(engine.removeSource(id)))
            .then(renderMeters)
            .catch((error: unknown) => {
              toggle.checked = false;
              status.textContent = `Cannot capture ${device.label || 'input'}: ${String(error)}`;
            });
        });
        return h('li', {}, h('label', {}, toggle, ' ', device.label || `Input ${device.deviceId.slice(0, 6)} (grant access to see names)`));
      }),
    );
    if (devices.length === 0) {
      status.textContent = 'No audio inputs found.';
    }
  }

  function renderMeters(): void {
    meters.replaceChildren(
      ...engine.sources.map((source) => {
        const bars = Array.from({ length: source.channelCount }, (_, channel) =>
          h('div', { class: 'meter', 'data-source': source.id, 'data-channel': channel },
            h('div', { class: 'meter-rms' }), h('div', { class: 'meter-peak' })),
        );
        const select = h('input', { type: 'radio', name: 'spectrum-source', checked: spectrumSource === source.id });
        select.addEventListener('change', () => {
          spectrumSource = source.id;
        });
        return h('div', { class: 'source' },
          h('label', { class: 'source-label' }, select, ` ${source.label} · ${source.channelCount} ch`),
          h('div', { class: 'meter-row' }, bars));
      }),
    );
    spectrumSource ??= engine.sources[0]?.id;
    status.textContent = engine.sources.length ? '' : 'Select inputs to start capturing.';
  }

  function percent(db: number): string {
    return `${Math.max(0, Math.min(100, ((db - METER_FLOOR_DB) / -METER_FLOOR_DB) * 100))}%`;
  }

  function paint(): void {
    for (const meter of meters.querySelectorAll<HTMLElement>('.meter')) {
      const frame = latest.get(meter.dataset.source ?? '');
      const channel = Number(meter.dataset.channel);
      if (!frame) continue;
      (meter.firstElementChild as HTMLElement).style.height = percent(frame.rmsDb[channel] ?? -120);
      (meter.lastElementChild as HTMLElement).style.bottom = percent(frame.peakDb[channel] ?? -120);
    }
    const frame = spectrumSource ? latest.get(spectrumSource) : undefined;
    drawSpectrum(canvas, frame);
    requestAnimationFrame(paint);
  }

  engine.onAnalysis((frame) => latest.set(frame.sourceId, frame));

  const refresh = h('button', { type: 'button', class: 'secondary' }, 'Refresh inputs');
  refresh.addEventListener('click', () => void refreshDevices());
  const tone = h('button', { type: 'button', class: 'secondary' }, 'Add test tone');
  tone.addEventListener('click', () => void engine.addTestTone(440, 0.25).then(renderMeters));
  navigator.mediaDevices.addEventListener('devicechange', () => void refreshDevices());

  root.append(
    h('div', { class: 'panel-header' }, h('h2', {}, 'Audio inputs'), h('div', { class: 'actions' }, refresh, tone)),
    deviceList,
    status,
    meters,
    h('h3', {}, 'Spectrum'),
    canvas,
  );

  void refreshDevices();
  requestAnimationFrame(paint);
}
