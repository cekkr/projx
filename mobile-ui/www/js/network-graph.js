import { Graph } from './vendor/graph.js';

// All coordinates below are schematic UI positions, never location or acoustic measurements.
export function layoutNetwork(nodes, links, centerId) {
  const graph = new Graph();
  const unique = new Map(nodes.map((node) => [node.id, node]));
  for (const id of unique.keys()) graph.addNode(id);
  for (const link of links) {
    if (link.source !== link.target && graph.hasNode(link.source) && graph.hasNode(link.target)
      && !graph.getNeighbors(link.source).includes(link.target)) {
      graph.addEdge(link.source, link.target);
    }
  }
  const inner = [...unique.values()].filter((node) => node.id !== centerId && node.ring === 'inner').map((node) => node.id).sort();
  const outer = [...unique.values()].filter((node) => node.id !== centerId && node.ring !== 'inner').map((node) => node.id).sort();
  // Expand the canvas rather than dropping peers. Each additional ring has room for its labels, and a
  // crowded inner ring (a dance floor of nearby peers) widens, pushing the outer rings out with it.
  const innerRadius = Math.min(INNER_RADIUS_MAX, INNER_RADIUS + Math.max(0, inner.length - 4) * INNER_GROWTH);
  const outerRadius = innerRadius > INNER_RADIUS ? Math.max(OUTER_RADIUS, innerRadius + CROWDED_GAP) : OUTER_RADIUS;
  const rings = [];
  for (let offset = 0, radius = outerRadius; offset < outer.length; radius += 100) {
    const capacity = Math.max(8, Math.floor(2 * Math.PI * radius / 100));
    const ids = outer.slice(offset, offset + capacity);
    rings.push({ ids, radius });
    offset += ids.length;
  }
  const size = Math.max(360, 2 * ((rings.at(-1)?.radius ?? outerRadius) + 64));
  const center = size / 2;
  const positions = new Map([[centerId, { x: center, y: center }]]);
  for (const { ids, radius } of [{ ids: inner, radius: innerRadius }, ...rings]) {
    ids.forEach((id, index) => {
      const angle = -Math.PI / 2 + index * 2 * Math.PI / ids.length;
      positions.set(id, { x: center + radius * Math.cos(angle), y: center + radius * Math.sin(angle) });
    });
  }
  const placed = [...unique.values()].map((node) => ({ ...node, ...positions.get(node.id), connections: graph.getNeighbors(node.id).length }));
  const edges = graph.edges.map(({ u, v }) => ({
    source: u, target: v,
    kind: links.find((link) => link.source === u && link.target === v)?.kind ?? 'connected',
  }));
  placeLabels(placed, edges, size, centerId, center);
  return {
    size,
    // The guide rings drawn behind the nodes.
    rings: { inner: innerRadius, outer: outerRadius },
    nodes: placed,
    links: edges,
  };
}

const INNER_RADIUS = 64;
/** How much a crowded inner ring widens per node beyond four, so its labels fit beside each other. */
const INNER_GROWTH = 6;



const INNER_RADIUS_MAX = 100;
const OUTER_RADIUS = 116;
/** Between a widened inner ring and the outer ring, room for a label on each. */
const CROWDED_GAP = 60;

// Two short lines keep party names readable. Full names remain in the accessible description.
function labelLines(label) {
  const chars = [...label];
  if (chars.length <= 17) return [label];
  const prefix = chars.slice(0, 17).join('');
  const space = prefix.lastIndexOf(' ');
  const split = space >= 7 ? space : 17;
  const rest = chars.slice(split).join('').trim();
  return [chars.slice(0, split).join('').trim(), [...rest].length > 17 ? `${[...rest].slice(0, 16).join('')}…` : rest];
}

