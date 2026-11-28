/**
 * 节目渲染：试听与导出共用的唯一混音入口，严格解析每条片段引用。
 *
 * - 逐片段读取素材 [sourceStart, sourceEnd) 的原始 PCM，乘增益后累加到节目 [start, ...)
 * - 重叠片段在同一样本上按增益相加；无素材覆盖的样本保持 0
 * - 渲染在给定的“快照”上同步计算；异步分块仅让出事件循环，期间文档被替换也不影响本次结果
 * - 峰值 |peak| > 1 即超幅，导出必须拒绝并要求调整增益，绝不悄悄截顶
 */
import type { Clip, MaterialMeta, TimelineDoc } from './types';
import { clipLength } from './types';
import { checkClipIntegrity, programLength } from './timeline';
import { FadeGainEvaluator, buildClipFadePlans, type ClipFadePlan } from './crossfade';

export interface RenderResult {
  pcm: Float32Array;
  /** 最大绝对幅值（浮点，读取实际渲染 PCM，不用波形概览代替） */
  peak: number;
  /** 峰值出现的样本位置 */
  peakAt: number;
  /** 是否超出 16 位 PCM 可表示范围（|peak| > 1） */
  overrange: boolean;
  lengthSamples: number;
  /** 本次渲染淡化增益的实际计算成本（解析求值/三角求值/节点数） */
  fadeCost: { analyticCalls: number; trigEvaluations: number; lutNodes: number };
}

export type PcmLookup = (materialId: string) => Float32Array;

/**
 * 计算某个片段在局部样本 k 处的淡化乘益。
 * 不变量保证同一片段的活动淡化窗互不相交（相碰即被引擎拒绝），
 * 因此这里至多命中一个计划；即便防御性相乘，也不会出现“悄悄复乘”。
 * 淡化窗完全落在片段节目区间内，源下标 sourceStart+k 永不越出裁切范围。
 */
function fadeMultiplierAt(
  plans: ClipFadePlan[] | undefined,
  programSample: number,
  evaluator: FadeGainEvaluator,
): number {
  if (!plans || plans.length === 0) return 1;
  let mul = 1;
  for (const p of plans) {
    if (programSample < p.start || programSample >= p.end) continue;
    const j = programSample - p.start;
    mul *= evaluator.gainAt(p.curve, p.side, j, p.windowSamples);
  }
  return mul;
}

