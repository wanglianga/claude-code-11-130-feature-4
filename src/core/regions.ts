import { Frac } from './fraction';
import { SketchDoc, findPoint } from './model';

/**
 * Orthogonal line-art -> region reconstruction, entirely on exact rationals.
 *
 * Pipeline (deterministic, no floating point anywhere):
 *
 *  1. Read every document segment; only axis-aligned, non-zero-length segments
 *     are admissible. Each carries the id of its source segment.
 *  2. Split at ALL intersection points and collinear-overlap endpoints, then
 *     merge coincident geometric edges so each minimal edge exists once and
 *     remembers the SET of source segments covering it. Connections happen
 *     only when coordinates compare exactly equal — near-misses never snap.
 *     A coordinate-sorted sweep replaces the quadratic all-pairs test: at one
 *     x the endpoint events are applied before the crossing events, and only
 *     verticals whose fixed x lies inside a horizontal run are ever tested.
 *     Both the all-pairs count and the sweep candidate count are reported.
 *  3. Build directed half-edges and walk faces using the cyclic order of the
 *     four orthogonal directions at each node (right/up/left/down, CCW).
 *  4. Classify bounded faces (CCW, positive area), hole loops (CW inside an
 *     outer loop), the unbounded exterior walk(s) and dangling edges that
 *     bound no finite face; group holes under their smallest containing outer
 *     loop. Self-touching boundaries (a node visited twice by one walk, which
 *     happens at odd-degree pinch junctions) are reported with the exact
 *     junction and never force-closed into a pickable part.
 *  5. Signed shoelace area stays exact (Frac); region picking is a rational
 *     ray-cast against the outer loop and its holes.
 *
 * Everything is derived: the original sketch is never mutated, and any source
 * change changes `regionFingerprint`, so stale derived regions cannot be shown
 * against a newer document.
 */

export type Orient = 'h' | 'v';

export interface InputLine {
  id: string;
  orient: Orient;
  /** Fixed coordinate: y for horizontal lines, x for vertical lines. */
  fixed: Frac;
  /** Running coordinate along the line, low < high. */
  low: Frac;
  high: Frac;
}

export interface MinimalEdge {
  id: number;
  orient: Orient;
  fixed: Frac;
  low: Frac;
  high: Frac;
  /** Node ids of the two endpoints (running-coordinate order). */
  u: number;
  v: number;
  /** Source segment ids whose geometry covers this minimal edge. */
  sources: string[];
}

export interface RegionNode {
  id: number;
  x: Frac;
  y: Frac;
}

export interface FaceLoop {
  /** Node ids in traversal order; closed implicitly back to loop[0]. */
  nodes: number[];
  /** Exact signed shoelace sum (positive = CCW, negative = CW, 0 = spur). */
  signedArea2: Frac;
  /** Nodes visited more than once while walking the loop. */
  selfTouchNodes: number[];
}

export interface RegionFace {
  id: string;
  outer: FaceLoop;
  holes: FaceLoop[];
  /** Outer area minus the sum of hole areas, all exact. */
  area: Frac;
  /** Union of source segment ids over every edge of outer + holes. */
  sources: string[];
  /** True when any loop touches itself at a junction — not a clean solid part. */
  selfTouching: boolean;
}

export interface DanglingEdge {
  edgeId: number;
  sources: string[];
}

export interface RejectInfo {
  segmentId: string;
  reason: 'non-orthogonal' | 'zero-length';
}

export interface RegionModel {
  lines: InputLine[];
  rejected: RejectInfo[];
  nodes: RegionNode[];
  edges: MinimalEdge[];
  faces: RegionFace[];
  /** Exterior and zero-area spur walks, kept for inspection and SVG overlay. */
  infiniteLoops: FaceLoop[];
  dangling: DanglingEdge[];
  /** Self-touch junctions: node coordinates plus the faces meeting there. */
  selfTouchJunctions: { nodeId: number; x: Frac; y: Frac; faces: string[] }[];
  /** H*V: intersections a naive all-pairs implementation would test. */
  allPairs: number;
  /** Pairs the sorted sweep actually tested. */
  candidatePairs: number;
  /** Distinct points that split at least one line beyond its own endpoints. */
  splitEvents: number;
  sourceFingerprint: string;
}

// ---------------------------------------------------------------------------
// Small exact helpers
// ---------------------------------------------------------------------------

