/**
 * 核心领域模型。
 *
 * 所有内部位置一律使用“整数样本”，区间一律左闭右开 [start, end)。
 * 秒数只出现在界面展示层（见 formatSeconds），引擎不接受浮点秒作为位置。
 */

export const SAMPLE_RATE = 48000;

/** 素材种类：三类代码生成素材 + 用户导入的 WAV */
export type MaterialKind = 'voice' | 'marker' | 'music' | 'imported';

export interface MaterialMeta {
  id: string;
  name: string;
  kind: MaterialKind;
  /** PCM 样本总数；素材本身永不被剪辑修改 */
  sampleCount: number;
  createdAt: number;
}

/** 素材 = 元数据 + 不可变单声道浮点 PCM（-1..1，48kHz） */
export interface Material extends MaterialMeta {
  pcm: Float32Array;
}

/**
 * 片段：对素材的“引用”，不复制任何 PCM。
 * - materialId 指向素材
 * - [sourceStart, sourceEnd) 为源样本区间（左闭右开，整数）
 * - start 为该片段第一个输出样本在节目中的位置（整数）
 * - gain 为线性增益，混音时逐样本相乘
 * 同一素材可被任意多个片段引用。
 */
export interface Clip {
  id: string;
  trackId: string;
  materialId: string;
  sourceStart: number;
  sourceEnd: number;
  start: number;
  gain: number;
}

export interface Track {
  id: string;
  name: string;
  /** 锁轨：任何会改动该轨片段的操作都必须整次拒绝 */
  locked: boolean;
  /** 界面用颜色 */
  color: string;
}

/** 交叉淡化曲线：线性（1-t/t）或等功率（cos(πt/2)、sin(πt/2)） */
export type CrossfadeCurve = 'linear' | 'equalPower';

/**
 * 交叉淡化效果：两个片段在节目重叠区内的接缝处理。
 *
 * 效果参数与素材 PCM 分开保存（素材永远不可变），并随 TimelineDoc 持久化：
 * - firstClipId 为淡出侧（增益从 1 → 0），secondClipId 为淡入侧（0 → 1）
 * - windowSamples 为淡化窗样本数 N，约束 N >= 2，且窗口必须完全落在有效重叠内
 * - 窗内第 j 个样本的归一化位置 t = j/(N-1)，首尾样本严格对应 t=0 与 t=1
 * - bypassed 为旁路试听：渲染/播放完全忽略本效果，接缝回到硬切叠加
 * - effectVersion 每次参数变更递增，供代次校验，后台旧结果不得覆盖当前曲线
 */
export interface Crossfade {
  id: string;
  firstClipId: string;
  secondClipId: string;
  curve: CrossfadeCurve;
  windowSamples: number;
  bypassed: boolean;
  effectVersion: number;
}

/** 时间线文档：可序列化、可整体持久化的编辑状态 */
export interface TimelineDoc {
  tracks: Track[];
  clips: Clip[];
  /** 交叉淡化效果集合；与素材 PCM 分离，仅保存参数与效果修订号 */
  crossfades: Crossfade[];
  materials: MaterialMeta[];
  programName: string;
}

/** 整数样本转秒，仅用于界面阅读 */
export function samplesToSeconds(samples: number): number {
  return samples / SAMPLE_RATE;
}

/** 界面输入的秒转整数样本（四舍五入到最近样本） */
export function secondsToSamples(seconds: number): number {
  return Math.round(seconds * SAMPLE_RATE);
}

export function formatSeconds(samples: number): string {
  return (samples / SAMPLE_RATE).toFixed(3) + ' s';
}

export function clipLength(clip: Clip): number {
  return clip.sourceEnd - clip.sourceStart;
}

/** 片段在节目中占用的输出区间（左闭右开） */
export function clipProgramRange(clip: Clip): [number, number] {
  return [clip.start, clip.start + clipLength(clip)];
}

let idCounter = 0;
/** 生成稳定标识；同一浏览器会话内唯一，持久化后也稳定不变 */
export function makeId(prefix: string): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

export function isIntSample(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}
