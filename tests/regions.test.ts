import { describe, expect, it } from 'vitest';
import { f } from '../src/core/fraction';
import { SketchDoc } from '../src/core/model';
import {
  buildDanglingInLoopDoc,
  buildCommonEndpointDoc,
  buildMergedRectangleDoc,
  buildOpenTJunctionDoc,
  buildOverlayEdgeDoc,
  buildPinchDoc,
  buildRingDoc,
  buildSmallGapDoc,
  buildSparseSweepDoc,
  buildSplitRectangleDoc,
  docFromSegments,
} from '../src/core/regionScenarios';
import { buildRegionModel, pickRegion, regionFingerprint } from '../src/core/regions';
import { runRegionAcceptance } from '../src/core/regionAcceptance';
import { exportSketchSvg } from '../src/core/exportSvg';

describe('orthogonal region reconstruction — split / merge / overlay', () => {
  it('4x3 rectangle with a full-height divider yields two exact area-6 faces', () => {
    const model = buildRegionModel(buildSplitRectangleDoc());
    expect(model.rejected).toEqual([]);
    expect(model.faces.length).toBe(2);
    expect(model.faces.map((x) => x.area.toCanonical()).sort()).toEqual(['6', '6']);
    expect(model.dangling).toEqual([]);
    // The divider spans the full height, so nothing cuts its interior: it is
    // one minimal edge sourced from DV. Its endpoints split the two horizontal
    // outer edges into two minimal edges each (7 edges total).
    const dividerEdges = model.edges.filter((e) => e.orient === 'v' && e.fixed.eq(f('2')));
    expect(dividerEdges.length).toBe(1);
    expect(dividerEdges[0].sources).toEqual(['DV']);
    expect(model.edges.filter((e) => e.orient === 'h' && e.fixed.eq(f('0'))).length).toBe(2);
    expect(model.edges.length).toBe(7);
    // Picking either room returns its face; outside returns nothing.
    expect(pickRegion(model, { x: f('1'), y: f('1') })?.area.toCanonical()).toBe('6');
    expect(pickRegion(model, { x: f('3'), y: f('1') })?.area.toCanonical()).toBe('6');
    expect(pickRegion(model, { x: f('9'), y: f('9') })).toBeNull();
  });

  it('removing the divider rebuilds one area-12 face (no stale area kept)', () => {
    const split = buildSplitRectangleDoc();
    const removed: SketchDoc = { ...split, segments: split.segments.filter((s) => s.id !== 'DV') };
    const model = buildRegionModel(removed);
    expect(model.faces.length).toBe(1);
    expect(model.faces[0].area.toCanonical()).toBe('12');
    expect(regionFingerprint(removed)).not.toBe(regionFingerprint(split));
    // The dedicated merged scenario computes identically.
    expect(buildRegionModel(buildMergedRectangleDoc()).faces[0].area.toCanonical()).toBe('12');
  });

  it('overlaying a collinear segment never doubles geometry but grows the source set', () => {
    const model = buildRegionModel(buildOverlayEdgeDoc());
    const covered = model.edges.find(
      (e) => e.orient === 'h' && e.fixed.eq(f('0')) && e.low.eq(f('1')) && e.high.eq(f('3')),
    );
    expect(covered).toBeTruthy();
    expect(covered!.sources.sort()).toEqual(['OV', 'SB']);
    // The bottom side is split into three minimal edges whose total length is 4.
    const bottom = model.edges.filter((e) => e.orient === 'h' && e.fixed.eq(f('0')));
    const total = bottom.reduce((acc, e) => acc.add(e.high.sub(e.low)), f('0'));
    expect(total.toCanonical()).toBe('4');
    expect(model.faces[0].area.toCanonical()).toBe('12');
    expect(model.faces[0].sources).toContain('OV');
  });

  it('a cross intersection (vertical + horizontal divider) gives four equal rooms', () => {
    const doc = docFromSegments('十字分隔', [
      { id: 'B', a: ['0', '0'], b: ['4', '0'] },
      { id: 'R', a: ['4', '0'], b: ['4', '3'] },
      { id: 'T', a: ['4', '3'], b: ['0', '3'] },
      { id: 'L', a: ['0', '3'], b: ['0', '0'] },
      { id: 'V', a: ['2', '0'], b: ['2', '3'] },
      { id: 'H', a: ['0', '3/2'], b: ['4', '3/2'] },
    ]);
    const model = buildRegionModel(doc);
    expect(model.faces.length).toBe(4);
    expect(model.faces.every((x) => x.area.eq(f('3')))).toBe(true);
    // The central crossing is one shared node connecting all four rooms.
    const center = model.nodes.find((n) => n.x.eq(f('2')) && n.y.eq(f('3/2')));
    expect(center).toBeTruthy();
  });
});