function overlaps(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function crossesBox(from, to, box) {
  // Clip the edge against the label rectangle. UI geometry only.
  let lo = 0;
  let hi = 1;
  for (const [start, delta, min, max] of [
    [from.x, to.x - from.x, box.x, box.x + box.width],
    [from.y, to.y - from.y, box.y, box.y + box.height],
  ]) {
    if (delta === 0) { if (start < min || start > max) return false; }
    else {
      const a = (min - start) / delta;
      const b = (max - start) / delta;
      lo = Math.max(lo, Math.min(a, b));
      hi = Math.min(hi, Math.max(a, b));
      if (lo > hi) return false;
    }
  }
  return true;
}

function placeLabels(nodes, links, size, centerId, center) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const boxes = [];
  // Placement must remain stable even when peer reports arrive in a different order.
  const ordered = [...nodes].sort((a, b) => (a.id === b.id ? 0 : a.id === centerId ? -1 : b.id === centerId ? 1
    : (a.ring === 'inner' ? 0 : 1) - (b.ring === 'inner' ? 0 : 1) || a.id.localeCompare(b.id)));
  for (const node of ordered) {
    const lines = labelLines(node.label);
    const width = Math.max(...lines.map((line) => [...line].reduce((sum, char) => sum + (char.codePointAt(0) > 255 ? 14 : /[MW@]/.test(char) ? 11 : /[il., ']/.test(char) ? 4 : 8), 0))) + 8;
    const height = lines.length * 14 + 4;
    // Below, above and beside the dot first; then shifted sideways; then away from the centre, where a
    // ring's labels have the most room.
    const away = Math.atan2(node.y - center, node.x - center);
    const outward = node.id === centerId ? [] : [24, 40].map((distance) => [
      Math.cos(away) * (distance + width / 2) - width / 2, Math.sin(away) * (distance + height / 2) - height / 2,
    ]);
    const candidates = [
      [-width / 2, 27], [-width / 2, -27 - height],
      [28, -height / 2], [-28 - width, -height / 2],
      [-width / 2 - 24, 27], [-width / 2 + 24, 27],
      [-width / 2 - 24, -27 - height], [-width / 2 + 24, -27 - height],
      ...outward,
      [28, -height - 8], [28, 8], [-28 - width, -height - 8], [-28 - width, 8],
    ].map(([dx, dy]) => ({ x: node.x + dx, y: node.y + dy, width, height }));
    const score = (box) => {
      let cost = box.x < 4 || box.y < 4 || box.x + width > size - 4 || box.y + height > size - 4 ? 10000 : 0;
      cost += boxes.filter((other) => overlaps(box, other)).length * 1000;
      cost += nodes.filter((other) => overlaps(box, { x: other.x - 14, y: other.y - 14, width: 28, height: 28 })).length * 1000;
      cost += links.filter((edge) => crossesBox(byId.get(edge.source), byId.get(edge.target), box)).length * 10;
      return cost;
    };
    const best = candidates.reduce((best, next) => score(next) < score(best) ? next : best);
    node.labelBox = best;
    node.labelLines = lines;
    boxes.push(best);
  }
}

const NS = 'http://www.w3.org/2000/svg';
function svg(tag, props = {}, text) {
  const element = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(props)) element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}

/** Accessible, static SVG; no animation loops, workers, sensors, storage or remote requests. */
export function createNetworkGraph(onSelect = () => {}) {
  const element = svg('svg', { viewBox: '0 0 360 360', class: 'network-graph', role: 'group', 'aria-label': 'Party network' });
  let key = '';
  return {
    element,
    update(model, selectedId = null) {
      const nextKey = JSON.stringify([model, selectedId]);
      if (nextKey === key) return;
      key = nextKey;
      const focused = element.contains(document.activeElement) ? document.activeElement?.getAttribute('data-node-id') : null;
      const laid = layoutNetwork(model.nodes, model.links, model.centerId);
      element.setAttribute('viewBox', `0 0 ${laid.size} ${laid.size}`);
      element.setAttribute('width', String(laid.size));
      element.setAttribute('height', String(laid.size));
      const center = laid.size / 2;
      const byId = new Map(laid.nodes.map((node) => [node.id, node]));
      const children = [svg('title', {}, model.label),
        svg('circle', { cx: center, cy: center, r: laid.rings.outer, class: 'graph-ring' }),
        svg('circle', { cx: center, cy: center, r: laid.rings.inner, class: 'graph-ring graph-ring-inner' })];
      for (const link of laid.links) {
        const from = byId.get(link.source);
        const to = byId.get(link.target);
        children.push(svg('line', { x1: from.x, y1: from.y, x2: to.x, y2: to.y, class: `graph-edge graph-edge-${link.kind}` }));
      }
      for (const node of laid.nodes) {
        const group = svg('g', {
          transform: `translate(${node.x} ${node.y})`, class: 'graph-node',
          'data-node-id': node.id, 'data-tone': node.tone ?? 'neutral',
          'data-aggregate': String(node.aggregate === true),
          'data-selected': String(node.id === selectedId),
          role: node.selectable ? 'button' : 'img',
          'aria-label': node.description ?? node.label,
          ...(node.selectable ? { tabindex: 0, 'aria-pressed': String(node.id === selectedId) } : {}),
        });
        const label = svg('text', { x: node.labelBox.x - node.x + node.labelBox.width / 2,
          y: node.labelBox.y - node.y + 13, 'text-anchor': 'middle', class: 'graph-label' });
        node.labelLines.forEach((line, index) => label.append(svg('tspan', {
          x: node.labelBox.x - node.x + node.labelBox.width / 2, dy: index === 0 ? 0 : 14,
        }, line)));
        group.append(svg('title', {}, node.description ?? node.label),
          svg('circle', { r: 23, class: 'graph-hit' }),
          svg('circle', { r: node.id === model.centerId ? 12 : 9, class: 'graph-dot' }),
          label);
        if (node.selectable) {
          group.addEventListener('click', () => onSelect(node.id));
          group.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onSelect(node.id);
            }
          });
        }
        children.push(group);
      }
      element.replaceChildren(...children);
      if (focused) [...element.querySelectorAll('[data-node-id]')].find((node) => node.getAttribute('data-node-id') === focused)?.focus();
    },
  };
}
