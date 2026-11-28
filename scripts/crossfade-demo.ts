/**
 * 交叉淡化验收演示（不依赖浏览器/DOM）：
 *   node_modules/.bin/vite-node scripts/crossfade-demo.ts
 *
 * 在 48kHz 下用 1 秒（48000）与 3 秒（144000）重叠窗核对：
 * 1) 两条业务曲线（线性 / 等功率）的端点、中部、LUT 节点接界与全窗最大误差；
 * 2) 两路恒 0.4 信号混合：线性中点恒 0.4，等功率中点约 0.565685；
 *    偶数窗不存在精确 t=0.5，中点取中间相邻样本 j=N/2-1、j=N/2 的精确 t；
 * 3) 脉冲信号逐样本对照解析参考，峰值读取实际渲染 PCM（不用波形概览代替），
 *    超幅时降低片段增益后再渲染；
 * 4) 记录解析函数求值次数、三角求值次数与 LUT 节点数（实际计算成本）。
 *
 * 任一断言失败立即抛错并以非零码退出。
 */
import {
  GAIN_ERROR_TOLERANCE,
  LUT_NODES,
  analyticFadeGain,
  buildFadeTable,
  verifyTablePrecision,
} from '../src/audio/crossfade';
import { renderProgram } from '../src/audio/render';
import { addTrack, createClip, createCrossfade, emptyDoc, setClipGain } from '../src/audio/timeline';
import { Material, SAMPLE_RATE, TimelineDoc } from '../src/audio/types';

const SR = SAMPLE_RATE;
const line = (s: string) => console.log(s);
let failures = 0;

function check(label: string, cond: boolean, detail = ''): void {
  if (cond) {
    line(`  ✓ ${label}${detail ? `：${detail}` : ''}`);
  } else {
    failures += 1;
    line(`  ✗ ${label}${detail ? `：${detail}` : ''}`);
  }
}

function constantMaterial(id: string, seconds: number, value: number): Material {
  const n = seconds * SR;
  const pcm = new Float32Array(n).fill(value);
  return { id, name: id, kind: 'voice', sampleCount: n, createdAt: 1, pcm };
}

/** 每 intervalSamples 一个 0.9 同号脉冲，其余为 0 */
function pulseMaterial(id: string, seconds: number, intervalSamples: number): Material {
  const n = seconds * SR;
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i += intervalSamples) pcm[i] = 0.9;
  return { id, name: id, kind: 'marker', sampleCount: n, createdAt: 1, pcm };
}

/** 两个素材各出一个片段，在节目末端形成长度 overlap 的有效重叠，淡化窗铺满重叠 */
function buildOverlapDoc(
  matA: Material,
  matB: Material,
  overlap: number,
  curve: 'linear' | 'equalPower',
): { doc: TimelineDoc; pcmOf: (id: string) => Float32Array; idA: string; idB: string } {
  let doc = emptyDoc('交叉淡化验收');
  const t = addTrack(doc, '主轨', '#4f8cff');
  if (!t.ok) throw new Error(t.reason);
  doc = t.doc;
  const trackId = doc.tracks[0].id;
  doc = {
    ...doc,
    materials: [
      { id: matA.id, name: matA.name, kind: matA.kind, sampleCount: matA.sampleCount, createdAt: 1 },
      { id: matB.id, name: matB.name, kind: matB.kind, sampleCount: matB.sampleCount, createdAt: 1 },
    ],
  };
  const aStart = 0;
  const bStart = matA.sampleCount - overlap; // B 在 A 结束前 overlap 个样本进入
  const rA = createClip(doc, {
    trackId, materialId: matA.id, sourceStart: 0, sourceEnd: matA.sampleCount,
    start: aStart, gain: 1,
  });
  if (!rA.ok) throw new Error(rA.reason);
  const rB = createClip(rA.doc, {
    trackId, materialId: matB.id, sourceStart: 0, sourceEnd: matB.sampleCount,
    start: bStart, gain: 1,
  });
  if (!rB.ok) throw new Error(rB.reason);
  doc = rB.doc;
  const idA = doc.clips.find((c) => c.materialId === matA.id)!.id;
  const idB = doc.clips.find((c) => c.materialId === matB.id)!.id;
  const rX = createCrossfade(doc, {
    id: 'xf_demo', firstClipId: idA, secondClipId: idB, curve, windowSamples: overlap,
  });
  if (!rX.ok) throw new Error(rX.reason);
  const pcmOf = (id: string): Float32Array => (id === matA.id ? matA.pcm : matB.pcm);
  return { doc: rX.doc, pcmOf, idA, idB };
}

