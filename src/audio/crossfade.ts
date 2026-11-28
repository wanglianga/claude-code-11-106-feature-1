/**
 * 交叉淡化纯领域逻辑：有效重叠、淡化窗定位、碰撞校验与增益曲线。
 *
 * 本模块只依赖 types，不依赖 timeline 引擎，避免与引擎形成循环引用；
 * 所有改变文档的操作（增删改交叉淡化、结构编辑后的重验）在 timeline.ts 中。
 *
 * 增益约定（N = windowSamples 为窗内样本数，j = 0..N-1，t = j/(N-1)）：
 * - 线性 linear：淡出侧 1-t，淡入侧 t
 * - 等功率 equalPower：淡出侧 cos(πt/2)，淡入侧 sin(πt/2)
 * - 首尾样本严格对应 t=0 与 t=1，端点值精确为 0/1（不保留 cos(π/2) 的浮点残差）
 *
 * 渲染设计（二选一中的选定方案，见 README「交叉淡化渲染设计」）：
 * - 线性曲线无三角求值，渲染器逐样本直接解析计算（零近似误差）；
 * - 等功率曲线复用一份归一化的 129 等距节点分段线性增益表（淡入淡出共用，
 *   淡出表即淡入表反转），把每窗 2N 次三角求值降为建表时的 128 次 sin；
 * - 表的逐样本绝对误差在 48kHz、1s/3s 窗上实测并断言 ≤ 0.0001，
 *   校验看全窗最大误差（单点越界即失败），不以平均误差代替。
 */
import { Clip, Crossfade, CrossfadeCurve, TimelineDoc, clipProgramRange } from './types';

/** 淡化窗最少样本数：至少容纳 t=0 与 t=1 两个端点 */
export const MIN_FADE_SAMPLES = 2;
/** 归一化增益表节点数（129 个等距节点 => 128 段），题给起点 */
export const LUT_NODES = 129;
/** 逐样本绝对误差上限：平均误差再小也不能抵销单点越界 */
export const GAIN_ERROR_TOLERANCE = 0.0001;

export type FadeSide = 'out' | 'in';

/** 节目时间轴上的整数样本区间（左闭右开） */
export interface SampleRegion {
  start: number;
  end: number;
  get length(): number;
}

class RegionImpl implements SampleRegion {
  constructor(
    readonly start: number,
    readonly end: number,
  ) {}
  get length(): number {
    return this.end - this.start;
  }
}

/** 两个片段在节目时间轴上的有效重叠；无重叠或同一片段返回 null */
export function programOverlap(a: Clip, b: Clip): SampleRegion | null {
  if (a.id === b.id) return null;
  const [aStart, aEnd] = clipProgramRange(a);
  const [bStart, bEnd] = clipProgramRange(b);
  const start = Math.max(aStart, bStart);
  const end = Math.min(aEnd, bEnd);
  if (end <= start) return null;
  return new RegionImpl(start, end);
}

/** 取文档中两个片段的有效重叠（任一不存在则 null） */
export function overlapOfClips(
  doc: TimelineDoc,
  firstClipId: string,
  secondClipId: string,
): SampleRegion | null {
  const a = doc.clips.find((c) => c.id === firstClipId);
  const b = doc.clips.find((c) => c.id === secondClipId);
  if (!a || !b) return null;
  return programOverlap(a, b);
}

/**
 * 淡化窗在节目时间轴上的位置：锚定在有效重叠的末端
 * （[overlap.end - N, overlap.end)），即两段口播接缝处。
 * 窗口完全落在重叠区内，因此两侧读取的源样本都不会越出各自的裁切范围。
 */
export function fadeWindowRegion(doc: TimelineDoc, xf: Crossfade): SampleRegion | null {
  const overlap = overlapOfClips(doc, xf.firstClipId, xf.secondClipId);
  if (!overlap) return null;
  if (xf.windowSamples < MIN_FADE_SAMPLES || xf.windowSamples > overlap.length) return null;
  return new RegionImpl(overlap.end - xf.windowSamples, overlap.end);
}

/**
 * 解析增益：渲染器对线性曲线逐样本使用；等功率曲线仅用于建表与精度核对。
 * 端点精确化：t<=0 / t>=1 直接给 0/1，避免 cos(π/2) 的 6e-17 级残差。
 */