describe('sweep bookkeeping and exact connectivity', () => {
  it('sweep tests far fewer pairs than all-pairs while splitting every crossing', () => {
    const model = buildRegionModel(buildSparseSweepDoc());
    expect(model.allPairs).toBe(10); // 5 horizontals * 2 verticals
    expect(model.candidatePairs).toBeLessThan(model.allPairs);
    expect(model.candidatePairs).toBe(5); // only Vhit ever aligns with a station
    expect(model.splitEvents).toBe(5);
  });

  it('connects only on exact coordinate equality — a 1/10 gap never snaps', () => {
    const gap = buildRegionModel(buildSmallGapDoc());
    expect(gap.faces.length).toBe(0);
    // Even a much smaller rational gap stays open (no tolerance/snapping).
    const hairline = docFromSegments('发丝间隙', [
      { id: 'B', a: ['0', '0'], b: ['4', '0'] },
      { id: 'R', a: ['4', '0'], b: ['4', '3'] },
      { id: 'T', a: ['4', '3'], b: ['0', '3'] },
      { id: 'L', a: ['0', '3'], b: ['0', '1/1000000'] },
    ]);
    expect(buildRegionModel(hairline).faces.length).toBe(0);
  });

  it('rejects non-orthogonal and zero-length inputs instead of crashing', () => {
    const doc = docFromSegments('非法输入', [
      { id: 'OK', a: ['0', '0'], b: ['4', '0'] },
      { id: 'SLANT', a: ['0', '0'], b: ['1', '1'] },
    ]);
    doc.segments.push({ id: 'ZERO', a: doc.points[0].id, b: doc.points[0].id });
    const model = buildRegionModel(doc);
    expect(model.rejected.map((r) => r.segmentId).sort()).toEqual(['SLANT', 'ZERO']);
    expect(model.lines.map((l) => l.id)).toEqual(['OK']);
  });
});

describe('holes, dangling edges and self-touch', () => {
  it('groups an inner loop as a hole of one part rather than two solid parts', () => {
    const model = buildRegionModel(buildRingDoc());
    expect(model.faces.length).toBe(1);
    expect(model.faces[0].holes.length).toBe(1);
    expect(model.faces[0].area.toCanonical()).toBe('12'); // 16 - 4
    expect(pickRegion(model, { x: f('2'), y: f('2') })).toBeNull(); // inside the hole
    expect(pickRegion(model, { x: f('1/2'), y: f('2') })?.id).toBe('R1');
  });

  it('a dangling line inside a loop is listed but keeps the face area exact', () => {
    const model = buildRegionModel(buildDanglingInLoopDoc());
    expect(model.faces.length).toBe(1);
    expect(model.faces[0].area.toCanonical()).toBe('12');
    expect(model.dangling.some((d) => d.sources.includes('DANG'))).toBe(true);
    // The clean outer ring excludes the spur excursion (T node still splits it).
    const outer = model.faces[0].outer.nodes;
    expect(outer.length).toBe(5);
    expect(new Set(outer).size).toBe(outer.length);
  });

  it('an open T-junction forms no finite face and reports dangling edges', () => {
    const model = buildRegionModel(buildOpenTJunctionDoc());
    expect(model.faces.length).toBe(0);
    expect(model.dangling.length).toBeGreaterThan(0);
  });

  it('flags a point-only pinch junction with its exact coordinate, not force-closed', () => {
    const model = buildRegionModel(buildPinchDoc());
    const junction = model.selfTouchJunctions.find((j) => j.x.eq(f('2')) && j.y.eq(f('2')));
    expect(junction).toBeTruthy();
    expect(model.faces.every((x) => x.selfTouching)).toBe(true);
    expect(pickRegion(model, { x: f('1'), y: f('1') })).toBeNull();
  });

  it('treats two frames sharing only a corner as self-touch, not a merged part', () => {
    const model = buildRegionModel(buildCommonEndpointDoc());
    // Both frames touch at (2,2): point-only contact between two finite walks.
    expect(model.selfTouchJunctions.some((j) => j.x.eq(f('2')) && j.y.eq(f('2')))).toBe(true);
  });

  it('a shared divider edge between two rooms is NOT reported as self-touch', () => {
    const model = buildRegionModel(buildSplitRectangleDoc());
    expect(model.selfTouchJunctions).toEqual([]);
    expect(model.faces.every((x) => !x.selfTouching)).toBe(true);
  });
});

