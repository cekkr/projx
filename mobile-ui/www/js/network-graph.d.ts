export interface NetworkNode {
  id: string;
  label: string;
  description?: string;
  tone?: 'neutral' | 'live' | 'busy' | 'danger' | 'muted';
  selectable?: boolean;
  ring?: 'inner' | 'outer';
  aggregate?: boolean;
}
export interface NetworkLink { source: string; target: string; kind?: 'connected' | 'reachable' }
export interface NetworkModel { nodes: NetworkNode[]; links: NetworkLink[]; centerId: string; label: string }
export function layoutNetwork(nodes: NetworkNode[], links: NetworkLink[], centerId: string): {
  size: number;
  /** Radii of the guide rings: the inner one widens on a crowded map. */
  rings: { inner: number; outer: number };
  nodes: (NetworkNode & { x: number; y: number; connections: number; labelLines: string[];
    labelBox: { x: number; y: number; width: number; height: number } })[];
  links: NetworkLink[];
};
export function createNetworkGraph(onSelect?: (id: string) => void): {
  element: SVGSVGElement;
  update(model: NetworkModel, selectedId?: string | null): void;
};
