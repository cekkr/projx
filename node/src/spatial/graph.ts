// Weighted least squares on a graph of differences (docs/PROTOCOL.md §9.4, P2P §46.4): find values x
// minimizing Σ w·(x_a − x_b − target)², per connected component, with fixed nodes, windows, and a
// preference for previous values. Pure and deterministic; values are nanoseconds as floats.

export interface GraphNode {
  /** Value the node must keep (a speaker still inside its transition hold). */
  fixed?: number;
  /** Previous value. The first node with one anchors its component's free common shift. */
  prior?: number;
  /**
   * Soft absolute value (a wavefront delay): without a prior in the component, the free common shift
   * puts the `targetWeight`-weighted mean of (value − target) at 0. It never adds a row.
   */
  target?: number;
  targetWeight?: number;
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
  /** Nodes pinned at their window minimum because the least-squares value fell below it. */
  pinnedAtMin: boolean[];
}

export interface GraphSolveOptions {
  /** Stop when ‖residual‖ ≤ relativeTolerance · ‖right-hand side‖. */
  relativeTolerance?: number;
  /**
   * A guess for every node's value (a previous solve of a similar graph), where the conjugate gradient
   * starts; NaN entries start at 0. It changes how fast a solve converges, not what it converges to.
   */
  start?: readonly number[];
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
  const pinnedAtMin = new Array<boolean>(nodes.length).fill(false);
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
    const solved = solveComponent(nodes, members, rowsByRoot.get(root) ?? [], tolerance, options.start && members.map((member) => options.start![member]!));
    if (solved) {
      members.forEach((member, local) => {
        values[member] = solved.values[local]!;
        pinnedAtMin[member] = solved.pinnedAtMin.has(local);
      });
    }
    components.push({ nodes: members, status: solved ? 'solved' : 'infeasible' });
  }
  return { values, componentOf, components, pinnedAtMin };
}

/** A node with nothing but rows: no window, no pin, no prior, no target (a microphone point). */
function unconstrained(node: GraphNode): boolean {
  return node.fixed === undefined && node.prior === undefined && node.target === undefined &&
    !Number.isFinite(node.min ?? -Infinity) && !Number.isFinite(node.max ?? Infinity);
}

/**
 * Solves one connected component, or returns undefined when no solution fits the windows. Unconstrained
 * nodes whose rows all lead to constrained ones (the planner's microphone points) are eliminated exactly
 * first: minimizing over such a node x_p, with rows x_i − x_p ≈ t_i of weight w_i (W = Σ w), leaves
 * rows x_i − x_j ≈ t_i − t_j of weight w_i·w_j / W between its neighbours (a Schur complement), and
 * afterwards x_p = Σ w_i·(x_i − t_i) / W. The windows are then enforced on the far smaller system.
 */
function solveComponent(
  nodes: readonly GraphNode[],
  members: readonly number[],
  rows: readonly GraphRow[],
  tolerance: number,
  start?: readonly number[],
): { values: number[]; pinnedAtMin: Set<number> } | undefined {
  const local = new Map(members.map((member, index) => [member, index]));
  const localRows = rows.map((row) => ({ ...row, a: local.get(row.a)!, b: local.get(row.b)! }));
  const free = members.map((member) => unconstrained(nodes[member]!));
  // Rows of each free node, oriented as x_other − x_node ≈ target.
  const incident = new Map<number, Array<{ other: number; target: number; weight: number }>>();
  for (const row of localRows) {
    if (free[row.b]) incident.set(row.b, [...(incident.get(row.b) ?? []), { other: row.a, target: row.target, weight: row.weight }]);
    if (free[row.a]) incident.set(row.a, [...(incident.get(row.a) ?? []), { other: row.b, target: -row.target, weight: row.weight }]);
  }
  const eliminated = new Set([...incident].filter(([, list]) => list.every((entry) => !free[entry.other])).map(([node]) => node));
  const kept = members.map((_, index) => index).filter((index) => !eliminated.has(index));
  if (eliminated.size === 0 || kept.length === 0) {
    return solveWindows(nodes, members, localRows, tolerance, start);
  }
  const reduced = new Map(kept.map((index, position) => [index, position]));
  // Rows between kept nodes, parallel rows merged (weights add, targets average by weight: exact).
  const merged = new Map<string, GraphRow>();
  const add = (a: number, b: number, target: number, weight: number) => {
    if (a === b || !(weight > 0)) return;
    const [lo, hi, t] = a < b ? [a, b, target] : [b, a, -target];
    const key = `${lo}:${hi}`;
    const current = merged.get(key);
    if (current) {
      const total = current.weight + weight;
      current.target = (current.target * current.weight + t * weight) / total;
      current.weight = total;
    } else {
      merged.set(key, { a: lo, b: hi, target: t, weight });
    }
  };
  for (const row of localRows) {
    if (!eliminated.has(row.a) && !eliminated.has(row.b)) add(reduced.get(row.a)!, reduced.get(row.b)!, row.target, row.weight);
  }
  for (const node of eliminated) {
    const list = incident.get(node)!;
    const total = list.reduce((sum, entry) => sum + entry.weight, 0);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        add(reduced.get(list[i]!.other)!, reduced.get(list[j]!.other)!, list[i]!.target - list[j]!.target, (list[i]!.weight * list[j]!.weight) / total);
      }
    }
  }
  const keptMembers = kept.map((index) => members[index]!);
  const solved = solveWindows(nodes, keptMembers, [...merged.values()], tolerance, start && kept.map((index) => start[index]!));
  if (!solved) return undefined;
  const values = new Array<number>(members.length);
  kept.forEach((index, position) => {
    values[index] = solved.values[position]!;
  });
  for (const node of eliminated) {
    const list = incident.get(node)!;
    const total = list.reduce((sum, entry) => sum + entry.weight, 0);
    values[node] = list.reduce((sum, entry) => sum + entry.weight * (values[entry.other]! - entry.target), 0) / total;
  }
  return { values, pinnedAtMin: new Set([...solved.pinnedAtMin].map((position) => kept[position]!)) };
}

