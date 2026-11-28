/**
 * 代码生成素材：不依赖任何外部音频文件，全部确定性合成（48kHz 单声道浮点 PCM）。
 *
 * - 口播替代音 voice：带共振峰包络的浊音基频 + 音节节奏，模拟“嗯/啊”替代口播
 * - 短音标记 marker：短促脉冲/滴答，用于时间点标记与测试脉冲
 * - 音乐 music：多正弦叠加的柔和循环乐段 + 慢速颤音
 */
import { Material, SAMPLE_RATE } from './types';

let generatedCounter = 0;

function makeMeta(
  kind: Material['kind'],
  name: string,
  sampleCount: number,
): { id: string; name: string; kind: Material['kind']; sampleCount: number; createdAt: number } {
  generatedCounter += 1;
  return {
    id: `gen_${kind}_${generatedCounter}_${Math.floor(performance.now())}`,
    name,
    kind,
    sampleCount,
    createdAt: Date.now(),
  };
}

/** 确定性伪随机（线性同余），让生成内容可复现 */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/**
 * 口播替代音：基频在 110~160Hz 间按音节滑动，叠加 2/3 次谐波与共振峰包络，
 * 音节边界用短淡入淡出避免爆音。
 */
export function generateVoice(seconds = 12, seed = 7): Material {
  const n = Math.round(seconds * SAMPLE_RATE);
  const pcm = new Float32Array(n);
  const rand = lcg(seed);
  const syllableSamples = Math.round(SAMPLE_RATE * 0.4); // 每音节 0.4s
  const baseFreqs = [110, 124, 138, 152, 128, 116];
  for (let i = 0; i < n; i += 1) {
    const syllable = Math.floor(i / syllableSamples);
    const local = (i % syllableSamples) / syllableSamples;
    const f0 = baseFreqs[syllable % baseFreqs.length] * (1 + 0.02 * Math.sin(local * Math.PI * 2));
    const t = i / SAMPLE_RATE;
    const phase = 2 * Math.PI * f0 * t;
    // 共振峰式包络：音节内渐强再减弱
    const env = Math.sin(Math.PI * local) ** 2;
    const breath = (rand() - 0.5) * 0.05;
    const v =
      env *
      (0.55 * Math.sin(phase) +
        0.28 * Math.sin(2 * phase + 0.7) +
        0.14 * Math.sin(3 * phase + 1.3) +
        breath);
    pcm[i] = v * 0.8;
  }
  return { ...makeMeta('voice', `口播替代音 ${seconds}s`, n), pcm };
}

/**
 * 短音标记：在每个 pulseInterval 处放一个快速衰减的双周期脉冲（滴答声）。
 * 脉冲位置可被测试用于精确核对删段位置与接缝。
 */
export function generateMarker(
  seconds = 2,
  pulseInterval = 0.5,
  seed = 13,
): Material & { pulsePositions: number[] } {
  const n = Math.round(seconds * SAMPLE_RATE);
  const pcm = new Float32Array(n);
  const rand = lcg(seed);
  const pulsePositions: number[] = [];
  const interval = Math.round(pulseInterval * SAMPLE_RATE);
  for (let p = 0; p < n; p += interval) {
    pulsePositions.push(p);
    const sign = rand() > 0.5 ? 1 : -1;
    // 双周期 880Hz 脉冲，6ms 指数衰减
    const pulseLen = Math.min(Math.round(0.006 * SAMPLE_RATE), n - p);
    for (let k = 0; k < pulseLen; k += 1) {
      const decay = Math.exp(-k / (SAMPLE_RATE * 0.0015));
      pcm[p + k] = sign * 0.9 * decay * Math.sin((2 * Math.PI * 880 * k) / SAMPLE_RATE);
    }
  }
  return { ...makeMeta('marker', `短音标记 ${seconds}s`, n), pcm, pulsePositions };
}

/**
 * 音乐：A 小调和弦琶音（A3/C4/E4/A4）+ 颤音与缓慢音量起伏，整体电平较低，
 * 便于与人声叠加时检验“按增益相加”。
 */
export function generateMusic(seconds = 16, seed = 29): Material {
  const n = Math.round(seconds * SAMPLE_RATE);
  const pcm = new Float32Array(n);
  const rand = lcg(seed);
  const notes = [220, 261.63, 329.63, 440, 329.63, 261.63];
  const noteLen = Math.round(SAMPLE_RATE * 0.8);
  for (let i = 0; i < n; i += 1) {
    const idx = Math.floor(i / noteLen) % notes.length;
    const f = notes[idx];
    const t = i / SAMPLE_RATE;
    const vibrato = 1 + 0.004 * Math.sin(2 * Math.PI * 5 * t);
    const tremolo = 0.75 + 0.25 * Math.sin(2 * Math.PI * 0.5 * t);
    const shimmer = (rand() - 0.5) * 0.02;
    pcm[i] =
      0.32 *
      tremolo *
      (Math.sin(2 * Math.PI * f * t * vibrato) +
        0.4 * Math.sin(2 * Math.PI * f * 2 * t) +
        shimmer);
  }
  // 首尾 50ms 淡变，避免循环接缝爆音
  const fade = Math.round(0.05 * SAMPLE_RATE);
  for (let i = 0; i < fade; i += 1) {
    pcm[i] *= i / fade;
    pcm[n - 1 - i] *= i / fade;
  }
  return { ...makeMeta('music', `背景音乐 ${seconds}s`, n), pcm };
}

/**
 * 测试用脉冲素材：每 intervalSamples 个样本一个单位脉冲（值 ±0.9），
 * 其余样本为 0，方便逐样本断言删除位置、接缝与同源多次引用。
 */
export function generatePulseMaterial(
  sampleCount: number,
  intervalSamples: number,
  label = '测试脉冲',
): Material & { pulsePositions: number[] } {
  const pcm = new Float32Array(sampleCount);
  const pulsePositions: number[] = [];
  for (let p = 0; p < sampleCount; p += intervalSamples) {
    pcm[p] = 0.9; // 同号单位脉冲，重叠相加时幅值可精确预期
    pulsePositions.push(p);
  }
  return { ...makeMeta('marker', label, sampleCount), pcm, pulsePositions };
}
