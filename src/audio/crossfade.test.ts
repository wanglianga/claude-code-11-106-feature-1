import { describe, expect, it } from 'vitest';
import {
  GAIN_ERROR_TOLERANCE,
  LUT_NODES,
  analyticFadeGain,
  buildClipFadePlans,
  buildFadeTable,
  fadeWindowRegion,
  programOverlap,
  tableGainAt,
  validateCrossfadeDoc,
  verifyTablePrecision,
} from './crossfade';
import {
  addTrack,
  applyChange,
  createClip,
  createCrossfade,
  effectiveOverlapSamples,
  emptyDoc,
  invertChange,
  normalizeDoc,
  moveClip,
  removeCrossfade,
  setClipGain,
  setCrossfadeBypassed,
  setCrossfadeCurve,
  setCrossfadeWindow,
  setTrackLocked,
  splitClip,
  trimClipSource,
  deleteRange,
} from './timeline';
import { EditorHistory } from './history';
import { renderProgram } from './render';
import { Material, SAMPLE_RATE, TimelineDoc, makeId } from './types';

const SR = SAMPLE_RATE;

/** 恒定幅值素材 */
function constMaterial(id: string, n: number, value: number): Material {
  return { id, name: id, kind: 'voice', sampleCount: n, createdAt: 1, pcm: new Float32Array(n).fill(value) };
}

/** 斜坡素材：pcm[i]=i/n，输出值可反推源下标，用于断言不会读裁切范围外的录音 */
function rampMaterial(id: string, n: number): Material {
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i += 1) pcm[i] = i / n;
  return { id, name: id, kind: 'voice', sampleCount: n, createdAt: 1, pcm };
}

interface Built {
  doc: TimelineDoc;
  trackId: string;
  idA: string;
  idB: string;
  pcmOf: (id: string) => Float32Array;
  matA: Material;
  matB: Material;
  overlap: number;
}

/**
 * 两个同轨片段形成 overlap 样本的有效重叠（A 在前，B 在后）。
 * 素材各 6s，B 起点 = 6s - overlap。
 */
function buildOverlap(overlap: number, opts: { sourcePad?: number } = {}): Built {
  const pad = opts.sourcePad ?? 0;
  let doc = emptyDoc('xf');
  const t = addTrack(doc, '轨', '#4f8cff');
  if (!t.ok) throw new Error(t.reason);
  doc = t.doc;
  const trackId = doc.tracks[0].id;
  const n = 6 * SR;
  const matA = rampMaterial('matA', n + pad);
  const matB = rampMaterial('matB', n + pad);
  doc = {
    ...doc,
    materials: [
      { id: 'matA', name: 'A', kind: 'voice', sampleCount: matA.sampleCount, createdAt: 1 },
      { id: 'matB', name: 'B', kind: 'voice', sampleCount: matB.sampleCount, createdAt: 1 },
    ],
  };
  const aStart = pad;
  const bStart = n - overlap + pad;
  const rA = createClip(doc, {
    trackId, materialId: 'matA', sourceStart: pad, sourceEnd: pad + n, start: aStart, gain: 1,
  });
  if (!rA.ok) throw new Error(rA.reason);
  const rB = createClip(rA.doc, {
    trackId, materialId: 'matB', sourceStart: pad, sourceEnd: pad + n, start: bStart, gain: 1,
  });
  if (!rB.ok) throw new Error(rB.reason);
  doc = rB.doc;
  const idA = doc.clips.find((c) => c.materialId === 'matA')!.id;
  const idB = doc.clips.find((c) => c.materialId === 'matB')!.id;
  const pcmOf = (id: string): Float32Array => (id === 'matA' ? matA.pcm : matB.pcm);
  return { doc, trackId, idA, idB, pcmOf, matA, matB, overlap };
}

