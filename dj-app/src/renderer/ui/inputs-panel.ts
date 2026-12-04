// Music inputs: one large toggle row per capture device (plus a test tone), each with horizontal
// per-channel meters, and the spectrum of one source for the collapsed "Spectrum" section.

import { AudioEngine, type AnalysisFrame, type CaptureSource } from '../audio/engine.ts';
import { h } from './dom.ts';
import { drawSpectrum } from './spectrum.ts';

const METER_FLOOR_DB = -60;
/** Peaks at or above this level light the clip warning. */
const CLIP_DB = -1;
/** How long the clip warning stays lit after the last clipping peak. */
const CLIP_HOLD_MS = 1_500;
const TONE_HZ = 440;
const TONE_AMPLITUDE = 0.25;

interface InputRow {
  key: string;
  label: string;
  start(): Promise<CaptureSource>;
}

export interface MusicView {
  music: HTMLElement;
  spectrum: HTMLElement;
  /** Calls `listener` with the number of inputs on, now and after every change. */
  onActiveChange(listener: (count: number) => void): void;
}

export function renderMusic(engine: AudioEngine): MusicView {
  const list = h('ul', { class: 'inputs' });
  const status = h('p', { class: 'muted' });
  const latest = new Map<string, AnalysisFrame>();
  const clipUntil = new Map<string, number>();
  /** Row key (device id or "tone") → the engine source it started. */
  const active = new Map<string, CaptureSource>();
  const canvas = h('canvas', { class: 'spectrum', width: 1200, height: 200 });
  const spectrumSelect = h('select', { 'aria-label': 'Spectrum source' });
  const spectrum = h('div', {}, spectrumSelect, canvas);
  let rows: InputRow[] = [];
  const activeListeners = new Set<(count: number) => void>();

  async function refreshDevices(): Promise<void> {
    let devices: MediaDeviceInfo[];
    try {
      devices = await AudioEngine.listInputDevices();
      status.textContent = devices.length ? '' : 'No audio inputs found. Connect an interface or a loopback device.';
    } catch (error) {
      devices = [];
      status.textContent = `Cannot list inputs: ${String(error)}`;
    }
    rows = [
      ...devices.map((device, index) => ({
        key: `device:${device.deviceId}`,
        label: device.label || `Audio input ${index + 1} (turn it on to see its name)`,
        start: () => engine.addInputDevice(device),
      })),
      { key: 'tone', label: `Test tone (${TONE_HZ} Hz, to check the speakers)`, start: () => engine.addTestTone(TONE_HZ, TONE_AMPLITUDE) },
    ];
    // Stop capturing devices that were unplugged, so no source keeps running without a row.
    for (const [key, source] of active) {
      if (!rows.some((row) => row.key === key)) {
        engine.removeSource(source.id);
        active.delete(key);
        latest.delete(source.id);
      }
    }
    drawRows();
  }

  function drawRows(): void {
    list.replaceChildren(...rows.map((row) => {
      const source = active.get(row.key);
      const toggle = h('button', { type: 'button', class: 'input-toggle', 'aria-pressed': source ? 'true' : 'false' },
        h('span', { class: 'switch', 'aria-hidden': 'true' }), h('span', { class: 'input-name' }, row.label));
      toggle.addEventListener('click', () => void toggleRow(row, toggle));
      const meters = source
        ? h('div', { class: 'hmeters' }, Array.from({ length: source.channelCount }, (_, channel) =>
            h('div', { class: 'hmeter', 'data-source': source.id, 'data-channel': channel },
              h('div', { class: 'hmeter-fill' }), h('div', { class: 'hmeter-peak' }))))
        : null;
      return h('li', { class: 'input-row', 'data-active': source ? 'true' : 'false' }, toggle,
        source ? h('span', { class: 'channels' }, `${source.channelCount} ch`) : null, meters);
    }));
    drawSpectrumOptions();
    for (const listener of activeListeners) listener(active.size);
  }

  async function toggleRow(row: InputRow, toggle: HTMLButtonElement): Promise<void> {
    const source = active.get(row.key);
    toggle.disabled = true;
    try {
      if (source) {
        engine.removeSource(source.id);
        active.delete(row.key);
        latest.delete(source.id);
      } else {
        active.set(row.key, await row.start());
        // Device names appear only after the first capture permission; refresh to show them.
        if (row.key !== 'tone') await refreshDevices();
      }
    } catch (error) {
      status.textContent = `Cannot capture ${row.label}: ${String(error)}`;
    }
    drawRows();
  }

  function drawSpectrumOptions(): void {
    const previous = spectrumSelect.value;
    const sources = [...active.values()];
    spectrumSelect.replaceChildren(...(sources.length
      ? sources.map((source) => h('option', { value: source.id }, source.label))
      : [h('option', { value: '' }, 'No active input')]));
    if (sources.some((source) => source.id === previous)) spectrumSelect.value = previous;
  }

  function percent(db: number): string {
    return `${Math.max(0, Math.min(100, ((db - METER_FLOOR_DB) / -METER_FLOOR_DB) * 100))}%`;
  }

  function paint(now: number): void {
    for (const meter of list.querySelectorAll<HTMLElement>('.hmeter')) {
      const sourceId = meter.dataset.source ?? '';
      const frame = latest.get(sourceId);
      if (!frame) continue;
      const channel = Number(meter.dataset.channel);
      const peakDb = frame.peakDb[channel] ?? -120;
      (meter.firstElementChild as HTMLElement).style.width = percent(frame.rmsDb[channel] ?? -120);
      (meter.lastElementChild as HTMLElement).style.left = percent(peakDb);
      const clipKey = `${sourceId}#${channel}`;
      if (peakDb >= CLIP_DB) clipUntil.set(clipKey, now + CLIP_HOLD_MS);
      meter.dataset.clip = String((clipUntil.get(clipKey) ?? 0) > now);
    }
    if (spectrum.closest('details')?.open) {
      drawSpectrum(canvas, latest.get(spectrumSelect.value));
    }
    requestAnimationFrame(paint);
  }

  engine.onAnalysis((frame) => latest.set(frame.sourceId, frame));
  navigator.mediaDevices.addEventListener('devicechange', () => void refreshDevices());

  void refreshDevices();
  requestAnimationFrame(paint);
  return {
    music: h('div', {}, list, status),
    spectrum,
    onActiveChange(listener) {
      activeListeners.add(listener);
      listener(active.size);
    },
  };
}
