import { backLink, h } from '../dom.js';
import { describeError, formatNumber } from '../format.js';

/** Speaker screen: previews the acoustic delay for this device's placement (`acoustics.preview`). */
export function renderSpeaker(root, { bridge }) {
  const distance = h('input', { type: 'range', min: 0, max: 100, step: 0.5, value: 10, 'aria-label': 'Distance to listeners' });
  const temperature = h('input', { type: 'range', min: -10, max: 40, step: 1, value: 20, 'aria-label': 'Air temperature' });
  const distanceValue = h('span', { class: 'value' });
  const temperatureValue = h('span', { class: 'value' });
  const speedValue = h('span', { class: 'value' }, '—');
  const delayValue = h('span', { class: 'value' }, '—');
  const status = h('p', { class: 'error' });

  let latestRequest = 0;

  async function update() {
    const distanceMeters = Number(distance.value);
    const temperatureCelsius = Number(temperature.value);
    distanceValue.textContent = `${formatNumber(distanceMeters, 1)} m`;
    temperatureValue.textContent = `${formatNumber(temperatureCelsius, 0)} °C`;

    const request = ++latestRequest;
    try {
      const result = await bridge.call('acoustics.preview', { distanceMeters, temperatureCelsius });
      if (request !== latestRequest) return;
      speedValue.textContent = `${formatNumber(result.speedOfSoundMetersPerSecond, 1)} m/s`;
      delayValue.textContent = `${formatNumber(result.propagationDelayMilliseconds, 2)} ms`;
      status.textContent = '';
    } catch (error) {
      if (request !== latestRequest) return;
      speedValue.textContent = '—';
      delayValue.textContent = '—';
      status.textContent = describeError(error);
    }
  }

  distance.addEventListener('input', update);
  temperature.addEventListener('input', update);

  root.append(
    backLink(),
    h('h1', {}, 'Speaker'),
    h('p', { class: 'muted' }, 'Joining a DJ session is not available yet. These values preview the delay this speaker will compensate.'),
    h('h2', {}, 'Placement'),
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('span', {}, 'Distance to listeners'), distanceValue),
      distance,
      h('div', { class: 'row' }, h('span', {}, 'Air temperature'), temperatureValue),
      temperature),
    h('h2', {}, 'Acoustics'),
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('span', {}, 'Speed of sound'), speedValue),
      h('div', { class: 'row' }, h('span', {}, 'Propagation delay'), delayValue)),
    status,
  );

  update();
}