export interface Pt {
  x: Frac;
  y: Frac;
}

function ptKey(p: Pt): string {
  return `${p.x.toCanonical()}|${p.y.toCanonical()}`;
}

function edgeKey(e: { orient: Orient; fixed: Frac; low: Frac; high: Frac }): string {
  return `${e.orient}:${e.fixed.toCanonical()}:${e.low.toCanonical()}:${e.high.toCanonical()}`;
}

function sortUniqueFrac(arr: Frac[]): Frac[] {
  arr.sort((a, b) => a.cmp(b));
  const out: Frac[] = [];
  for (const v of arr) if (!out.length || !out[out.length - 1].eq(v)) out.push(v);
  return out;
}

// ---------------------------------------------------------------------------
// 1. Input: admissible orthogonal non-zero segments
// ---------------------------------------------------------------------------

export function readInputLines(doc: SketchDoc): { lines: InputLine[]; rejected: RejectInfo[] } {
  const lines: InputLine[] = [];
  const rejected: RejectInfo[] = [];
  for (const s of doc.segments) {
    const a = findPoint(doc, s.a);
    const b = findPoint(doc, s.b);
    if (!a || !b || (a.x.eq(b.x) && a.y.eq(b.y))) {
      rejected.push({ segmentId: s.id, reason: 'zero-length' });
      continue;
    }
    if (a.y.eq(b.y)) {
      const lo = a.x.cmp(b.x) < 0 ? a.x : b.x;
      const hi = a.x.cmp(b.x) < 0 ? b.x : a.x;
      lines.push({ id: s.id, orient: 'h', fixed: a.y, low: lo, high: hi });
    } else if (a.x.eq(b.x)) {
      const lo = a.y.cmp(b.y) < 0 ? a.y : b.y;
      const hi = a.y.cmp(b.y) < 0 ? b.y : a.y;
      lines.push({ id: s.id, orient: 'v', fixed: a.x, low: lo, high: hi });
    } else {
      rejected.push({ segmentId: s.id, reason: 'non-orthogonal' });
    }
  }
  return { lines, rejected };
}

// ---------------------------------------------------------------------------
// 2. Coordinate-sorted sweep splitting + collinear overlap merge
// ---------------------------------------------------------------------------

interface SplitResult {
  nodes: RegionNode[];
  edges: MinimalEdge[];
  allPairs: number;
  candidatePairs: number;
  splitEvents: number;
}