function addXf(
  doc: TimelineDoc,
  firstClipId: string,
  secondClipId: string,
  windowSamples: number,
  curve: 'linear' | 'equalPower' = 'equalPower',
): TimelineDoc {
  const r = createCrossfade(doc, {
    id: makeId('xf'), firstClipId, secondClipId, curve, windowSamples,
  });
  if (!r.ok) throw new Error(r.reason);
  return r.doc;
}

describe('交叉淡化几何：有效重叠、淡化窗定位与端点', () => {
  it('淡化窗锚定在有效重叠末端，且完全落在重叠区内', () => {
    const b = buildOverlap(SR);
    const doc = addXf(b.doc, b.idA, b.idB, SR);
    const xf = doc.crossfades[0];
    const region = fadeWindowRegion(doc, xf)!;
    const clipA = doc.clips.find((c) => c.id === b.idA)!;
    const clipB = doc.clips.find((c) => c.id === b.idB)!;
    const ov = programOverlap(clipA, clipB)!;
    expect(region.length).toBe(SR);
    expect(region.end).toBe(ov.end); // 窗末端对齐重叠末端（接缝）
    expect(region.start).toBe(ov.end - SR);
    expect(effectiveOverlapSamples(doc, b.idA, b.idB)).toBe(SR);
  });

  it('窗口至少 2 个样本；超过有效重叠被拒绝', () => {
    const b = buildOverlap(100);
    const tooSmall = createCrossfade(b.doc, {
      firstClipId: b.idA, secondClipId: b.idB, curve: 'linear', windowSamples: 1,
    });
    expect(tooSmall.ok).toBe(false);
    const tooBig = createCrossfade(b.doc, {
      firstClipId: b.idA, secondClipId: b.idB, curve: 'linear', windowSamples: 101,
    });
    expect(tooBig.ok).toBe(false);
    const ok = createCrossfade(b.doc, {
      firstClipId: b.idA, secondClipId: b.idB, curve: 'linear', windowSamples: 2,
    });
    expect(ok.ok).toBe(true);
  });

  it('首尾样本严格对应 t=0 与 t=1：线性 (1,0)/(0,1)，等功率端点精确无残差', () => {
    expect(analyticFadeGain('linear', 0, 'out')).toBe(1);
    expect(analyticFadeGain('linear', 0, 'in')).toBe(0);
    expect(analyticFadeGain('linear', 1, 'out')).toBe(0);
    expect(analyticFadeGain('linear', 1, 'in')).toBe(1);
    // 等功率端点经精确化后必须是严格 0/1，而非 cos(π/2) 的浮点残差
    expect(analyticFadeGain('equalPower', 0, 'out')).toBe(1);
    expect(analyticFadeGain('equalPower', 0, 'in')).toBe(0);
    expect(analyticFadeGain('equalPower', 1, 'out')).toBe(0);
    expect(analyticFadeGain('equalPower', 1, 'in')).toBe(1);
    // 2 样本窗：仅两个端点
    const table = buildFadeTable('equalPower', 'in', 2);
    expect(table[0]).toBe(0);
    expect(table[1]).toBe(1);
  });

  it('无重叠或同一片段不能创建效果', () => {
    const b = buildOverlap(100);
    const same = createCrossfade(b.doc, {
      firstClipId: b.idA, secondClipId: b.idA, curve: 'linear', windowSamples: 10,
    });
    expect(same.ok).toBe(false);
    // 把 B 移到完全不重叠
    const moved = moveClip(b.doc, b.idB, 12 * SR);
    if (!moved.ok) throw new Error(moved.reason);
    const noOverlap = createCrossfade(moved.doc, {
      firstClipId: b.idA, secondClipId: b.idB, curve: 'linear', windowSamples: 10,
    });
    expect(noOverlap.ok).toBe(false);
  });
});