describe('derived-data consistency', () => {
  it('regions are an independent snapshot: editing the doc does not mutate a model', () => {
    const doc = buildSplitRectangleDoc();
    const model = buildRegionModel(doc);
    const edgeCount = model.edges.length;
    const faceArea = model.faces[0].area.toCanonical();
    doc.segments.push({ id: 'EXTRA', a: doc.points[0].id, b: doc.points[0].id });
    expect(model.edges.length).toBe(edgeCount);
    expect(model.faces[0].area.toCanonical()).toBe(faceArea);
  });

  it('fingerprint changes on geometry edits but not on constraint-only edits', () => {
    const doc = buildSplitRectangleDoc();
    const before = regionFingerprint(doc);
    const moved: SketchDoc = {
      ...doc,
      points: doc.points.map((p) => (p.id === doc.points[0].id ? { ...p, y: f('1/10') } : p)),
    };
    expect(regionFingerprint(moved)).not.toBe(before);
    const constrained: SketchDoc = { ...doc, constraints: [...doc.constraints] };
    constrained.constraints.push({
      kind: 'sameX',
      id: 'CX9',
      a: doc.points[0].id,
      b: doc.points[1].id,
    });
    expect(regionFingerprint(constrained)).toBe(before);
  });

  it('derived areas track undo: rebuilding the original doc restores the old model', () => {
    const split = buildSplitRectangleDoc();
    const removed: SketchDoc = { ...split, segments: split.segments.filter((s) => s.id !== 'DV') };
    const afterEdit = buildRegionModel(removed);
    const afterUndo = buildRegionModel(split);
    expect(afterEdit.faces.length).toBe(1);
    expect(afterUndo.faces.length).toBe(2);
    expect(afterUndo.faces.every((x) => x.area.eq(f('6')))).toBe(true);
  });
});

describe('SVG export and machine acceptance', () => {
  it('embeds region fills, the region table and a source fingerprint in the SVG', () => {
    const doc = buildSplitRectangleDoc();
    const svg = exportSketchSvg(doc, { includeRegions: true });
    expect(svg).toContain('id="regions"');
    expect(svg).toContain('data-source-fingerprint');
    expect(svg).toContain('区域（同一提交快照派生）');
    expect(svg).toContain('<path');
    // Exporting without the flag keeps the original drawing-only output.
    const plain = exportSketchSvg(doc);
    expect(plain).not.toContain('id="regions"');
  });

  it('the region acceptance report passes every step', () => {
    const report = runRegionAcceptance();
    for (const step of report.steps) {
      expect(step.pass, `${step.id}: ${step.details.join(' / ')}`).toBe(true);
    }
    expect(report.allPassed).toBe(true);
    expect(report.steps.length).toBe(10);
  });
});

describe('edge / face / SVG overlay consistency', () => {
  it('every face boundary edge exists as a minimal edge and forms a closed cycle', () => {
    const model = buildRegionModel(buildRingDoc());
    const edgePairs = new Set(model.edges.map((e) => [e.u, e.v].sort((a, b) => a - b).join('|')));
    for (const face of model.faces) {
      for (const loop of [face.outer, ...face.holes]) {
        for (let i = 0; i < loop.nodes.length; i += 1) {
          const a = loop.nodes[i];
          const b = loop.nodes[(i + 1) % loop.nodes.length];
          expect(edgePairs.has([a, b].sort((x, y) => x - y).join('|'))).toBe(true);
        }
        // Closed orthogonal cycle: signed area is non-zero and exact.
        expect(loop.signedArea2.isZero()).toBe(false);
      }
    }
    // Every non-dangling minimal edge separates two walks and is reachable.
    const danglingSet = new Set(model.dangling.map((d) => d.edgeId));
    const used = new Set<number>();
    for (const face of model.faces) {
      for (const loop of [face.outer, ...face.holes]) {
        for (let i = 0; i < loop.nodes.length; i += 1) {
          const a = loop.nodes[i];
          const b = loop.nodes[(i + 1) % loop.nodes.length];
          const edge = model.edges.find(
            (e) => (e.u === a && e.v === b) || (e.u === b && e.v === a),
          );
          if (edge) used.add(edge.id);
        }
      }
    }
    for (const e of model.edges) {
      if (!danglingSet.has(e.id)) expect(used.has(e.id)).toBe(true);
    }
  });

  it('the SVG region overlay has one fill + one ring path per face and one per hole', () => {
    const doc = buildSplitRectangleDoc();
    const model = buildRegionModel(doc);
    const svg = exportSketchSvg(doc, { includeRegions: true });
    const start = svg.indexOf('id="regions"');
    const end = svg.indexOf('</g>', start);
    const group = svg.slice(start, end);
    const pathCount = (group.match(/<path /g) || []).length;
    const totalHoles = model.faces.reduce((acc, f) => acc + f.holes.length, 0);
    expect(pathCount).toBe(model.faces.length * 2 + totalHoles);
  });

  it('overlay regeneration after an edit reflects the new edges, not the old area', () => {
    const split = buildSplitRectangleDoc();
    const removed: SketchDoc = { ...split, segments: split.segments.filter((s) => s.id !== 'DV') };
    const svgBefore = exportSketchSvg(split, { includeRegions: true });
    const svgAfter = exportSketchSvg(removed, { includeRegions: true });
    expect(svgBefore).not.toBe(svgAfter);
    // Old export carries two region rows; new export carries one area-12 row.
    expect((svgBefore.match(/<tr><td class="cid">R\d/g) || []).length).toBe(2);
    expect((svgAfter.match(/<tr><td class="cid">R\d/g) || []).length).toBe(1);
    expect(svgAfter).toContain('12');
  });
});