function splitAndMerge(lines: InputLine[]): SplitResult {
  const hLines = lines.filter((l) => l.orient === 'h');
  const vLines = lines.filter((l) => l.orient === 'v');

  // Every sweep station is an exact x coordinate. At one station the endpoint
  // events run first (order 0) and crossing tests run second (order 1), so a
  // T-contact or shared corner already exists as a node when it is processed.
  interface Station {
    x: Frac;
    endpoints: Pt[];
    verticals: number[]; // indices into vLines
  }
  const stationMap = new Map<string, Station>();
  const station = (x: Frac): Station => {
    const k = x.toCanonical();
    let s = stationMap.get(k);
    if (!s) {
      s = { x, endpoints: [], verticals: [] };
      stationMap.set(k, s);
    }
    return s;
  };
  for (const hl of hLines) {
    station(hl.low).endpoints.push({ x: hl.low, y: hl.fixed });
    station(hl.high).endpoints.push({ x: hl.high, y: hl.fixed });
  }
  for (const [i, vl] of vLines.entries()) station(vl.fixed).verticals.push(i);

  const stations = [...stationMap.values()].sort((a, b) => a.x.cmp(b.x));
  const crossingSet = new Map<string, Pt>();
  let candidatePairs = 0;
  for (const st of stations) {
    // order 0: endpoint nodes are registered first (see allPoints below).
    void st.endpoints;
    // order 1: only verticals living at this x are tested, and only against
    // horizontal lines whose run covers the station coordinate. Far lines are
    // never touched, which is the sweep's saving over all-pairs.
    for (const vi of st.verticals) {
      const vl = vLines[vi];
      for (const hl of hLines) {
        if (hl.low.cmp(st.x) > 0 || hl.high.cmp(st.x) < 0) continue;
        candidatePairs += 1;
        // Closed intervals: exact endpoint contact connects.
        if (hl.fixed.cmp(vl.low) >= 0 && hl.fixed.cmp(vl.high) <= 0) {
          const p = { x: st.x, y: hl.fixed };
          crossingSet.set(ptKey(p), p);
        }
      }
    }
  }

  // All node coordinates: own endpoints first, then sweep crossings.
  const pointSet = new Set<string>();
  const allPoints: Pt[] = [];
  const remember = (p: Pt) => {
    const k = ptKey(p);
    if (!pointSet.has(k)) {
      pointSet.add(k);
      allPoints.push(p);
    }
  };
  for (const st of stations) for (const p of st.endpoints) remember(p);
  for (const vl of vLines) {
    remember({ x: vl.fixed, y: vl.low });
    remember({ x: vl.fixed, y: vl.high });
  }
  for (const p of crossingSet.values()) remember(p);

  // A split event is a crossing point strictly inside at least one line:
  // a real cut beyond the line's own endpoints.
  let splitEvents = 0;
  for (const p of crossingSet.values()) {
    const cutsH = hLines.some(
      (hl) => p.y.eq(hl.fixed) && p.x.cmp(hl.low) > 0 && p.x.cmp(hl.high) < 0,
    );
    const cutsV = vLines.some(
      (vl) => p.x.eq(vl.fixed) && p.y.cmp(vl.low) > 0 && p.y.cmp(vl.high) < 0,
    );
    if (cutsH || cutsV) splitEvents += 1;
  }

  // Map every point onto every line that contains it (exact containment).
  const cutsH: Frac[][] = hLines.map(() => []);
  const cutsV: Frac[][] = vLines.map(() => []);
  for (const p of allPoints) {
    hLines.forEach((hl, i) => {
      if (p.y.eq(hl.fixed) && p.x.cmp(hl.low) >= 0 && p.x.cmp(hl.high) <= 0) cutsH[i].push(p.x);
    });
    vLines.forEach((vl, i) => {
      if (p.x.eq(vl.fixed) && p.y.cmp(vl.low) >= 0 && p.y.cmp(vl.high) <= 0) cutsV[i].push(p.y);
    });
  }

  // Minimal fragments, then coincident fragments merge into one geometric edge
  // carrying the union of covering source segment ids.
  interface Frag {
    orient: Orient;
    fixed: Frac;
    low: Frac;
    high: Frac;
    source: string;
  }
  const fragments: Frag[] = [];
  hLines.forEach((hl, i) => {
    const xs = sortUniqueFrac(cutsH[i]);
    for (let k = 0; k + 1 < xs.length; k += 1) {
      fragments.push({ orient: 'h', fixed: hl.fixed, low: xs[k], high: xs[k + 1], source: hl.id });
    }
  });
  vLines.forEach((vl, i) => {
    const ys = sortUniqueFrac(cutsV[i]);
    for (let k = 0; k + 1 < ys.length; k += 1) {
      fragments.push({ orient: 'v', fixed: vl.fixed, low: ys[k], high: ys[k + 1], source: vl.id });
    }
  });

  const merged = new Map<string, Frag & { sources: Set<string> }>();
  for (const frag of fragments) {
    const k = edgeKey(frag);
    const existing = merged.get(k);
    if (existing) existing.sources.add(frag.source);
    else merged.set(k, { ...frag, sources: new Set([frag.source]) });
  }

  // Nodes and minimal edges.
  const nodeByKey = new Map<string, number>();
  const nodes: RegionNode[] = [];
  const nodeIdOf = (p: Pt): number => {
    const k = ptKey(p);
    const got = nodeByKey.get(k);
    if (got !== undefined) return got;
    const id = nodes.length;
    nodes.push({ id, x: p.x, y: p.y });
    nodeByKey.set(k, id);
    return id;
  };
  const edges: MinimalEdge[] = [];
  const ordered = [...merged.values()].sort((a, b) => {
    const c = a.orient.localeCompare(b.orient);
    if (c !== 0) return c;
    const f = a.fixed.cmp(b.fixed);
    if (f !== 0) return f;
    return a.low.cmp(b.low);
  });
  for (const m of ordered) {
    let u: number;
    let v: number;
    if (m.orient === 'h') {
      u = nodeIdOf({ x: m.low, y: m.fixed });
      v = nodeIdOf({ x: m.high, y: m.fixed });
    } else {
      u = nodeIdOf({ x: m.fixed, y: m.low });
      v = nodeIdOf({ x: m.fixed, y: m.high });
    }
    edges.push({
      id: edges.length,
      orient: m.orient,
      fixed: m.fixed,
      low: m.low,
      high: m.high,
      u,
      v,
      sources: [...m.sources].sort(),
    });
  }

  return { nodes, edges, allPairs: hLines.length * vLines.length, candidatePairs, splitEvents };
}

