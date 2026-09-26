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
  // Expand the canvas rather than dropping peers. Each additional ring has room for its labels.
  const rings = [];
  for (let offset = 0, radius = 116; offset < outer.length; radius += 100) {
    const capacity = Math.max(8, Math.floor(2 * Math.PI * radius / 100));
    const ids = outer.slice(offset, offset + capacity);
    rings.push({ ids, radius });
    offset += ids.length;
  }
  const size = Math.max(360, 2 * ((rings.at(-1)?.radius ?? 116) + 64));
  const center = size / 2;
  const positions = new Map([[centerId, { x: center, y: center }]]);
  for (const { ids, radius } of [{ ids: inner, radius: 64 }, ...rings]) {
    ids.forEach((id, index) => {
      const angle = -Math.PI / 2 + index * 2 * Math.PI / ids.length;
      positions.set(id, { x: center + radius * Math.cos(angle), y: center + radius * Math.sin(angle) });
    });
  }
  return {
    size,
    nodes: [...unique.values()].map((node) => ({ ...node, ...positions.get(node.id), connections: graph.getNeighbors(node.id).length })),
    links: graph.edges.map(({ u, v }) => ({
      source: u, target: v,
      kind: links.find((link) => link.source === u && link.target === v)?.kind ?? 'connected',
    })),
  };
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
        svg('circle', { cx: center, cy: center, r: 116, class: 'graph-ring' }),
        svg('circle', { cx: center, cy: center, r: 64, class: 'graph-ring graph-ring-inner' })];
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
        group.append(svg('title', {}, node.description ?? node.label),
          svg('circle', { r: 23, class: 'graph-hit' }),
          svg('circle', { r: node.id === model.centerId ? 12 : 9, class: 'graph-dot' }),
          svg('text', { y: 35, 'text-anchor': 'middle', class: 'graph-label' }, node.label.length > 17 ? `${node.label.slice(0, 16)}…` : node.label));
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
