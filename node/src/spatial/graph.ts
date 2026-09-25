// Weighted least squares on a graph of differences (docs/PROTOCOL.md §9.4, P2P §46.4): find values x
// minimizing Σ w·(x_a − x_b − target)², per connected component, with fixed nodes, windows, and a
// preference for previous values. Pure and deterministic; values are nanoseconds as floats.

export interface GraphNode {
  /** Value the node must keep (a speaker still inside its transition hold). */
  fixed?: number;
  /** Previous value. The first node with one anchors its component's free common shift. */
  prior?: number;
  /** Feasible window; omitted bounds are unbounded. */
  min?: number;
  max?: number;
}

/** One weighted observation `x_a − x_b ≈ target`. */
export interface GraphRow {
  a: number;
  b: number;
  target: number;
  weight: number;
}

export type ComponentStatus = 'solved' | 'infeasible' | 'isolated';

export interface GraphComponent {
  /** Node indices in input order. */
  nodes: number[];
  status: ComponentStatus;
}

export interface GraphSolution {
  /** Solved values; for isolated nodes the fixed or prior value, otherwise NaN. NaN in infeasible components. */
  values: number[];
  /** Index into `components` for each node. */
  componentOf: number[];
  components: GraphComponent[];
}

export interface GraphSolveOptions {
  /** Stop when ‖residual‖ ≤ relativeTolerance · ‖right-hand side‖. */
  relativeTolerance?: number;
}

const DEFAULT_RELATIVE_TOLERANCE = 1e-10;
/** Rounding noise tolerated outside a window before a node counts as a violator, in nanoseconds. */
const WINDOW_SLACK = 1e-3;

export function solveDifferenceGraph(
  nodes: readonly GraphNode[],
  rows: readonly GraphRow[],
  options: GraphSolveOptions = {},
): GraphSolution {
  const tolerance = options.relativeTolerance ?? DEFAULT_RELATIVE_TOLERANCE;
  const parent = nodes.map((_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!;
      index = parent[index]!;
    }
    return index;
  };
  const usable = rows.filter(
    (row) =>
      row.a !== row.b &&
      row.weight > 0 &&
      Number.isFinite(row.weight) &&
      Number.isFinite(row.target) &&
      nodes[row.a] !== undefined &&
      nodes[row.b] !== undefined,
  );
  const connected = new Array<boolean>(nodes.length).fill(false);
  for (const row of usable) {
    parent[find(row.a)] = find(row.b);
    connected[row.a] = true;
    connected[row.b] = true;
  }

  const groups = new Map<number, number[]>();
  nodes.forEach((_, index) => {
    const root = find(index);
    const group = groups.get(root);
    if (group) {
      group.push(index);
    } else {
      groups.set(root, [index]);
    }
  });
  const rowsByRoot = new Map<number, GraphRow[]>();
  for (const row of usable) {
    const root = find(row.a);
    const list = rowsByRoot.get(root);
    if (list) {
      list.push(row);
    } else {
      rowsByRoot.set(root, [row]);
    }
  }

  const values = new Array<number>(nodes.length).fill(Number.NaN);
  const componentOf = new Array<number>(nodes.length).fill(-1);
  const components: GraphComponent[] = [];
  for (const [root, members] of groups) {
    const componentIndex = components.length;
    for (const member of members) {
      componentOf[member] = componentIndex;
    }
    if (members.length === 1 && !connected[members[0]!]) {
      const node = nodes[members[0]!]!;
      values[members[0]!] = node.fixed ?? node.prior ?? Number.NaN;
      components.push({ nodes: members, status: 'isolated' });
      continue;
    }
    const solved = solveComponent(nodes, members, rowsByRoot.get(root) ?? [], tolerance);
    if (solved) {
      members.forEach((member, local) => {
        values[member] = solved[local]!;
      });
    }
    components.push({ nodes: members, status: solved ? 'solved' : 'infeasible' });
  }
  return { values, componentOf, components };
}

/** Solves one connected component, or returns undefined when no solution fits the windows. */
function solveComponent(
  nodes: readonly GraphNode[],
  members: readonly number[],
  rows: readonly GraphRow[],
  tolerance: number,
): number[] | undefined {
  const local = new Map(members.map((member, index) => [member, index]));
  const localRows = rows.map((row) => ({ ...row, a: local.get(row.a)!, b: local.get(row.b)! }));
  const windows = members.map((member) => ({ min: nodes[member]!.min ?? -Infinity, max: nodes[member]!.max ?? Infinity }));
  const fixed = new Map<number, number>();
  members.forEach((member, index) => {
    const value = nodes[member]!.fixed;
    if (value !== undefined) {
      fixed.set(index, value);
    }
  });
  for (const [index, value] of fixed) {
    if (value < windows[index]!.min || value > windows[index]!.max) {
      return undefined;
    }
  }
  const boundPins = new Map<number, number>();

  for (let attempt = 0; attempt <= members.length; attempt++) {
    const pins = new Map([...fixed, ...boundPins]);
    const shiftFree = pins.size === 0;
    if (shiftFree) {
      pins.set(0, 0);
    }
    const x = conjugateGradient(members.length, localRows, pins, tolerance);
    if (!x) {
      return undefined;
    }
    if (shiftFree) {
      let lo = -Infinity;
      let hi = Infinity;
      x.forEach((value, index) => {
        lo = Math.max(lo, windows[index]!.min - value);
        hi = Math.min(hi, windows[index]!.max - value);
      });
      if (lo <= hi) {
        return x.map((value) => value + chooseShift(nodes, members, x, lo, hi));
      }
    }

    let worst = -1;
    let worstExcess = WINDOW_SLACK;
    x.forEach((value, index) => {
      if (pins.has(index) && !shiftFree) {
        return;
      }
      const excess = Math.max(windows[index]!.min - value, value - windows[index]!.max);
      if (excess > worstExcess) {
        worst = index;
        worstExcess = excess;
      }
    });
    if (worst < 0) {
      return x;
    }
    const window = windows[worst]!;
    boundPins.set(worst, x[worst]! < window.min ? window.min : window.max);
  }
  return undefined;
}