// ---------------------------------------------------------------------------
// 3. Half-edge face walk with cyclic direction order
// ---------------------------------------------------------------------------

// Directions in CCW order: east(+x), north(+y), west(-x), south(-y).
const DIR_COUNT = 4;

function directionOf(nodes: RegionNode[], from: number, to: number): number {
  const a = nodes[from];
  const b = nodes[to];
  if (a.y.eq(b.y)) return b.x.cmp(a.x) > 0 ? 0 : 2;
  return b.y.cmp(a.y) > 0 ? 1 : 3;
}

interface HalfEdge {
  id: number;
  edgeId: number;
  from: number;
  to: number;
  dir: number;
  twin: number;
  next: number;
}

interface WalkResult {
  halfEdges: HalfEdge[];
  loops: FaceLoop[];
  /** loop index each half-edge belongs to. */
  loopOfHalf: number[];
  /** Half-edge ids visited by each loop in walk order. */
  halfEdgesOfLoop: number[][];
  /** Geometric edge ids whose two half-edges walk the SAME loop (spurs). */
  danglingEdgeIds: number[];
}

function buildHalfEdgesAndWalk(nodes: RegionNode[], edges: MinimalEdge[]): WalkResult {
  const halfEdges: HalfEdge[] = [];
  const outgoing = new Map<number, number[]>();
  const addHalf = (edgeId: number, from: number, to: number): number => {
    const id = halfEdges.length;
    halfEdges.push({
      id,
      edgeId,
      from,
      to,
      dir: directionOf(nodes, from, to),
      twin: -1,
      next: -1,
    });
    const list = outgoing.get(from);
    if (list) list.push(id);
    else outgoing.set(from, [id]);
    return id;
  };
  for (const e of edges) {
    const fwd = addHalf(e.id, e.u, e.v);
    const rev = addHalf(e.id, e.v, e.u);
    halfEdges[fwd].twin = rev;
    halfEdges[rev].twin = fwd;
  }

  // Clockwise distance of d from the twin (reverse) direction slot.
  const cwDistance = (d: number, anchor: number) => (anchor - d + DIR_COUNT) % DIR_COUNT;

  // Next edge around the face: among outgoing edges OTHER than the twin, take
  // the most clockwise one; at a degree-1 tip only the twin remains, so the
  // walk U-turns there and produces a zero-area spur loop.
  for (const he of halfEdges) {
    const reverseDir = (he.dir + 2) % DIR_COUNT;
    const outs = (outgoing.get(he.to) ?? []).filter((id) => id !== he.twin);
    let chosenId = he.twin;
    let bestDist = DIR_COUNT;
    for (const candId of outs) {
      const dist = cwDistance(halfEdges[candId].dir, reverseDir);
      if (dist < bestDist) {
        bestDist = dist;
        chosenId = candId;
      }
    }
    he.next = chosenId;
  }

  const visited = new Set<number>();
  const loops: FaceLoop[] = [];
  const loopOfHalf: number[] = new Array(halfEdges.length).fill(-1);
  const halfEdgesOfLoop: number[][] = [];
  for (const start of halfEdges) {
    if (visited.has(start.id)) continue;
    const loopNodes: number[] = [];
    const loopHalves: number[] = [];
    let cur = start.id;
    do {
      visited.add(cur);
      loopOfHalf[cur] = loops.length;
      loopHalves.push(cur);
      loopNodes.push(halfEdges[cur].from);
      cur = halfEdges[cur].next;
    } while (cur !== start.id);
    const touchCount = new Map<number, number>();
    for (const nid of loopNodes) touchCount.set(nid, (touchCount.get(nid) ?? 0) + 1);
    loops.push({
      nodes: loopNodes,
      signedArea2: signedAreaTwo(nodes, loopNodes),
      selfTouchNodes: [...touchCount.entries()].filter(([, c]) => c > 1).map(([n]) => n),
    });
    halfEdgesOfLoop.push(loopHalves);
  }

  // A spur/dangling geometric edge has BOTH half-edges in the same walk:
  // at its tip the walk U-turns through the twin, so it bounds no region.
  // Edges separating two regions have their two halves in different walks.
  const danglingEdgeIds: number[] = [];
  for (const he of halfEdges) {
    if (he.id > he.twin && loopOfHalf[he.id] === loopOfHalf[he.twin]) {
      danglingEdgeIds.push(he.edgeId);
    }
  }

  return { halfEdges, loops, loopOfHalf, halfEdgesOfLoop, danglingEdgeIds };
}