export function analyticFadeGain(curve: CrossfadeCurve, t: number, side: FadeSide): number {
  if (t <= 0) return side === 'out' ? 1 : 0;
  if (t >= 1) return side === 'out' ? 0 : 1;
  if (curve === 'linear') return side === 'out' ? 1 - t : t;
  // equalPower
  return side === 'out' ? Math.cos((Math.PI * t) / 2) : Math.sin((Math.PI * t) / 2);
}

/**
 * 构建归一化等距节点增益表（t = i/(nodes-1)，i=0..nodes-1）。
 * 淡入与淡出共用同一组 sin 求值：out 表即 in 表的反转，
 * 因此一条等功率曲线建表只需 nodes-1 次三角求值（端点为精确常量）。
 */
export function buildFadeTable(
  curve: CrossfadeCurve,
  side: FadeSide,
  nodes: number = LUT_NODES,
): Float32Array {
  if (!Number.isInteger(nodes) || nodes < 2) throw new Error('增益表节点数必须为 >=2 的整数');
  const table = new Float32Array(nodes);
  for (let i = 0; i < nodes; i += 1) {
    const t = i / (nodes - 1);
    table[i] = analyticFadeGain(curve, t, side);
  }
  return table;
}

/**
 * 分段线性查表。边界守卫保证 t=0/1 精确落在端点节点上；
 * 其余位置先定位节点段再线性插值，绝不外推到表外。
 */
export function tableGainAt(table: Float32Array, t: number): number {
  const nodes = table.length;
  if (t <= 0) return table[0];
  if (t >= 1) return table[nodes - 1];
  const scaled = t * (nodes - 1);
  const i = Math.floor(scaled);
  if (i >= nodes - 1) return table[nodes - 1];
  const frac = scaled - i;
  return table[i] * (1 - frac) + table[i + 1] * frac;
}

/** 一条曲线单侧的精度核对结果 */
export interface PrecisionReport {
  curve: CrossfadeCurve;
  side: FadeSide;
  nodes: number;
  /** 核对的样本总数（全窗逐样本，非抽样） */
  samples: number;
  maxAbsError: number;
  /** 最大误差出现的样本下标 */
  maxErrorAt: number;
  meanAbsError: number;
  /** 端点误差（必须严格为 0） */
  endpointError: number;
  /** 节点接界处的最大误差 */
  boundaryMaxError: number;
  /** 每个节点段内部的最大误差（段数 = nodes-1） */
  perSegmentMax: Float32Array;
  withinTolerance: boolean;
}

/**
 * 在长度 N 的真实淡化窗上逐样本核对查表增益相对解析参考的绝对误差。
 * 偶数窗不假设存在 t=0.5：中点取中间相邻样本 j=N/2-1 与 j=N/2 的精确 t。
 */
export function verifyTablePrecision(
  curve: CrossfadeCurve,
  side: FadeSide,
  windowSamples: number,
  nodes: number = LUT_NODES,
): PrecisionReport {
  if (windowSamples < MIN_FADE_SAMPLES) throw new Error('窗长至少 2 个样本');
  const table = buildFadeTable(curve, side, nodes);
  const perSegmentMax = new Float32Array(nodes - 1);
  let maxAbsError = 0;
  let maxErrorAt = 0;
  let sumAbsError = 0;
  let endpointError = 0;
  let boundaryMaxError = 0;
  for (let j = 0; j < windowSamples; j += 1) {
    const t = j / (windowSamples - 1);
    const ref = analyticFadeGain(curve, t, side);
    const approx = tableGainAt(table, t);
    const err = Math.abs(approx - ref);
    if (err > maxAbsError) {
      maxAbsError = err;
      maxErrorAt = j;
    }
    sumAbsError += err;
    if (j === 0 || j === windowSamples - 1) endpointError = Math.max(endpointError, err);
    const seg = Math.min(nodes - 2, Math.floor(t * (nodes - 1)));
    if (err > perSegmentMax[seg]) perSegmentMax[seg] = err;
    // 节点接界：样本 t 恰好（或极接近）落在某个内部节点上
    const nodePos = t * (nodes - 1);
    if (Math.abs(nodePos - Math.round(nodePos)) < 1e-9 && j !== 0 && j !== windowSamples - 1) {
      boundaryMaxError = Math.max(boundaryMaxError, err);
    }
  }
  return {
    curve,
    side,
    nodes,
    samples: windowSamples,
    maxAbsError,
    maxErrorAt,
    meanAbsError: sumAbsError / windowSamples,
    endpointError,
    boundaryMaxError,
    perSegmentMax,
    withinTolerance: maxAbsError <= GAIN_ERROR_TOLERANCE && endpointError === 0,
  };
}

