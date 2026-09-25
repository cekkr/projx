import { backLink, h } from '../dom.js';
import { describeError, formatNumber, nanosToMillis } from '../format.js';

const MAX_SPEAKERS = 16;

/**
 * DJ screen. Hosting is not available yet; the screen previews how `alignment.compute` would
 * delay and attenuate speakers placed at different distances.
 */
export function renderHost(root, { bridge }) {
  let speakers = [
    { id: 'Speaker 1', distanceMeters: 5 },
    { id: 'Speaker 2', distanceMeters: 15 },
  ];
  let nextNumber = 3;
  let latestRequest = 0;

  const temperature = h('input', { type: 'range', min: -10, max: 40, step: 1, value: 20, 'aria-label': 'Air temperature' });
  const temperatureValue = h('span', { class: 'value' });
  const list = h('div');
  const addButton = h('button', { class: 'secondary', type: 'button' }, 'Add speaker');
  const results = h('tbody');
  const status = h('p', { class: 'error' });

  function renderList() {
    list.replaceChildren(...speakers.map((speaker, index) => {
      const input = h('input', {
        type: 'number', min: 0, max: 1000, step: 0.5, value: speaker.distanceMeters,
        inputmode: 'decimal', 'aria-label': `${speaker.id} distance in metres`,
      });
      input.addEventListener('input', () => {
        speakers[index] = { ...speaker, distanceMeters: Number(input.value) };
        compute();
      });
      const remove = h('button', { class: 'secondary', type: 'button', 'aria-label': `Remove ${speaker.id}` }, '✕');
      remove.disabled = speakers.length === 1;
      remove.addEventListener('click', () => {
        speakers = speakers.filter((_, i) => i !== index);
        renderList();
        compute();
      });
      return h('div', { class: 'speaker-row' }, h('span', {}, speaker.id), input, remove);
    }));
    addButton.disabled = speakers.length >= MAX_SPEAKERS;
  }

  async function compute() {
    const temperatureCelsius = Number(temperature.value);
    temperatureValue.textContent = `${formatNumber(temperatureCelsius, 0)} °C`;

    const request = ++latestRequest;
    try {
      const result = await bridge.call('alignment.compute', { speakers, temperatureCelsius });
      if (request !== latestRequest) return;
      results.replaceChildren(...result.speakers.map((speaker) => h('tr', {},
        h('td', {}, speaker.id),
        h('td', {}, `${formatNumber(nanosToMillis(speaker.delayNanos), 2)} ms`),
        h('td', {}, `${formatNumber(speaker.gainDb, 1)} dB`))));
      status.textContent = '';
    } catch (error) {
      if (request !== latestRequest) return;
      results.replaceChildren();
      status.textContent = describeError(error);
    }
  }

  addButton.addEventListener('click', () => {
    speakers = [...speakers, { id: `Speaker ${nextNumber++}`, distanceMeters: 10 }];
    renderList();
    compute();
  });
  temperature.addEventListener('input', compute);

  root.append(
    backLink(),
    h('h1', {}, 'DJ'),
    h('p', { class: 'muted' }, 'Hosting a session is not available yet. Enter speaker distances to the dance floor to preview their alignment.'),
    h('h2', {}, 'Speakers (distance in metres)'),
    h('div', { class: 'card' }, list, addButton),
    h('h2', {}, 'Air temperature'),
    h('div', { class: 'card' }, h('div', { class: 'row' }, h('span', {}, 'Temperature'), temperatureValue), temperature),
    h('h2', {}, 'Alignment'),
    h('div', { class: 'card' },
      h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, 'Speaker'), h('th', {}, 'Delay'), h('th', {}, 'Gain'))),
        results)),
    status,
  );

  renderList();
  compute();
}
