import { f } from './fraction';
import { SketchDoc, emptyDoc, nowIso } from './model';

/**
 * Region-focused demo documents. They are ordinary SketchDocs built only from
 * orthogonal, non-zero segments; the region engine derives everything from
 * exact coordinate equality, so two endpoints sharing a coordinate connect
 * even when they come from different drawn segments.
 */

export type Coord = string;
export type SegSpec = { id: string; a: [Coord, Coord]; b: [Coord, Coord] };

/** Build a doc from segment specs, merging endpoints with identical coordinates. */
export function docFromSegments(name: string, specs: SegSpec[]): SketchDoc {
  const base = emptyDoc(name);
  const pointAt = new Map<string, { id: string; name: string; x: ReturnType<typeof f>; y: ReturnType<typeof f> }>();
  const pointList: { id: string; name: string; x: ReturnType<typeof f>; y: ReturnType<typeof f> }[] = [];
  const ensure = (x: Coord, y: Coord) => {
    const key = `${x}|${y}`;
    let rec = pointAt.get(key);
    if (!rec) {
      const id = `P${pointList.length + 1}`;
      rec = { id, name: id, x: f(x), y: f(y) };
      pointAt.set(key, rec);
      pointList.push(rec);
    }
    return rec.id;
  };
  const segments = specs.map((s) => ({ id: s.id, a: ensure(s.a[0], s.a[1]), b: ensure(s.b[0], s.b[1]) }));
  return {
    ...base,
    name,
    points: pointList,
    segments,
    nextPoint: pointList.length + 1,
    nextSegment: specs.length + 1,
    updatedAt: nowIso(),
  };
}

/** The four sides of an axis-aligned rectangle. */
function rectSides(prefix: string, x0: string, y0: string, x1: string, y1: string): SegSpec[] {
  return [
    { id: `${prefix}B`, a: [x0, y0], b: [x1, y0] },
    { id: `${prefix}R`, a: [x1, y0], b: [x1, y1] },
    { id: `${prefix}T`, a: [x1, y1], b: [x0, y1] },
    { id: `${prefix}L`, a: [x0, y1], b: [x0, y0] },
  ];
}

/** 4x3 rectangle with a full-height vertical divider at x=2 (two area-6 rooms). */
export function buildSplitRectangleDoc(): SketchDoc {
  return docFromSegments('4×3 贯穿竖线', [
    ...rectSides('S', '0', '0', '4', '3'),
    { id: 'DV', a: ['2', '0'], b: ['2', '3'] },
  ]);
}

/** Same rectangle without the divider: one area-12 region. */
export function buildMergedRectangleDoc(): SketchDoc {
  return docFromSegments('4×3 无分隔', rectSides('S', '0', '0', '4', '3'));
}

/** Merged rectangle plus an overlapping segment laid over part of an outer edge. */
export function buildOverlayEdgeDoc(): SketchDoc {
  return docFromSegments('4×3 外边叠线', [
    ...rectSides('S', '0', '0', '4', '3'),
    // Overlaps the bottom edge S B over x in [1,3]; geometry must not double.
    { id: 'OV', a: ['1', '0'], b: ['3', '0'] },
  ]);
}

/**
 * A sparse large line-art: a few far-apart horizontal lines crossed by one
 * long vertical transversal. Used to compare all-pairs vs sweep candidate
 * counts and the real number of split events.
 */
export function buildSparseSweepDoc(): SketchDoc {
  const specs: SegSpec[] = [];
  // Five horizontal lines, spread far apart, each with its own x window.
  const ys = ['0', '10', '25', '60', '100'];
  ys.forEach((y, i) => {
    specs.push({ id: `H${i + 1}`, a: ['-50', y], b: ['50', y] });
  });
  // A vertical transversal crossing all five, plus one far vertical that
  // crosses none of the horizontal windows.
  specs.push({ id: 'Vhit', a: ['0', '-10'], b: ['0', '110'] });
  specs.push({ id: 'Vmiss', a: ['200', '-10'], b: ['200', '110'] });
  return docFromSegments('稀疏大线稿 + 横贯线', specs);
}

/** A rectangle whose right side is missing: the T-junction cannot close a face. */
export function buildOpenTJunctionDoc(): SketchDoc {
  return docFromSegments('T 接不闭合', [
    { id: 'B', a: ['0', '0'], b: ['4', '0'] },
    { id: 'T', a: ['4', '3'], b: ['0', '3'] },
    { id: 'L', a: ['0', '3'], b: ['0', '0'] },
    // Vertical stub meeting the top edge at a T, stopping short of the bottom.
    { id: 'STUB', a: ['2', '3'], b: ['2', '1'] },
  ]);
}

/** A nearly-closed rectangle with an exact small gap (no coordinate snapping). */
export function buildSmallGapDoc(): SketchDoc {
  return docFromSegments('小间隙', [
    { id: 'B', a: ['0', '0'], b: ['4', '0'] },
    { id: 'R', a: ['4', '0'], b: ['4', '3'] },
    { id: 'T', a: ['4', '3'], b: ['0', '3'] },
    // Left side stops at y=1/10: an exact 0.1-unit gap above the bottom corner.
    { id: 'L', a: ['0', '3'], b: ['0', '1/10'] },
  ]);
}

/** A 4x4 outer square with a centered 2x2 inner square: one face with a hole. */
export function buildRingDoc(): SketchDoc {
  return docFromSegments('方框带孔', [...rectSides('O', '0', '0', '4', '4'), ...rectSides('I', '1', '1', '3', '3')]);
}

/** A closed rectangle with a dangling line hanging from the top into the room. */
export function buildDanglingInLoopDoc(): SketchDoc {
  return docFromSegments('环中悬线', [
    ...rectSides('S', '0', '0', '4', '3'),
    { id: 'DANG', a: ['2', '3'], b: ['2', '3/2'] },
  ]);
}

/** Two squares touching at exactly one corner node: a self-touch junction. */
export function buildPinchDoc(): SketchDoc {
  return docFromSegments('单点自接触', [
    ...rectSides('A', '0', '0', '2', '2'),
    ...rectSides('B', '2', '2', '4', '4'),
  ]);
}

/** Two closed rectangles touching only at one corner node (2,2), no shared edge. */
export function buildCommonEndpointDoc(): SketchDoc {
  return docFromSegments('共端点双框', [
    ...rectSides('A', '0', '2', '2', '4'),
    ...rectSides('B', '2', '0', '4', '2'),
  ]);
}