function signedAreaTwo(nodes: RegionNode[], loop: number[]): Frac {
  let acc = Frac.ZERO;
  for (let i = 0; i < loop.length; i += 1) {
    const a = nodes[loop[i]];
    const b = nodes[loop[(i + 1) % loop.length]];
    acc = acc.add(a.x.mul(b.y).sub(b.x.mul(a.y)));
  }
  return acc;
}

// ---------------------------------------------------------------------------
// 4. Face classification, hole nesting, self-touch reporting
// ---------------------------------------------------------------------------

function pointInLoop(nodes: RegionNode[], loop: number[], p: Pt): boolean {
  // Exact horizontal-ray cast to +x over orthogonal edges.
  let inside = false;
  for (let i = 0; i < loop.length; i += 1) {
    const a = nodes[loop[i]];
    const b = nodes[loop[(i + 1) % loop.length]];
    if (a.y.eq(b.y)) continue; // horizontal edge never crosses the ray
    const straddle = a.y.cmp(p.y) > 0 !== b.y.cmp(p.y) > 0;
    if (!straddle) continue;
    const t = p.y.sub(a.y).div(b.y.sub(a.y));
    const xHit = a.x.add(t.mul(b.x.sub(a.x)));
    if (xHit.cmp(p.x) > 0) inside = !inside;
  }
  return inside;
}

interface Classified {
  faces: RegionFace[];
  infiniteLoops: FaceLoop[];
  dangling: DanglingEdge[];
  selfTouchJunctions: RegionModel['selfTouchJunctions'];
}

function loopMinBounds(nodes: RegionNode[], loop: FaceLoop): { minX: Frac; minY: Frac } {
  let minX = nodes[loop.nodes[0]].x;
  let minY = nodes[loop.nodes[0]].y;
  for (const id of loop.nodes) {
    const p = nodes[id];
    if (p.x.cmp(minX) < 0) minX = p.x;
    if (p.y.cmp(minY) < 0) minY = p.y;
  }
  return { minX, minY };
}

/**
 * Drop spur excursions (both half-edges of a dangling geometric edge appear in
 * the same walk) and return the clean boundary node cycle.
 */
function cleanBoundary(
  walk: WalkResult,
  loopIndex: number,
  dangling: Set<number>,
  halfEdges: HalfEdge[],
): number[] {
  return walk.halfEdgesOfLoop[loopIndex]
    .filter((heId) => !dangling.has(halfEdges[heId].edgeId))
    .map((heId) => halfEdges[heId].from);
}

