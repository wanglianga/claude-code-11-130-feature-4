import { f } from './fraction';
import {
  buildDanglingInLoopDoc,
  buildMergedRectangleDoc,
  buildOpenTJunctionDoc,
  buildOverlayEdgeDoc,
  buildPinchDoc,
  buildRingDoc,
  buildSmallGapDoc,
  buildSparseSweepDoc,
  buildSplitRectangleDoc,
} from './regionScenarios';
import { buildRegionModel, pickRegion, regionFingerprint } from './regions';

/**
 * Machine-checkable region acceptance. Mirrors the constraint acceptance
 * report shape so the same UI panel / vitest suite can render and assert it.
 * Every number here is computed exactly by the region engine.
 */

export interface RegionAcceptanceStep {
  id: string;
  title: string;
  pass: boolean;
  details: string[];
  stats: Record<string, number | string | string[]>;
}

export interface RegionAcceptanceReport {
  steps: RegionAcceptanceStep[];
  allPassed: boolean;
  generatedAt: string;
}

export function runRegionAcceptance(): RegionAcceptanceReport {
  const steps: RegionAcceptanceStep[] = [];

  // 1. 4x3 rectangle with a full-height vertical divider: two area-6 faces.
  const split = buildSplitRectangleDoc();
  const splitModel = buildRegionModel(split);
  const areas6 = splitModel.faces.map((x) => x.area.toCanonical()).sort();
  const dividerSources = splitModel.edges.filter((e) => e.orient === 'v' && e.fixed.eq(f('2')));
  steps.push({
    id: 'split-two-faces',
    title: '4×3 矩形中间贯穿竖线：得到两个面积 6 的有限面',
    pass:
      splitModel.faces.length === 2 &&
      areas6.join(',') === '6,6' &&
      splitModel.dangling.length === 0 &&
      dividerSources.every((e) => e.sources.includes('DV')),
    details: [
      `有限面：${splitModel.faces.map((x) => `${x.id}=${x.area.toDisplay()}`).join('，')}`,
      `节点 ${splitModel.nodes.length} 个，最小边 ${splitModel.edges.length} 条，悬边 ${splitModel.dangling.length} 条`,
    ],
    stats: { faces: splitModel.faces.length, areas: areas6.join(','), edges: splitModel.edges.length },
  });

  // 2. Delete the divider segment and rebuild: faces merge back to area 12.
  const removedDoc = {
    ...split,
    segments: split.segments.filter((s) => s.id !== 'DV'),
  };
  const mergedModel = buildRegionModel(removedDoc);
  const builtMerged = buildRegionModel(buildMergedRectangleDoc());
  steps.push({
    id: 'remove-divider-merge',
    title: '删掉分隔线后重建：两个面合回一个面积 12 的面',
    pass:
      mergedModel.faces.length === 1 &&
      mergedModel.faces[0].area.eq(f('12')) &&
      builtMerged.faces.length === 1 &&
      builtMerged.faces[0].area.eq(f('12')),
    details: [
      `删除 DV 后面数：${mergedModel.faces.length}，面积：${mergedModel.faces[0]?.area.toDisplay() ?? '—'}`,
      '派生区域由新文档重新计算，不保留旧面积',
    ],
    stats: { faces: mergedModel.faces.length, area: mergedModel.faces[0]?.area.toCanonical() ?? '—' },
  });

  // 3. Overlay a collinear segment on an outer edge: no geometry doubles, the
  //    covering source set grows, the area stays 12.
  const overlay = buildRegionModel(buildOverlayEdgeDoc());
  const covered = overlay.edges.find(
    (e) => e.orient === 'h' && e.fixed.eq(f('0')) && e.low.eq(f('1')) && e.high.eq(f('3')),
  );
  const totalBottomLength = overlay.edges
    .filter((e) => e.orient === 'h' && e.fixed.eq(f('0')))
    .reduce((acc, e) => acc.add(e.high.sub(e.low)), f('0'));
  steps.push({
    id: 'overlay-source-set',
    title: '外边叠一段线：几何边不加倍，覆盖它的来源集合增加，面积仍为 12',
    pass:
      Boolean(covered) &&
      covered!.sources.length === 2 &&
      covered!.sources.includes('OV') &&
      totalBottomLength.eq(f('4')) &&
      overlay.faces[0]?.area.eq(f('12')) === true,
    details: [
      `被覆盖最小边来源：${covered?.sources.join('、') ?? '未找到'}`,
      `底边几何总长仍为 ${totalBottomLength.toDisplay()}（无重复几何）`,
      `面面积：${overlay.faces[0]?.area.toDisplay() ?? '—'}`,
    ],
    stats: {
      bottomMinimalEdges: overlay.edges.filter((e) => e.orient === 'h' && e.fixed.eq(f('0'))).length,
      sources: covered?.sources.join(',') ?? '—',
    },
  });

  // 4. Sparse large line-art + transversal: sweep tests fewer pairs than the
  //    naive all-pairs approach; every real crossing is still split.
  const sparse = buildRegionModel(buildSparseSweepDoc());
  steps.push({
    id: 'sweep-vs-allpairs',
    title: '稀疏大线稿 + 横贯线：扫描候选对远少于两两求交，实际切分不遗漏',
    pass:
      sparse.candidatePairs < sparse.allPairs &&
      sparse.splitEvents === 5 &&
      sparse.nodes.length >= 12,
    details: [
      `两两求交候选：${sparse.allPairs} 对；扫描实际测试：${sparse.candidatePairs} 对`,
      `真正产生切分的交点：${sparse.splitEvents} 个（5 条横线各 1 个）`,
    ],
    stats: {
      allPairs: sparse.allPairs,
      candidatePairs: sparse.candidatePairs,
      splitEvents: sparse.splitEvents,
      nodes: sparse.nodes.length,
    },
  });

  // 5. T-junction that does not close: no finite face, dangling edges listed.
  const openT = buildRegionModel(buildOpenTJunctionDoc());
  steps.push({
    id: 'open-t-junction',
    title: 'T 接不闭合：不生成有限面，悬边被识别',
    pass: openT.faces.length === 0 && openT.dangling.length > 0,
    details: [
      `有限面：${openT.faces.length}；悬边：${openT.dangling.length} 条`,
      `悬边来源：${openT.dangling.flatMap((d) => d.sources).filter((v, i, a) => a.indexOf(v) === i).join('、')}`,
    ],
    stats: { faces: openT.faces.length, dangling: openT.dangling.length },
  });

  // 6. Exact small gap: near-miss coordinates never snap, so nothing closes.
  const gap = buildRegionModel(buildSmallGapDoc());
  steps.push({
    id: 'small-gap-no-snap',
    title: '小间隙：坐标不严格相等就不吸附，仍无封闭面',
    pass: gap.faces.length === 0,
    details: [`左侧缺口为精确的 1/10 单位；有限面：${gap.faces.length}`],
    stats: { faces: gap.faces.length },
  });

  // 7. Ring: one part whose material has one hole; hole interior is not pickable.
  const ring = buildRegionModel(buildRingDoc());
  const inHole = pickRegion(ring, { x: f('2'), y: f('2') });
  const inMaterial = pickRegion(ring, { x: f('1/2'), y: f('2') });
  steps.push({
    id: 'ring-hole-nesting',
    title: '方框带孔：一个零件含一个孔（面积 16−4=12），孔内点不中零件',
    pass:
      ring.faces.length === 1 &&
      ring.faces[0].holes.length === 1 &&
      ring.faces[0].area.eq(f('12')) &&
      inHole === null &&
      inMaterial?.id === ring.faces[0].id,
    details: [
      `外环 1 个，孔环 ${ring.faces[0].holes.length} 个，净面积 ${ring.faces[0].area.toDisplay()}`,
      `孔内点选：${inHole ? '误中' : '正确落空'}；材料点选：${inMaterial ? inMaterial.id : '落空（错误）'}`,
    ],
    stats: { faces: ring.faces.length, holes: ring.faces[0].holes.length, area: ring.faces[0].area.toCanonical() },
  });

  // 8. Dangling line inside a closed loop: face area unchanged, edge listed,
  //    outer boundary stays clean.
  const dangling = buildRegionModel(buildDanglingInLoopDoc());
  const outerLen = dangling.faces[0]?.outer.nodes.length ?? 0;
  steps.push({
    id: 'dangling-in-loop',
    title: '环中悬线：面积仍为 12，悬边单列且不污染外环',
    pass:
      dangling.faces.length === 1 &&
      dangling.faces[0].area.eq(f('12')) &&
      dangling.dangling.length >= 1 &&
      dangling.dangling.some((d) => d.sources.includes('DANG')),
    details: [
      `悬边 ${dangling.dangling.length} 条；外环节点 ${outerLen} 个（T 接点已切分，悬线折返被剔除）`,
      `面面积：${dangling.faces[0]?.area.toDisplay() ?? '—'}`,
    ],
    stats: { faces: dangling.faces.length, dangling: dangling.dangling.length, outerNodes: outerLen },
  });

  // 9. Pinch / self-touch: junction reported exactly, faces not pickable parts.
  const pinch = buildRegionModel(buildPinchDoc());
  const junction = pinch.selfTouchJunctions.find((j) => j.x.eq(f('2')) && j.y.eq(f('2')));
  const pinchPick = pickRegion(pinch, { x: f('1'), y: f('1') });
  steps.push({
    id: 'self-touch-junction',
    title: '单点自接触：指出具体接点，相关面不强行生成可点选零件',
    pass:
      Boolean(junction) &&
      pinch.faces.every((x) => x.selfTouching) &&
      pinchPick === null,
    details: [
      `接点：${junction ? `(${junction.x.toDisplay()}, ${junction.y.toDisplay()})，涉及 ${junction.faces.join('、')}` : '未检出'}`,
      `接点附近点选：${pinchPick ? '误生成零件' : '正确拒绝'}`,
    ],
    stats: { junctions: pinch.selfTouchJunctions.length, pickable: pinchPick ? 1 : 0 },
  });

  // 10. Fingerprint: any source geometry change invalidates the derived model.
  const fp1 = regionFingerprint(split);
  const fp2 = regionFingerprint(removedDoc);
  steps.push({
    id: 'derived-fingerprint',
    title: '源线改动即改变指纹：派生区域必须随新文档重建，不混用旧面积/新边',
    pass: fp1 !== fp2 && splitModel.sourceFingerprint === fp1 && mergedModel.sourceFingerprint === fp2,
    details: [`改动前指纹长度 ${fp1.length}，改动后 ${fp2.length}，两者不同`],
    stats: { changed: fp1 === fp2 ? 0 : 1 },
  });

  return {
    steps,
    allPassed: steps.every((s) => s.pass),
    generatedAt: new Date().toISOString(),
  };
}