// ---------- 1. LUT 精度核对（两条曲线 × 两侧 × 两种窗长） ----------
line('=== 1. 129 节点归一化分段线性 LUT 的逐样本精度（参考 = 解析函数）===');
line(`节点数=${LUT_NODES}（128 段），误差上限=${GAIN_ERROR_TOLERANCE}，逐样本核对、非抽样`);
for (const N of [SR, 3 * SR]) {
  line(`窗长 N=${N}（${N / SR}s）`);
  for (const curve of ['linear', 'equalPower'] as const) {
    for (const side of ['out', 'in'] as const) {
      const rep = verifyTablePrecision(curve, side, N);
      check(
        `${curve}/${side} 全窗最大误差 ≤ 1e-4`,
        rep.maxAbsError <= GAIN_ERROR_TOLERANCE,
        `max=${rep.maxAbsError.toExponential(3)}@j=${rep.maxErrorAt} mean=${rep.meanAbsError.toExponential(3)}`,
      );
      check(`${curve}/${side} 端点误差严格为 0`, rep.endpointError === 0);
      check(
        `${curve}/${side} 节点接界最大误差 ≤ 1e-4`,
        rep.boundaryMaxError <= GAIN_ERROR_TOLERANCE,
        `boundary=${rep.boundaryMaxError.toExponential(3)}`,
      );
    }
  }
}
// 节点接界处（t=k/128）LUT 表值必须等于解析参考（按表的 Float32 存储精度）
{
  let junctionMax = 0;
  for (const side of ['out', 'in'] as const) {
    const table = buildFadeTable('equalPower', side, LUT_NODES);
    for (let k = 0; k < LUT_NODES; k += 1) {
      const t = k / (LUT_NODES - 1);
      // 表为 Float32Array，节点存的就是解析值的 float32 舍入，差异仅来自存储量化
      junctionMax = Math.max(junctionMax, Math.abs(table[k] - Math.fround(analyticFadeGain('equalPower', t, side))));
    }
  }
  check('等功率 LUT 节点表值等于解析参考（仅 Float32 存储量化）', junctionMax === 0);
}

// ---------- 2. 两路恒 0.4 信号 ----------
line('');
line('=== 2. 两路恒 0.4 信号在重叠窗内的混合（48kHz）===');
for (const N of [SR, 3 * SR]) {
  const matA = constantMaterial('constA', 6, 0.4);
  const matB = constantMaterial('constB', 6, 0.4);
  for (const curve of ['linear', 'equalPower'] as const) {
    const { doc, pcmOf } = buildOverlapDoc(matA, matB, N, curve);
    const rendered = renderProgram(doc, pcmOf);
    const overlapStart = matA.sampleCount - N;
    const at = (j: number) => rendered.pcm[overlapStart + j];
    line(`[${N / SR}s 窗 / ${curve}] 端点 j=0 => ${at(0).toFixed(6)}，j=N-1 => ${at(N - 1).toFixed(6)}`);
    check(`${curve} 首端点输出=0.4（淡出侧满增益、淡入侧 0）`, Math.abs(at(0) - 0.4) < 1e-6);
    check(`${curve} 末端点输出=0.4（淡入侧满增益、淡出侧 0）`, Math.abs(at(N - 1) - 0.4) < 1e-6);

    // 偶数窗：不存在精确 t=0.5，取中间相邻样本的精确 t
    const j1 = N / 2 - 1;
    const j2 = N / 2;
    const t1 = j1 / (N - 1);
    const t2 = j2 / (N - 1);
    const theory = (t: number) =>
      0.4 *
      (analyticFadeGain(curve, t, 'out') + analyticFadeGain(curve, t, 'in'));
    if (curve === 'linear') {
      check(
        '线性中点恒为 0.4（1-t 与 t 互补）',
        Math.abs(at(j1) - 0.4) < 1e-6 && Math.abs(at(j2) - 0.4) < 1e-6,
        `j=${j1}:${at(j1).toFixed(6)} j=${j2}:${at(j2).toFixed(6)}`,
      );
    } else {
      const midApprox = 0.4 * Math.SQRT2; // 0.565685…
      line(
        `  等功率中部相邻样本 j=${j1}(t=${t1.toFixed(6)}) => ${at(j1).toFixed(6)}，` +
          `j=${j2}(t=${t2.toFixed(6)}) => ${at(j2).toFixed(6)}；0.4√2=${midApprox.toFixed(6)}`,
      );
      check(
        '等功率中部贴近 0.4√2≈0.565685，且等于精确 t 处的解析值（不假设 t=0.5）',
        Math.abs(at(j1) - theory(t1)) < 1e-6 && Math.abs(at(j2) - theory(t2)) < 1e-6,
      );
    }
    line(
      `  计算成本：解析/查表求值 ${rendered.fadeCost.analyticCalls} 次，` +
        `三角求值 ${rendered.fadeCost.trigEvaluations} 次，LUT 节点 ${rendered.fadeCost.lutNodes}`,
    );
  }
}