describe('结构编辑在同一次操作内重验淡化效果', () => {
  it('拖动使有效重叠缩短到小于淡化窗：移动整次拒绝，文档保持原样', () => {
    const b = buildOverlap(SR);
    const doc0 = addXf(b.doc, b.idA, b.idB, SR);
    const before = JSON.stringify(doc0);
    // B 向右移动 SR/2 => 重叠减半，窗 SR 放不下
    const clipB = doc0.clips.find((c) => c.id === b.idB)!;
    const r = moveClip(doc0, b.idB, clipB.start + SR / 2);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/重叠|淡化/);
    expect(JSON.stringify(doc0)).toBe(before);
  });

  it('裁短片段使重叠缩短：裁切整次拒绝；缩短淡化窗后同次编辑可通过', () => {
    const b = buildOverlap(SR);
    const doc0 = addXf(b.doc, b.idA, b.idB, SR);
    const clipA = doc0.clips.find((c) => c.id === b.idA)!;
    // 裁掉 A 的尾部 SR/2（sourceEnd 前移），重叠随之缩短
    const r = trimClipSource(doc0, b.idA, clipA.sourceStart, clipA.sourceEnd - SR / 2);
    expect(r.ok).toBe(false);
    // 先把窗缩短到 SR/2，再裁同样的长度 => 重叠恰为 SR/2，窗可放下
    const shrunk = setCrossfadeWindow(doc0, doc0.crossfades[0].id, SR / 2);
    if (!shrunk.ok) throw new Error(shrunk.reason);
    const clipA2 = shrunk.doc.clips.find((c) => c.id === b.idA)!;
    const r2 = trimClipSource(shrunk.doc, b.idA, clipA2.sourceStart, clipA2.sourceEnd - SR / 2);
    expect(r2.ok).toBe(true);
  });

  it('拆分：淡化窗完整落在某一子片段时迁移效果；拆分点切入窗内则拒绝', () => {
    const b = buildOverlap(2 * SR);
    const doc0 = addXf(b.doc, b.idA, b.idB, SR); // 窗在重叠末端，即 A 的尾部
    const clipA = doc0.clips.find((c) => c.id === b.idA)!;
    const [aStart, aEnd] = [clipA.start, clipA.start + (clipA.sourceEnd - clipA.sourceStart)];
    const region = fadeWindowRegion(doc0, doc0.crossfades[0])!;

    // 拆分点在淡化窗之前 => 窗随尾部子片段迁移，效果 id/窗长/曲线不变
    const splitBefore = region.start - 10;
    const ok = splitClip(doc0, b.idA, splitBefore);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      const xf = ok.doc.crossfades[0];
      const childIds = ok.doc.clips.filter((c) => c.materialId === 'matA').map((c) => c.id);
      expect(childIds).toContain(xf.firstClipId);
      expect(xf.windowSamples).toBe(SR);
      // 迁移后几何仍合法
      expect(fadeWindowRegion(ok.doc, xf)).not.toBeNull();
    }

    // 拆分点切入淡化窗内部 => 整次拒绝
    const cutInside = region.start + 10;
    const bad = splitClip(doc0, b.idA, cutInside);
    expect(bad.ok).toBe(false);
    expect(aStart).toBeLessThan(aEnd); // 仅为使用变量，保持断言可读
  });

  it('删除触及参与淡化的片段：整次拒绝，效果不丢失', () => {
    const b = buildOverlap(SR);
    const doc0 = addXf(b.doc, b.idA, b.idB, SR);
    const clipB = doc0.clips.find((c) => c.id === b.idB)!;
    const r = deleteRange(doc0, clipB.start, clipB.start + 10, 'blank', [b.trackId]);
    expect(r.ok).toBe(false);
    expect(doc0.crossfades).toHaveLength(1);
  });
});