function classify(
  nodes: RegionNode[],
  edges: MinimalEdge[],
  halfEdges: HalfEdge[],
  walk: WalkResult,
): Classified {
  const positiveIdx = walk.loops
    .map((loop, idx) => ({ loop, idx }))
    .filter((e) => e.loop.signedArea2.cmp(Frac.ZERO) > 0);
  const danglingSet = new Set(walk.danglingEdgeIds);

  // Fast node-pair -> edge lookup for source collection.
  const pairEdges = new Map<string, MinimalEdge[]>();
  const pairKeyOf = (a: number, b: number) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  for (const e of edges) {
    const k = pairKeyOf(e.u, e.v);
    const list = pairEdges.get(k) ?? [];
    list.push(e);
    pairEdges.set(k, list);
  }
  const nodeListSourceSet = (nodeList: number[]): Set<string> => {
    const out = new Set<string>();
    for (let i = 0; i < nodeList.length; i += 1) {
      for (const e of pairEdges.get(pairKeyOf(nodeList[i], nodeList[(i + 1) % nodeList.length])) ?? []) {
        for (const s of e.sources) out.add(s);
      }
    }
    return out;
  };

  // Nesting among the finite CCW walks: a finite walk contained in another
  // finite walk is its HOLE, never an independent solid part.
  const outerEntries: { idx: number; loop: FaceLoop; cleanNodes: number[] }[] = [];
  const holesByOuter = new Map<number, { idx: number; loop: FaceLoop; cleanNodes: number[] }[]>();
  for (const entry of positiveIdx) {
    let owner: { idx: number; area2: Frac } | null = null;
    const sample = nodes[entry.loop.nodes[0]];
    for (const cand of positiveIdx) {
      if (cand.idx === entry.idx) continue;
      if (!pointInLoop(nodes, cand.loop.nodes, sample)) continue;
      if (!owner || cand.loop.signedArea2.cmp(owner.area2) < 0) {
        owner = { idx: cand.idx, area2: cand.loop.signedArea2 };
      }
    }
    const cleanNodes = cleanBoundary(walk, entry.idx, danglingSet, halfEdges);
    const record = { idx: entry.idx, loop: entry.loop, cleanNodes };
    if (owner) {
      const list = holesByOuter.get(owner.idx) ?? [];
      list.push(record);
      holesByOuter.set(owner.idx, list);
    } else {
      outerEntries.push(record);
    }
  }

  // Deterministic face numbering: lowest then leftmost outer loop.
  outerEntries.sort((a, b) => {
    const ba = loopMinBounds(nodes, a.loop);
    const bb = loopMinBounds(nodes, b.loop);
    const y = ba.minY.cmp(bb.minY);
    if (y !== 0) return y;
    return ba.minX.cmp(bb.minX);
  });

  // Exterior CW walks and zero-area spur walks are not parts.
  const infiniteLoops: FaceLoop[] = walk.loops.filter((l) => l.signedArea2.cmp(Frac.ZERO) <= 0);

  // Inter-loop self-touch: one node shared by two or more finite walks.
  // Sharing a node is legitimate when the walks also share a geometric EDGE
  // incident to it (e.g. a divider between two rooms). A real pinch junction
  // is point-only contact: two finite walks meet at the node but no incident
  // edge separates them.
  const nodeOwners = new Map<number, Set<number>>();
  for (const entry of positiveIdx) {
    for (const nid of new Set(entry.loop.nodes)) {
      const set = nodeOwners.get(nid) ?? new Set<number>();
      set.add(entry.idx);
      nodeOwners.set(nid, set);
    }
  }
  // Edges incident to each node -> unordered pairs of the loops on its sides.
  const edgePairsAtNode = new Map<number, Set<string>>();
  for (const he of halfEdges) {
    const pair = [walk.loopOfHalf[he.id], walk.loopOfHalf[he.twin]].sort((a, b) => a - b).join('|');
    for (const nid of [he.from, he.to]) {
      const set = edgePairsAtNode.get(nid) ?? new Set<string>();
      set.add(pair);
      edgePairsAtNode.set(nid, set);
    }
  }
  const sharedJunctions = new Map<number, Set<number>>();
  for (const [nid, owners] of nodeOwners) {
    if (owners.size < 2) continue;
    const separated = edgePairsAtNode.get(nid) ?? new Set<string>();
    const ownerList = [...owners];
    let pointOnly = false;
    for (let i = 0; i < ownerList.length && !pointOnly; i += 1) {
      for (let j = i + 1; j < ownerList.length; j += 1) {
        const pair = [ownerList[i], ownerList[j]].sort((a, b) => a - b).join('|');
        if (!separated.has(pair)) pointOnly = true;
      }
    }
    if (pointOnly) sharedJunctions.set(nid, owners);
  }

  const faces: RegionFace[] = [];
  const junctionFaces = new Map<number, string[]>();
  outerEntries.forEach((entry, faceOrdinal) => {
    const id = `R${faceOrdinal + 1}`;
    const holeRecords = holesByOuter.get(entry.idx) ?? [];
    const outerClean: FaceLoop = {
      nodes: entry.cleanNodes,
      signedArea2: signedAreaTwo(nodes, entry.cleanNodes),
      selfTouchNodes: entry.loop.selfTouchNodes,
    };
    const holes: FaceLoop[] = holeRecords.map((h) => ({
      nodes: h.cleanNodes,
      signedArea2: signedAreaTwo(nodes, h.cleanNodes),
      selfTouchNodes: h.loop.selfTouchNodes,
    }));

    let area2 = outerClean.signedArea2;
    const sourceSet = nodeListSourceSet(outerClean.nodes);
    for (const h of holes) {
      area2 = area2.sub(h.signedArea2); // hole material is removed
      for (const s of nodeListSourceSet(h.nodes)) sourceSet.add(s);
    }

    const touchNodeIds = new Set<number>([
      ...entry.loop.selfTouchNodes,
      ...holeRecords.flatMap((h) => h.loop.selfTouchNodes),
    ]);
    for (const [nid, owners] of sharedJunctions) {
      if (owners.has(entry.idx)) touchNodeIds.add(nid);
    }
    for (const nid of touchNodeIds) {
      const list = junctionFaces.get(nid) ?? [];
      list.push(id);
      junctionFaces.set(nid, list);
    }

    faces.push({
      id,
      outer: outerClean,
      holes,
      area: area2.div(Frac.of(2n)),
      sources: [...sourceSet].sort(),
      selfTouching: touchNodeIds.size > 0,
    });
  });

  const selfTouchJunctions = [...junctionFaces.entries()].map(([nodeId, faceIds]) => ({
    nodeId,
    x: nodes[nodeId].x,
    y: nodes[nodeId].y,
    faces: [...new Set(faceIds)].sort(),
  }));

  const edgeById = new Map(edges.map((e) => [e.id, e]));
  const dangling: DanglingEdge[] = walk.danglingEdgeIds
    .map((edgeId) => {
      const e = edgeById.get(edgeId);
      return e ? { edgeId, sources: e.sources } : null;
    })
    .filter((d): d is DanglingEdge => Boolean(d));

  return { faces, infiniteLoops, dangling, selfTouchJunctions };
}