/** 简单的代次令牌：工程切换/再次编辑时作废旧任务 */
export class TaskToken {
  private cancelled = false;
  cancel(): void {
    this.cancelled = true;
  }
  get isCancelled(): boolean {
    return this.cancelled;
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 同步渲染（小工程与测试使用） */
export function renderProgram(doc: TimelineDoc, pcmOf: PcmLookup): RenderResult {
  const problems = checkClipIntegrity(doc);
  if (problems.length > 0) throw new Error(`时间线完整性校验失败: ${problems.join('；')}`);

  const length = programLength(doc);
  const out = new Float32Array(length);
  const matLen = new Map(doc.materials.map((m) => [m.id, m.sampleCount]));
  const fadePlans = buildClipFadePlans(doc);
  const evaluator = new FadeGainEvaluator();

  for (const clip of doc.clips) {
    const src = pcmOf(clip.materialId);
    const total = matLen.get(clip.materialId)!;
    if (src.length < total) {
      throw new Error(`素材 ${clip.materialId} 的 PCM 未就绪或长度不符`);
    }
    const len = clipLength(clip);
    const plans = fadePlans.get(clip.id);
    for (let k = 0; k < len; k += 1) {
      // 只读取 [sourceStart, sourceEnd) 内的源样本；淡化窗外乘益为 1
      const fade = fadeMultiplierAt(plans, clip.start + k, evaluator);
      out[clip.start + k] += src[clip.sourceStart + k] * clip.gain * fade;
    }
  }

  let peak = 0;
  let peakAt = 0;
  for (let i = 0; i < out.length; i += 1) {
    const a = Math.abs(out[i]);
    if (a > peak) {
      peak = a;
      peakAt = i;
    }
  }
  return {
    pcm: out,
    peak,
    peakAt,
    overrange: peak > 1,
    lengthSamples: length,
    fadeCost: {
      analyticCalls: evaluator.analyticCalls,
      trigEvaluations: evaluator.trigEvaluations,
      lutNodes: evaluator.lutNodes,
    },
  };
}

/**
 * 异步分块渲染：每处理一批片段让出事件循环，支持令牌取消。
 * 工程切换或再次编辑后，旧令牌被取消，其结果绝不回写当前时间线。
 */
export async function renderProgramAsync(
  doc: TimelineDoc,
  pcmOf: PcmLookup,
  token: TaskToken,
  onProgress?: (done: number, total: number) => void,
): Promise<RenderResult> {
  const problems = checkClipIntegrity(doc);
  if (problems.length > 0) throw new Error(`时间线完整性校验失败: ${problems.join('；')}`);

  const length = programLength(doc);
  const out = new Float32Array(length);
  const matLen = new Map(doc.materials.map((m) => [m.id, m.sampleCount]));
  const clips: Clip[] = doc.clips;
  const fadePlans = buildClipFadePlans(doc);
  const evaluator = new FadeGainEvaluator();
  const BATCH = 8;

  for (let b = 0; b < clips.length; b += BATCH) {
    if (token.isCancelled) throw new DOMException('渲染任务已被新编辑取代', 'AbortError');
    const slice = clips.slice(b, b + BATCH);
    for (const clip of slice) {
      const src = pcmOf(clip.materialId);
      const total = matLen.get(clip.materialId)!;
      if (src.length < total) throw new Error(`素材 ${clip.materialId} 的 PCM 未就绪`);
      const len = clipLength(clip);
      const plans = fadePlans.get(clip.id);
      for (let k = 0; k < len; k += 1) {
        const fade = fadeMultiplierAt(plans, clip.start + k, evaluator);
        out[clip.start + k] += src[clip.sourceStart + k] * clip.gain * fade;
      }
    }
    onProgress?.(Math.min(b + BATCH, clips.length), clips.length);
    await yieldToEventLoop();
  }

  let peak = 0;
  let peakAt = 0;
  for (let i = 0; i < out.length; i += 1) {
    const a = Math.abs(out[i]);
    if (a > peak) {
      peak = a;
      peakAt = i;
    }
  }
  return {
    pcm: out,
    peak,
    peakAt,
    overrange: peak > 1,
    lengthSamples: length,
    fadeCost: {
      analyticCalls: evaluator.analyticCalls,
      trigEvaluations: evaluator.trigEvaluations,
      lutNodes: evaluator.lutNodes,
    },
  };
}

/**
 * 导出快照：固定本次导出所依据的音频引用与编辑状态。
 * 导出启动后即使继续编辑，也只影响下一次导出。
 */
export interface ExportSnapshot {
  doc: TimelineDoc;
  materialRefs: Array<Pick<MaterialMeta, 'id' | 'sampleCount' | 'kind'>>;
  lengthSamples: number;
  clipCount: number;
}

export function buildExportSnapshot(doc: TimelineDoc): ExportSnapshot {
  return {
    doc: structuredClone(doc),
    materialRefs: doc.materials.map((m) => ({
      id: m.id,
      sampleCount: m.sampleCount,
      kind: m.kind,
    })),
    lengthSamples: programLength(doc),
    clipCount: doc.clips.length,
  };
}

/** 波形峰值概览：每桶记录 min/max，供界面异步绘制，支持令牌取消 */
export async function computeWaveformPeaks(
  pcm: Float32Array,
  buckets: number,
  token: TaskToken,
): Promise<Float32Array> {
  const out = new Float32Array(buckets * 2); // 偶数位 min，奇数位 max
  const bucketSize = Math.max(1, Math.floor(pcm.length / buckets));
  for (let b = 0; b < buckets; b += 1) {
    if (token.isCancelled) throw new DOMException('波形任务已取消', 'AbortError');
    const start = b * bucketSize;
    const end = Math.min(pcm.length, start + bucketSize);
    let min = 0;
    let max = 0;
    for (let i = start; i < end; i += 1) {
      const v = pcm[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    out[b * 2] = min;
    out[b * 2 + 1] = max;
    if (b % 256 === 0) await yieldToEventLoop();
  }
  return out;
}