/**
 * 渲染期增益求值器：线性走解析（无三角、无近似），等功率走缓存的归一化 LUT。
 * 同时记录解析求值次数与三角求值次数，供验收脚本交代实际计算成本。
 */
export class FadeGainEvaluator {
  private cache = new Map<string, Float32Array>();
  analyticCalls = 0;
  trigEvaluations = 0;
  readonly lutNodes: number;

  constructor(lutNodes: number = LUT_NODES) {
    this.lutNodes = lutNodes;
  }

  private table(curve: CrossfadeCurve, side: FadeSide): Float32Array {
    const key = `${curve}:${side}:${this.lutNodes}`;
    let table = this.cache.get(key);
    if (!table) {
      // 等功率：只构建 sin（淡入）表，淡出由反转得到，省掉一半三角求值
      if (curve === 'equalPower' && side === 'out') {
        const inTable = this.table(curve, 'in');
        table = new Float32Array(inTable.length);
        for (let i = 0; i < inTable.length; i += 1) table[i] = inTable[inTable.length - 1 - i];
      } else {
        table = buildFadeTable(curve, side, this.lutNodes);
        if (curve === 'equalPower') this.trigEvaluations += this.lutNodes - 2; // 两端为精确常量
      }
      this.cache.set(key, table);
    }
    return table;
  }

  /** 窗内第 j 个样本的增益（j ∈ [0, N-1]） */
  gainAt(curve: CrossfadeCurve, side: FadeSide, j: number, windowSamples: number): number {
    const t = j / (windowSamples - 1);
    if (curve === 'linear') {
      this.analyticCalls += 1;
      return analyticFadeGain('linear', t, side);
    }
    this.analyticCalls += 1; // 归一化 t 的定位与插值每样本一次
    return tableGainAt(this.table(curve, side), t);
  }
}

/** 单个片段在某个交叉淡化中的角色与窗口 */
export interface ClipFadePlan {
  xfId: string;
  clipId: string;
  side: FadeSide;
  curve: CrossfadeCurve;
  bypassed: boolean;
  /** 节目样本区间（左闭右开） */
  start: number;
  end: number;
  windowSamples: number;
}

/**
 * 为文档中每个片段构建淡化计划（旁路效果不产出计划）。
 * 结构不变量由 validateCrossfadeDoc 保证：同一片段同一样本至多命中一个计划，
 * 渲染器据此逐样本至多乘一次淡化增益，不存在悄悄复乘。
 */
export function buildClipFadePlans(doc: TimelineDoc): Map<string, ClipFadePlan[]> {
  const plans = new Map<string, ClipFadePlan[]>();
  for (const xf of doc.crossfades ?? []) {
    if (xf.bypassed) continue;
    const region = fadeWindowRegion(doc, xf);
    if (!region) continue; // 不变量正常时不会发生；防御性跳过
    const push = (clipId: string, side: FadeSide) => {
      const list = plans.get(clipId) ?? [];
      list.push({
        xfId: xf.id,
        clipId,
        side,
        curve: xf.curve,
        bypassed: false,
        start: region.start,
        end: region.end,
        windowSamples: xf.windowSamples,
      });
      plans.set(clipId, list);
    };
    push(xf.firstClipId, 'out');
    push(xf.secondClipId, 'in');
  }
  for (const list of plans.values()) list.sort((a, b) => a.start - b.start);
  return plans;
}