/** The windows on a component's rows (indices local to `members`): pins violators one at a time. */
function solveWindows(
  nodes: readonly GraphNode[],
  members: readonly number[],
  localRows: readonly GraphRow[],
  tolerance: number,
  start?: readonly number[],
): { values: number[]; pinnedAtMin: Set<number> } | undefined {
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
  const lowPins = new Set<number>();
  // Each attempt pins one more violator; the previous solution is a close start for the next (warm
  // start), so a large component with many violators costs a few iterations per pin, not a full solve.
  // A start from another solve may sit at another common shift: move it onto this attempt's anchor (the
  // fixed nodes' mean offset, or member 0 at 0 when nothing is fixed).
  let previous: readonly number[] | undefined;
  if (start) {
    const anchors = fixed.size > 0 ? [...fixed] : [[0, 0] as [number, number]];
    const offsets = anchors.map(([index, value]) => value - start[index]!).filter(Number.isFinite);
    const offset = offsets.length ? offsets.reduce((a, b) => a + b, 0) / offsets.length : 0;
    previous = start.map((value) => value + offset);
  }

  for (let attempt = 0; attempt <= members.length; attempt++) {
    const pins = new Map([...fixed, ...boundPins]);
    const shiftFree = pins.size === 0;
    if (shiftFree) {
      pins.set(0, 0);
    }
    let x = conjugateGradient(members.length, localRows, pins, tolerance, previous);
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
        const shift = chooseShift(nodes, members, x, lo, hi);
        return { values: x.map((value) => value + shift), pinnedAtMin: new Set() };
      }
      // No shift fits every window. Judge violators with the narrowest window satisfied (an
      // undelayable PA), not relative to whichever member happened to be first.
      const shift = narrowestWindowShift(windows, x);
      x = x.map((value) => value + shift);
    }
    previous = x;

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
      return { values: x, pinnedAtMin: lowPins };
    }
    const window = windows[worst]!;
    if (x[worst]! < window.min) {
      boundPins.set(worst, window.min);
      lowPins.add(worst);
    } else {
      boundPins.set(worst, window.max);
    }
  }
  return undefined;
}

/** The shift that puts the member with the narrowest finite window at its minimum (0 if none is finite). */
function narrowestWindowShift(windows: ReadonlyArray<{ min: number; max: number }>, x: readonly number[]): number {
  let narrowest = -1;
  windows.forEach((window, index) => {
    const width = window.max - window.min;
    if (Number.isFinite(width) && (narrowest < 0 || width < windows[narrowest]!.max - windows[narrowest]!.min)) {
      narrowest = index;
    }
  });
  return narrowest < 0 ? 0 : windows[narrowest]!.min - x[narrowest]!;
}

/**
 * Common shift of a component with no fixed node, within [lo, hi]: the one that keeps the first member
 * with a prior at its prior (so one member's change moves no one else); without priors, the one that
 * meets the members' targets on weighted average (the wavefront); otherwise the one that puts the
 * tightest member at its lower bound.
 */
function chooseShift(nodes: readonly GraphNode[], members: readonly number[], x: readonly number[], lo: number, hi: number): number {
  const clamp = (shift: number) => Math.min(Math.max(shift, lo), hi);
  const anchor = members.findIndex((member) => nodes[member]!.prior !== undefined);
  if (anchor >= 0) {
    return clamp(nodes[members[anchor]!]!.prior! - x[anchor]!);
  }
  let weight = 0;
  let sum = 0;
  members.forEach((member, index) => {
    const node = nodes[member]!;
    const w = node.targetWeight ?? 1;
    if (node.target !== undefined && w > 0 && Number.isFinite(w)) {
      weight += w;
      sum += w * (node.target - x[index]!);
    }
  });
  if (weight > 0) {
    return clamp(sum / weight);
  }
  return Number.isFinite(lo) ? lo : Number.isFinite(hi) ? hi : 0;
}

/**
 * Jacobi-preconditioned conjugate gradient on the weighted Laplacian with `pins` eliminated. The
 * system is symmetric positive definite because the component is connected and has at least one pin.
 * `start` (values for every node) is the initial guess for the unknowns; the stopping rule is the same
 * with or without it (‖residual‖ ≤ tolerance · ‖right-hand side‖).
 */
function conjugateGradient(
  size: number,
  rows: readonly GraphRow[],
  pins: ReadonlyMap<number, number>,
  tolerance: number,
  start?: readonly number[],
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
  if (start && rhsNorm > 0) {
    for (let index = 0; index < size; index++) {
      const u = unknown[index]!;
      if (u >= 0 && Number.isFinite(start[index]!)) x[u] = start[index]!;
    }
    multiply(x, ap);
    for (let i = 0; i < count; i++) r[i]! -= ap[i]!;
  }
  let converged = rhsNorm === 0 || Math.sqrt(dot(r, r)) <= tolerance * rhsNorm;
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