describe('淡化窗碰撞与角色唯一：拒绝复乘，不悄悄叠加', () => {
  /** 三个同轨片段 P/A/F（同一素材引用），位置精确可控，用于制造 A 上的前后淡化窗 */
  function buildThree(): { doc: TimelineDoc; idP: string; idA: string; idF: string } {
    let doc = emptyDoc('three');
    const t = addTrack(doc, '轨', '#4f8cff');
    if (!t.ok) throw new Error(t.reason);
    doc = t.doc;
    const trackId = doc.tracks[0].id;
    const total = 2000;
    doc = {
      ...doc,
      materials: [{ id: 'm', name: 'm', kind: 'voice', sampleCount: total, createdAt: 1 }],
    };
    const place = (start: number, len: number): string => {
      const r = createClip(doc, {
        trackId, materialId: 'm', sourceStart: 0, sourceEnd: len, start, gain: 1,
      });
      if (!r.ok) throw new Error(r.reason);
      doc = r.doc;
      return doc.clips[doc.clips.length - 1].id;
    };
    const idP = place(0, 800); // P [0,800)
    const idA = place(400, 1000); // A [400,1400)
    const idF = place(800, 800); // F [800,1600)
    return { doc, idP, idA, idF };
  }

  it("同一片段的两个同方向淡化角色被拒绝（不能有两个淡入）", () => {
    const { doc, idP, idA, idF } = buildThree();
    // 第一个：A 做淡入（second=A），窗落在 P-A 重叠 [400,800)
    const first = createCrossfade(doc, {
      firstClipId: idP, secondClipId: idA, curve: 'linear', windowSamples: 400,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // 第二个仍让 A 做淡入（F 也放 second 位不可能与 A 重叠出淡入；改用 A 再做一次 second）
    const second = createCrossfade(first.doc, {
      firstClipId: idF, secondClipId: idA, curve: 'linear', windowSamples: 400,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toMatch(/淡入/);
  });

  it('A 的淡入窗与淡出窗首尾相碰被拒绝；缩短淡出窗留出全增益间隔后通过', () => {
    const { doc, idP, idA, idF } = buildThree();
    // P-A 重叠 [400,800)：A 淡入窗（second=A），W=400 => [400,800)
    const rIn = createCrossfade(doc, {
      firstClipId: idP, secondClipId: idA, curve: 'linear', windowSamples: 400,
    });
    if (!rIn.ok) throw new Error(rIn.reason);
    // A-F 重叠 [800,1400)：A 淡出窗（first=A），W=600 => [800,1400)；
    // 与淡入窗 [400,800) 在 800 处首尾相邻（无全增益样本间隔）=> 拒绝
    const touch = createCrossfade(rIn.doc, {
      firstClipId: idA, secondClipId: idF, curve: 'linear', windowSamples: 600,
    });
    expect(touch.ok).toBe(false);
    if (!touch.ok) expect(touch.reason).toMatch(/淡化窗|相碰|相交/);

    // 淡出窗缩短到 400 => [1000,1400)，与淡入窗 [400,800) 之间留出 [800,1000) 全增益间隔
    const ok = createCrossfade(rIn.doc, {
      firstClipId: idA, secondClipId: idF, curve: 'linear', windowSamples: 400,
    });
    expect(ok.ok).toBe(true);
  });

  it('buildClipFadePlans 中同一片段的计划窗互不相交（无复乘），旁路效果不产出计划', () => {
    const b = buildOverlap(4 * SR);
    let doc = addXf(b.doc, b.idA, b.idB, SR, 'equalPower');
    const bypass = setCrossfadeBypassed(doc, doc.crossfades[0].id, true);
    if (!bypass.ok) throw new Error(bypass.reason);
    doc = bypass.doc;
    expect(buildClipFadePlans(doc).size).toBe(0); // 旁路 => 无计划

    const back = setCrossfadeBypassed(doc, doc.crossfades[0].id, false);
    if (!back.ok) throw new Error(back.reason);
    doc = back.doc;
    const plans = buildClipFadePlans(doc);
    for (const list of plans.values()) {
      // 每个片段的计划窗互不相交（相邻也必须留有间隔，由引擎保证）
      for (let i = 1; i < list.length; i += 1) {
        expect(list[i].start).toBeGreaterThanOrEqual(list[i - 1].end);
      }
    }
  });
});

describe('锁轨：效果编辑整次拒绝', () => {
  it('锁定后创建/改曲线/改窗/旁路/删除全部拒绝，文档不变', () => {
    const b = buildOverlap(SR);
    const doc0 = addXf(b.doc, b.idA, b.idB, SR);
    const lock = setTrackLocked(doc0, b.trackId, true);
    if (!lock.ok) throw new Error(lock.reason);
    const before = JSON.stringify(lock.doc);
    const xfId = lock.doc.crossfades[0].id;
    expect(setCrossfadeCurve(lock.doc, xfId, 'linear').ok).toBe(false);
    expect(setCrossfadeWindow(lock.doc, xfId, SR / 2).ok).toBe(false);
    expect(setCrossfadeBypassed(lock.doc, xfId, true).ok).toBe(false);
    expect(removeCrossfade(lock.doc, xfId).ok).toBe(false);
    expect(
      createCrossfade(lock.doc, { firstClipId: b.idA, secondClipId: b.idB, curve: 'linear', windowSamples: 10 }).ok,
    ).toBe(false);
    expect(JSON.stringify(lock.doc)).toBe(before);
  });
});

describe('LUT 精度：129 节点、逐样本误差 ≤ 1e-4、端点零误差', () => {
  for (const N of [SR, 3 * SR]) {
    for (const side of ['out', 'in'] as const) {
      const rep = verifyTablePrecision('equalPower', side, N);
      it(`等功率 ${side} 侧 N=${N / SR}s：全窗最大误差 ≤ 1e-4 且端点严格为 0`, () => {
        expect(rep.nodes).toBe(LUT_NODES);
        expect(rep.withinTolerance).toBe(true);
        expect(rep.maxAbsError).toBeLessThanOrEqual(GAIN_ERROR_TOLERANCE);
        expect(rep.endpointError).toBe(0);
        // 单点越界即失败：再逐样本断言一次，不依赖平均误差
        const table = buildFadeTable('equalPower', side, LUT_NODES);
        for (let j = 0; j < N; j += 1) {
          const t = j / (N - 1);
          expect(Math.abs(tableGainAt(table, t) - analyticFadeGain('equalPower', t, side))).toBeLessThanOrEqual(
            GAIN_ERROR_TOLERANCE,
          );
        }
      });
    }
  }

  it('线性曲线逐样本解析求值、无近似误差（LUT 仅含浮点插值噪声 <1e-12，端点严格为 0）', () => {
    for (const N of [2, SR, 3 * SR]) {
      const rep = verifyTablePrecision('linear', 'out', N);
      expect(rep.maxAbsError).toBeLessThan(1e-12);
      expect(rep.endpointError).toBe(0);
    }
  });
});

describe('渲染：恒定/脉冲信号、端点中点、不读裁切范围外 PCM 与计算成本', () => {
  it('两路恒 0.4：线性中点 0.4、等功率约 0.565685；偶数窗用中间相邻样本精确 t', () => {
    for (const N of [SR, 3 * SR]) {
      const n = 6 * SR;
      let doc = emptyDoc('mix');
      const t = addTrack(doc, '轨', '#000');
      if (!t.ok) throw new Error(t.reason);
      doc = t.doc;
      const matA = constMaterial('cA', n, 0.4);
      const matB = constMaterial('cB', n, 0.4);
      doc = {
        ...doc,
        materials: [
          { id: 'cA', name: 'A', kind: 'voice', sampleCount: n, createdAt: 1 },
          { id: 'cB', name: 'B', kind: 'voice', sampleCount: n, createdAt: 2 },
        ],
      };
      const rA = createClip(doc, { trackId: doc.tracks[0].id, materialId: 'cA', sourceStart: 0, sourceEnd: n, start: 0, gain: 1 });
      if (!rA.ok) throw new Error(rA.reason);
      const rB = createClip(rA.doc, { trackId: doc.tracks[0].id, materialId: 'cB', sourceStart: 0, sourceEnd: n, start: n - N, gain: 1 });
      if (!rB.ok) throw new Error(rB.reason);
      const idA = rB.doc.clips.find((c) => c.materialId === 'cA')!.id;
      const idB = rB.doc.clips.find((c) => c.materialId === 'cB')!.id;
      const pcmOf = (id: string) => (id === 'cA' ? matA.pcm : matB.pcm);
      const overlapStart = n - N;

      for (const curve of ['linear', 'equalPower'] as const) {
        const d = addXf(rB.doc, idA, idB, N, curve);
        const out = renderProgram(d, pcmOf);
        expect(out.pcm[overlapStart]).toBeCloseTo(0.4, 6); // 首端点
        expect(out.pcm[overlapStart + N - 1]).toBeCloseTo(0.4, 6); // 末端点
        const j1 = N / 2 - 1;
        const j2 = N / 2;
        if (curve === 'linear') {
          expect(out.pcm[overlapStart + j1]).toBeCloseTo(0.4, 6);
          expect(out.pcm[overlapStart + j2]).toBeCloseTo(0.4, 6);
        } else {
          const t1 = j1 / (N - 1);
          const t2 = j2 / (N - 1);
          const expected = (t: number) =>
            0.4 * (analyticFadeGain('equalPower', t, 'out') + analyticFadeGain('equalPower', t, 'in'));
          expect(out.pcm[overlapStart + j1]).toBeCloseTo(expected(t1), 6);
          expect(out.pcm[overlapStart + j2]).toBeCloseTo(expected(t2), 6);
          expect(0.4 * Math.SQRT2).toBeCloseTo(0.565685, 5);
        }
        // 计算成本：线性零三角；等功率仅建表 127 次（双侧共享一张 sin 表）
        if (curve === 'linear') expect(out.fadeCost.trigEvaluations).toBe(0);
        else expect(out.fadeCost.trigEvaluations).toBe(LUT_NODES - 2);
        expect(out.fadeCost.lutNodes).toBe(LUT_NODES);
      }
    }
  });

  it('淡化窗内只读取片段裁切范围内的源样本（带 sourceStart 偏移的斜坡素材逐样本核对）', () => {
    const pad = 1234;
    const b = buildOverlap(SR, { sourcePad: pad });
    const doc = addXf(b.doc, b.idA, b.idB, SR, 'equalPower');
    const out = renderProgram(doc, b.pcmOf);
    const clipA = doc.clips.find((c) => c.id === b.idA)!;
    const clipB = doc.clips.find((c) => c.id === b.idB)!;
    const region = fadeWindowRegion(doc, doc.crossfades[0])!;
    for (let j = 0; j < SR; j += 1) {
      const programSample = region.start + j;
      const t = j / (SR - 1);
      const srcA = b.matA.pcm[clipA.sourceStart + (programSample - clipA.start)];
      const srcB = b.matB.pcm[clipB.sourceStart + (programSample - clipB.start)];
      const expected =
        srcA * analyticFadeGain('equalPower', t, 'out') +
        srcB * analyticFadeGain('equalPower', t, 'in');
      expect(Math.abs(out.pcm[programSample] - expected)).toBeLessThanOrEqual(GAIN_ERROR_TOLERANCE);
    }
    // 结构性保证：渲染访问的最大源下标不超过 sourceEnd-1
    for (const c of doc.clips) {
      expect(c.sourceStart + (c.sourceEnd - c.sourceStart) - 1).toBeLessThan(b.pcmOf(c.materialId).length);
    }
  });

  it('旁路时渲染忽略效果（回到硬切叠加），取消旁路恢复淡化，两种状态输出不同', () => {
    const n = 6 * SR;
    const N = SR;
    const matA = constMaterial('bpA', n, 0.4);
    const matB = constMaterial('bpB', n, 0.4);
    let doc = emptyDoc('bypass');
    const t = addTrack(doc, '轨', '#000');
    if (!t.ok) throw new Error(t.reason);
    doc = t.doc;
    const trackId = doc.tracks[0].id;
    doc = {
      ...doc,
      materials: [
        { id: 'bpA', name: 'A', kind: 'voice', sampleCount: n, createdAt: 1 },
        { id: 'bpB', name: 'B', kind: 'voice', sampleCount: n, createdAt: 2 },
      ],
    };
    const rA = createClip(doc, { trackId, materialId: 'bpA', sourceStart: 0, sourceEnd: n, start: 0, gain: 1 });
    if (!rA.ok) throw new Error(rA.reason);
    const rB = createClip(rA.doc, { trackId, materialId: 'bpB', sourceStart: 0, sourceEnd: n, start: n - N, gain: 1 });
    if (!rB.ok) throw new Error(rB.reason);
    const idA = rB.doc.clips.find((c) => c.materialId === 'bpA')!.id;
    const idB = rB.doc.clips.find((c) => c.materialId === 'bpB')!.id;
    const pcmOf = (id: string) => (id === 'bpA' ? matA.pcm : matB.pcm);
    const doc0 = addXf(rB.doc, idA, idB, N, 'equalPower');
    const overlapStart = n - N;

    const faded = renderProgram(doc0, pcmOf);
    const bp = setCrossfadeBypassed(doc0, doc0.crossfades[0].id, true);
    if (!bp.ok) throw new Error(bp.reason);
    const bypassed = renderProgram(bp.doc, pcmOf);
    // 旁路：重叠中部两路满增益相加 = 0.8；淡化：等功率中部 ≈ 0.5657
    expect(bypassed.pcm[overlapStart + N / 2]).toBeCloseTo(0.8, 6);
    expect(faded.pcm[overlapStart + N / 2]).toBeLessThan(0.6);
    expect(faded.pcm[overlapStart + N / 2]).not.toBeCloseTo(bypassed.pcm[overlapStart + N / 2], 4);
  });

  it('超幅读取实际 PCM 检出，降低片段增益后合规（不用波形概览代替）', () => {
    const b = buildOverlap(SR);
    const doc0 = addXf(b.doc, b.idA, b.idB, SR, 'equalPower');
    // 把两路增益调到必然在重叠内超幅
    let d = doc0;
    for (const c of d.clips) {
      const r = setClipGain(d, c.id, 1.2);
      if (!r.ok) throw new Error(r.reason);
      d = r.doc;
    }
    const loud = renderProgram(d, b.pcmOf);
    expect(loud.overrange).toBe(true);
    expect(loud.peak).toBeGreaterThan(1);
    let d2 = d;
    for (const c of d2.clips) {
      const r = setClipGain(d2, c.id, 0.5);
      if (!r.ok) throw new Error(r.reason);
      d2 = r.doc;
    }
    const quiet = renderProgram(d2, b.pcmOf);
    expect(quiet.overrange).toBe(false);
    expect(quiet.peak).toBeLessThanOrEqual(1);
  });
});

describe('效果修订号与历史：曲线/窗长/旁路可撤销重做，严格重放一致', () => {
  it('每次参数修改递增 effectVersion；逆操作完整复原', () => {
    const b = buildOverlap(2 * SR);
    const doc0 = addXf(b.doc, b.idA, b.idB, SR, 'linear');
    const xfId = doc0.crossfades[0].id;
    expect(doc0.crossfades[0].effectVersion).toBe(1);

    const curve = setCrossfadeCurve(doc0, xfId, 'equalPower');
    if (!curve.ok) throw new Error(curve.reason);
    expect(curve.doc.crossfades[0].effectVersion).toBe(2);
    const win = setCrossfadeWindow(curve.doc, xfId, SR / 2);
    if (!win.ok) throw new Error(win.reason);
    expect(win.doc.crossfades[0].effectVersion).toBe(3);

    // 逆操作（updated 反向）能还原到上一版本
    const inverted = invertChange(win.change);
    const restored = applyChange(win.doc, inverted);
    expect(restored.crossfades[0].effectVersion).toBe(2);
    expect(restored.crossfades[0].windowSamples).toBe(SR);
  });

  it('EditorHistory 中效果命令可撤销/重做，严格重放与差值回放逐字节一致', () => {
    const b = buildOverlap(2 * SR);
    const h = new EditorHistory(b.doc);
    const r1 = h.execute('新建淡化', {
      type: 'xfCreate', id: 'xf_fixed', firstClipId: b.idA, secondClipId: b.idB,
      curve: 'linear', windowSamples: SR, bypassed: false,
    });
    expect(r1.ok).toBe(true);
    const r2 = h.execute('切等功率', { type: 'xfCurve', xfId: 'xf_fixed', curve: 'equalPower' });
    expect(r2.ok).toBe(true);
    const r3 = h.execute('旁路', { type: 'xfBypass', xfId: 'xf_fixed', bypassed: true });
    expect(r3.ok).toBe(true);

    const afterAll = structuredClone(h.doc);
    h.undo();
    h.undo();
    expect(h.doc.crossfades[0].curve).toBe('linear');
    expect(h.doc.crossfades[0].bypassed).toBe(false);
    h.redo();
    h.redo();
    expect(h.doc.crossfades).toEqual(afterAll.crossfades);

    // seekTo 严格重放必须与当前一致（含确定性 id 与 effectVersion）
    const detail = h.seekTo(3);
    expect(detail.doc.crossfades).toEqual(afterAll.crossfades);
  });

  it('被拒绝的效果编辑不入历史、不改状态', () => {
    const b = buildOverlap(100);
    const h = new EditorHistory(b.doc);
    const bad = h.execute('非法淡化', {
      type: 'xfCreate', id: 'xf_bad', firstClipId: b.idA, secondClipId: b.idB,
      curve: 'linear', windowSamples: 1000, bypassed: false,
    });
    expect(bad.ok).toBe(false);
    expect(h.appliedCount).toBe(0);
    expect(h.doc.crossfades).toHaveLength(0);
  });
});

describe('向后兼容：旧版持久化文档没有 crossfades 字段也能打开与渲染', () => {
  it('normalizeDoc 补齐字段；无字段文档可构建计划、可渲染、可创建效果', () => {
    const b = buildOverlap(SR);
    const legacy = structuredClone(b.doc) as TimelineDoc;
    delete (legacy as Partial<TimelineDoc>).crossfades;
    expect(legacy.crossfades).toBeUndefined();

    // 直接对旧文档构建淡化计划与校验都不抛错
    expect(() => buildClipFadePlans(legacy)).not.toThrow();
    expect(validateCrossfadeDoc(legacy)).toBeNull();

    const normalized = normalizeDoc(legacy);
    expect(normalized.crossfades).toEqual([]);
    expect(legacy.crossfades).toBeUndefined(); // 不改入参

    // 规范化后能正常渲染并创建效果
    expect(() => renderProgram(normalized, b.pcmOf)).not.toThrow();
    const r = createCrossfade(normalized, {
      firstClipId: b.idA, secondClipId: b.idB, curve: 'linear', windowSamples: 100,
    });
    expect(r.ok).toBe(true);

    // 旧日志（检查点文档缺字段）经 EditorHistory 恢复不抛错
    const h = EditorHistory.fromLog({
      checkpoints: [{ step: 0, doc: legacy }],
      entries: [],
      rejections: [],
      cursor: 0,
    });
    expect(h.doc.crossfades).toEqual([]);
  });
});