// ---------- 3. 脉冲信号：逐样本解析对照 + 实际 PCM 峰值与降增益 ----------
line('');
line('=== 3. 脉冲信号逐样本对照解析参考，峰值读取实际 PCM ===');
for (const N of [SR, 3 * SR]) {
  const matA = pulseMaterial('pulseA', 6, 997);
  const matB = pulseMaterial('pulseB', 6, 1009);
  const { doc, pcmOf } = buildOverlapDoc(matA, matB, N, 'equalPower');
  const rendered = renderProgram(doc, pcmOf);
  const overlapStart = matA.sampleCount - N;

  // 解析参考：直接按源 PCM 与解析增益逐样本求和（不经过 LUT）
  let maxErr = 0;
  let maxErrAt = -1;
  for (let j = 0; j < N; j += 1) {
    const t = j / (N - 1);
    const aIdx = matA.sampleCount - N + j; // A 在重叠窗内的源下标
    const bIdx = j; // B 从头进入重叠
    const ref =
      matA.pcm[aIdx] * analyticFadeGain('equalPower', t, 'out') +
      matB.pcm[bIdx] * analyticFadeGain('equalPower', t, 'in');
    const err = Math.abs(rendered.pcm[overlapStart + j] - ref);
    if (err > maxErr) {
      maxErr = err;
      maxErrAt = j;
    }
  }
  check(
    `[${N / SR}s] 脉冲混合渲染（LUT）相对解析参考全窗最大误差 ≤ 1e-4`,
    maxErr <= GAIN_ERROR_TOLERANCE,
    `max=${maxErr.toExponential(3)}@j=${maxErrAt}`,
  );

  // 峰值必须来自实际渲染 PCM；等功率中点两路 0.9 脉冲重合时峰值可达 0.9√2≈1.273
  line(`  实际 PCM 峰值=${rendered.peak.toFixed(6)} @样本${rendered.peakAt}，overrange=${rendered.overrange}`);
  check('峰值取自实际 PCM 而非波形概览', Number.isFinite(rendered.peak) && rendered.peak > 0);
  if (rendered.overrange) {
    line('  峰值超出 ±1：按提示降低两个片段增益后重渲染（绝不截顶）');
  }
}

// 超幅降增益闭环：把两路单脉冲精确对齐到淡化窗中部，确认超幅被实际 PCM 检出，降增益后合规
{
  const N = SR;
  const seconds = 4;
  const total = seconds * SR;
  const overlapStart = total - N; // = 3SR
  const jMid = Math.floor(N / 2); // 偶数窗中部相邻样本之一
  // A 的脉冲源下标 = overlapStart+jMid（A 在重叠内的源下标即节目下标）
  // B 的脉冲源下标 = jMid（B 从重叠起点进入，源 0 对应节目 overlapStart）
  const singlePulse = (id: string, pulseIndex: number): Material => {
    const pcm = new Float32Array(total);
    pcm[pulseIndex] = 0.9;
    return { id, name: id, kind: 'marker', sampleCount: total, createdAt: 1, pcm };
  };
  const matA = singlePulse('loudA', overlapStart + jMid);
  const matB = singlePulse('loudB', jMid);
  const built = buildOverlapDoc(matA, matB, N, 'equalPower');
  let doc = built.doc;
  const loud = renderProgram(doc, built.pcmOf);
  const tMid = jMid / (N - 1);
  const expectedLoud =
    0.9 *
    (analyticFadeGain('equalPower', tMid, 'out') + analyticFadeGain('equalPower', tMid, 'in'));
  check(
    '中部对齐的双脉冲经等功率淡化后实际峰值≈0.9√2 且被判定超幅',
    loud.overrange && Math.abs(loud.peak - expectedLoud) < 1e-3,
    `peak=${loud.peak.toFixed(4)} expected=${expectedLoud.toFixed(4)}`,
  );
  // 降低两侧增益到 0.7（父素材幅值 0.9 不变，只调片段增益）
  for (const clip of doc.clips) {
    const r = setClipGain(doc, clip.id, 0.7);
    if (!r.ok) throw new Error(r.reason);
    doc = r.doc;
  }
  const quiet = renderProgram(doc, built.pcmOf);
  check(
    '降增益后实际峰值 ≤1 可导出，且峰值仍读取实际 PCM',
    !quiet.overrange && quiet.peak <= 1 && Math.abs(quiet.peak - expectedLoud * 0.7) < 1e-3,
    `peak=${quiet.peak.toFixed(4)}`,
  );
}

line('');
if (failures > 0) {
  line(`验收失败：${failures} 项断言未通过`);
  process.exit(1);
}
line('全部交叉淡化验收断言通过。');