/**
 * Common shift of a component with no fixed node, within [lo, hi]: the one that keeps the first member
 * with a prior at its prior (so one member's change moves no one else), or, without priors, the one
 * that puts the tightest member at its lower bound.
 */
function chooseShift(nodes: readonly GraphNode[], members: readonly number[], x: readonly number[], lo: number, hi: number): number {
  const anchor = members.findIndex((member) => nodes[member]!.prior !== undefined);
  if (anchor >= 0) {
    return Math.min(Math.max(nodes[members[anchor]!]!.prior! - x[anchor]!, lo), hi);
  }
  return Number.isFinite(lo) ? lo : Number.isFinite(hi) ? hi : 0;
}

/**
 * Jacobi-preconditioned conjugate gradient on the weighted Laplacian with `pins` eliminated. The
 * system is symmetric positive definite because the component is connected and has at least one pin.
 */
function conjugateGradient(
  size: number,
  rows: readonly GraphRow[],
  pins: ReadonlyMap<number, number>,
  tolerance: number,
): number[] | undefined {
  const unknown = new Int32Array(size).fill(-1);
  let count = 0;
  for (let index = 0; index < size; index++) {
    if (!pins.has(index)) {
      unknown[index] = count++;
    }
  }
  const result = new Array<number>(size);
  for (const [index, value] of pins) {
    result[index] = value;
  }
  if (count === 0) {
    return result;
  }

  const diagonal = new Float64Array(count);
  const rhs = new Float64Array(count);
  const edgeA: number[] = [];
  const edgeB: number[] = [];
  const edgeWeight: number[] = [];
  for (const row of rows) {
    const ua = unknown[row.a]!;
    const ub = unknown[row.b]!;
    if (ua >= 0) {
      diagonal[ua]! += row.weight;
      rhs[ua]! += row.weight * row.target;
      if (ub < 0) {
        rhs[ua]! += row.weight * pins.get(row.b)!;
      }
    }
    if (ub >= 0) {
      diagonal[ub]! += row.weight;
      rhs[ub]! -= row.weight * row.target;
      if (ua < 0) {
        rhs[ub]! += row.weight * pins.get(row.a)!;
      }
    }
    if (ua >= 0 && ub >= 0) {
      edgeA.push(ua);
      edgeB.push(ub);
      edgeWeight.push(row.weight);
    }
  }

  const multiply = (vector: Float64Array, into: Float64Array): void => {
    for (let i = 0; i < count; i++) {
      into[i] = diagonal[i]! * vector[i]!;
    }
    for (let e = 0; e < edgeWeight.length; e++) {
      const a = edgeA[e]!;
      const b = edgeB[e]!;
      into[a]! -= edgeWeight[e]! * vector[b]!;
      into[b]! -= edgeWeight[e]! * vector[a]!;
    }
  };
  const dot = (u: Float64Array, v: Float64Array): number => {
    let sum = 0;
    for (let i = 0; i < count; i++) {
      sum += u[i]! * v[i]!;
    }
    return sum;
  };

  const x = new Float64Array(count);
  const r = Float64Array.from(rhs);
  const z = new Float64Array(count);
  const p = new Float64Array(count);
  const ap = new Float64Array(count);
  const rhsNorm = Math.sqrt(dot(rhs, rhs));
  let converged = rhsNorm === 0;
  if (!converged) {
    for (let i = 0; i < count; i++) {
      z[i] = r[i]! / diagonal[i]!;
      p[i] = z[i]!;
    }
    let rz = dot(r, z);
    const maxIterations = Math.max(100, 10 * count);
    for (let iteration = 0; iteration < maxIterations; iteration++) {
      multiply(p, ap);
      const alpha = rz / dot(p, ap);
      for (let i = 0; i < count; i++) {
        x[i]! += alpha * p[i]!;
        r[i]! -= alpha * ap[i]!;
      }
      if (Math.sqrt(dot(r, r)) <= tolerance * rhsNorm) {
        converged = true;
        break;
      }
      for (let i = 0; i < count; i++) {
        z[i] = r[i]! / diagonal[i]!;
      }
      const next = dot(r, z);
      const beta = next / rz;
      rz = next;
      for (let i = 0; i < count; i++) {
        p[i] = z[i]! + beta * p[i]!;
      }
    }
  }
  if (!converged) {
    return undefined;
  }
  for (let index = 0; index < size; index++) {
    if (unknown[index]! >= 0) {
      result[index] = x[unknown[index]!]!;
    }
  }
  return result;
}