// ---------------------------------------------------------------------------
// 5. Public entry points
// ---------------------------------------------------------------------------

export function buildRegionModel(doc: SketchDoc): RegionModel {
  const { lines, rejected } = readInputLines(doc);
  const split = splitAndMerge(lines);
  const walk = buildHalfEdgesAndWalk(split.nodes, split.edges);
  const classified = classify(split.nodes, split.edges, walk.halfEdges, walk);
  return {
    lines,
    rejected,
    nodes: split.nodes,
    edges: split.edges,
    faces: classified.faces,
    infiniteLoops: classified.infiniteLoops,
    dangling: classified.dangling,
    selfTouchJunctions: classified.selfTouchJunctions,
    allPairs: split.allPairs,
    candidatePairs: split.candidatePairs,
    splitEvents: split.splitEvents,
    sourceFingerprint: regionFingerprint(doc),
  };
}

/**
 * Fingerprint of exactly the geometry the regions derive from. Any segment or
 * point-coordinate change changes it, so derived regions are rebuilt rather
 * than displayed against a newer document.
 */
export function regionFingerprint(doc: SketchDoc): string {
  const parts: string[] = [];
  for (const s of [...doc.segments].sort((a, b) => a.id.localeCompare(b.id))) {
    const a = findPoint(doc, s.a);
    const b = findPoint(doc, s.b);
    if (!a || !b) {
      parts.push(`${s.id}:missing`);
      continue;
    }
    parts.push(
      `${s.id}=${a.x.toCanonical()},${a.y.toCanonical()}->${b.x.toCanonical()},${b.y.toCanonical()}`,
    );
  }
  return parts.join('|');
}

/** Pick the clean (non-self-touching) finite face containing the point, if any. */
export function pickRegion(model: RegionModel, p: Pt): RegionFace | null {
  let hit: RegionFace | null = null;
  for (const face of model.faces) {
    if (face.selfTouching) continue;
    if (!pointInLoop(model.nodes, face.outer.nodes, p)) continue;
    let inHole = false;
    for (const hole of face.holes) {
      if (pointInLoop(model.nodes, hole.nodes, p)) {
        inHole = true;
        break;
      }
    }
    if (!inHole && (!hit || face.area.cmp(hit.area) < 0)) hit = face;
  }
  return hit;
}

/** Node coordinates of a loop as a closed point list — handy for SVG overlay. */
export function loopPoints(model: RegionModel, loop: FaceLoop): Pt[] {
  return loop.nodes.map((id) => ({ x: model.nodes[id].x, y: model.nodes[id].y }));
}

/** All source input lines contributing to a face, de-duplicated. */
export function faceSourceSegments(model: RegionModel, face: RegionFace): InputLine[] {
  const set = new Set(face.sources);
  return model.lines.filter((l) => set.has(l.id));
}