/**
 * 全文档交叉淡化不变量校验。结构编辑（移动/裁短/拆分/删除）后在同一次编辑内重验，
 * 任一效果非法 => 整次编辑拒绝，文档保持原样，不产生“存了再说”的失效效果。
 *
 * 规则：
 * 1. 两个片段都存在且不同；淡化窗 N >= 2 且不超过有效重叠长度；
 * 2. 几何规则对旁路效果同样生效（旁路只静音效果，不允许保存失效几何，
 *    因此取消旁路时无需补救）；
 * 3. 同一片段至多承担一个淡入（second 侧）与一个淡出（first 侧）；
 * 4. 同一片段上的两个活动淡化窗相碰（含首尾相邻，没有全增益样本间隔）即拒绝，
 *    要求缩短窗口，绝不允许两个淡化增益在同一样本上复乘。
 */
export function validateCrossfadeDoc(doc: TimelineDoc): string | null {
  const clipById = new Map(doc.clips.map((c) => [c.id, c]));
  const crossfades = doc.crossfades ?? [];
  const active = crossfades.filter((xf) => !xf.bypassed);

  for (const xf of crossfades) {
    const a = clipById.get(xf.firstClipId);
    const b = clipById.get(xf.secondClipId);
    if (!a || !b) return `交叉淡化 ${xf.id} 引用的片段已不存在，编辑被整次拒绝`;
    if (a.id === b.id) return `交叉淡化 ${xf.id} 必须连接两个不同片段`;
    if (!Number.isInteger(xf.windowSamples) || xf.windowSamples < MIN_FADE_SAMPLES) {
      return `交叉淡化 ${xf.id} 的窗口至少 ${MIN_FADE_SAMPLES} 个样本`;
    }
    const overlap = programOverlap(a, b);
    if (!overlap) return `交叉淡化 ${xf.id} 的两个片段已无有效重叠，请缩短或删除该效果`;
    if (xf.windowSamples > overlap.length) {
      return (
        `交叉淡化 ${xf.id} 的窗口 ${xf.windowSamples} 样本超过有效重叠 ${overlap.length} 样本，` +
        '请缩短窗口或拖回重叠'
      );
    }
    if (xf.curve !== 'linear' && xf.curve !== 'equalPower') {
      return `交叉淡化 ${xf.id} 的曲线类型非法`;
    }
  }

  // 角色唯一性与窗口碰撞只针对活动效果
  const roles = new Map<string, { ins: string[]; outs: string[] }>();
  const ensureRole = (clipId: string) => {
    let r = roles.get(clipId);
    if (!r) {
      r = { ins: [], outs: [] };
      roles.set(clipId, r);
    }
    return r;
  };
  for (const xf of active) {
    const rOut = ensureRole(xf.firstClipId);
    if (rOut.outs.length > 0) {
      return `片段 ${xf.firstClipId} 已有一个淡出窗，新交叉淡化被拒绝，请先缩短或删除原窗口`;
    }
    rOut.outs.push(xf.id);
    const rIn = ensureRole(xf.secondClipId);
    if (rIn.ins.length > 0) {
      return `片段 ${xf.secondClipId} 已有一个淡入窗，新交叉淡化被拒绝，请先缩短或删除原窗口`;
    }
    rIn.ins.push(xf.id);
  }

  const windows = new Map<string, Array<{ xfId: string; region: SampleRegion }>>();
  for (const xf of active) {
    const region = fadeWindowRegion(doc, xf);
    if (!region) return `交叉淡化 ${xf.id} 的淡化窗无法落在有效重叠内`;
    for (const clipId of [xf.firstClipId, xf.secondClipId]) {
      const list = windows.get(clipId) ?? [];
      for (const other of list) {
        // 半开区间相碰（含相邻）：不存在至少一个全增益样本间隔即拒绝
        if (region.start < other.region.end && other.region.start < region.end) {
          return (
            `片段 ${clipId} 上的前后淡化窗相交（${xf.id} 与 ${other.xfId}），` +
            '拒绝复乘，请缩短其中一个窗口'
          );
        }
        if (region.start === other.region.end || other.region.start === region.end) {
          return (
            `片段 ${clipId} 上的前后淡化窗首尾相碰（${xf.id} 与 ${other.xfId}），` +
            '中间没有全增益样本，请缩短窗口'
          );
        }
      }
      list.push({ xfId: xf.id, region });
      windows.set(clipId, list);
    }
  }
  return null;
}
