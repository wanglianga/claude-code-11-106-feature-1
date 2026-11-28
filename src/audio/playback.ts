/**
 * Web Audio 播放：实际解析片段引用调度声音，不预混。
 *
 * 每个素材对应一个 48kHz 单声道 AudioBuffer；每个片段用
 * BufferSource(offset=源起点, duration=片段时长) + GainNode(片段增益)
 * 调度到播放头越过 clip.start 的时刻，重叠片段自然相加。
 *
 * 播放会话带代次 id：工程切换、再次编辑或手动停止时旧会话立即作废，
 * 已调度的源节点全部断开，旧声音绝不会替换当前时间线对应的声音。
 */
import { Clip, SAMPLE_RATE, TimelineDoc, clipLength } from './types';
import { PcmLookup } from './render';
import { FadeGainEvaluator, buildClipFadePlans, type ClipFadePlan } from './crossfade';

export interface PlaybackHandle {
  stop: () => void;
  readonly sessionId: number;
}

let sessionSeq = 0;

/**
 * 把一个片段的全部淡化窗调度到专属 GainNode 的 AudioParam 上。
 *
 * 与离线渲染共用同一个 FadeGainEvaluator（同一条 129 节点分段线性 LUT），
 * 每个淡化窗在 129 个归一化节点时刻写断点、节点间用 linearRamp 线性插值，
 * 因此试听曲线与导出曲线是同一份参数、同一张表；窗外增益回到 1。
 * 从淡化窗中间开始播放时，起点值取播放头所在样本的真实增益，避免自动化跳变。
 */
function scheduleClipFades(
  node: GainNode,
  plans: ClipFadePlan[] | undefined,
  evaluator: FadeGainEvaluator,
  startCtxTime: number,
  fromSample: number,
): void {
  if (!plans || plans.length === 0) return;
  const param = node.gain;
  const toTime = (programSample: number): number =>
    startCtxTime + (programSample - fromSample) / SAMPLE_RATE;

  // 起点基线：播放头处该片段的实际淡化乘益（窗外为 1）
  let baseline = 1;
  for (const p of plans) {
    if (fromSample >= p.start && fromSample < p.end) {
      baseline = evaluator.gainAt(p.curve, p.side, fromSample - p.start, p.windowSamples);
    }
  }
  param.setValueAtTime(baseline, startCtxTime);

  for (const p of plans) {
    if (p.end <= fromSample) continue; // 整个窗都在播放头之前，无需调度
    // 长窗用 129 个归一化节点；窗样本数不足 129 时退化为每样本一个点，
    // 避免多个节点映射到同一样本时刻而向 AudioParam 写重复时间事件
    const count = Math.min(evaluator.lutNodes, p.windowSamples);
    let firstEvent = true;
    let lastSample = -1;
    for (let k = 0; k < count; k += 1) {
      // 等距映射到窗内整数样本，必含首尾 j=0 与 j=N-1
      const j = count === 1 ? 0 : Math.round((k * (p.windowSamples - 1)) / (count - 1));
      const programSample = p.start + j;
      if (programSample < fromSample || programSample === lastSample) continue; // 跳过过去时刻与重复样本
      lastSample = programSample;
      const g = evaluator.gainAt(p.curve, p.side, j, p.windowSamples);
      const t = toTime(programSample);
      if (firstEvent) {
        param.setValueAtTime(g, t);
        firstEvent = false;
      } else {
        param.linearRampToValueAtTime(g, t);
      }
    }
    // 窗外回到全增益 1（淡出侧末尾增益为 0，必须显式恢复；放在窗末后 1 样本）
    param.setValueAtTime(1, toTime(p.end) + 1 / SAMPLE_RATE);
  }
}

export class PlaybackEngine {
  private ctx: AudioContext | null = null;
  private active: { sessionId: number; sources: AudioScheduledSourceNode[] } | null = null;
  private rafId = 0;
  private onHead: ((sample: number, playing: boolean) => void) | null = null;

  setHeadListener(fn: ((sample: number, playing: boolean) => void) | null): void {
    this.onHead = fn;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const Ctor: typeof AudioContext =
        window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctor({ sampleRate: SAMPLE_RATE });
    }
    return this.ctx;
  }

  get isPlaying(): boolean {
    return this.active !== null;
  }

  /**
   * 从 fromSample 开始播放整个节目（lengthSamples 处自然结束）。
   * pcmOf 必须返回当前工程的素材 PCM；调用方保证 doc/pcm 属于同一代次快照。
   */
  play(
    doc: TimelineDoc,
    pcmOf: PcmLookup,
    fromSample: number,
    lengthSamples: number,
  ): PlaybackHandle {
    this.stopInternal();
    const ctx = this.ensureContext();
    void ctx.resume();
    const sessionId = (sessionSeq += 1);
    const sources: AudioScheduledSourceNode[] = [];
    const startCtxTime = ctx.currentTime + 0.05;
    const fromSeconds = fromSample / SAMPLE_RATE;

    // 为本次会话涉及的素材建 AudioBuffer
    const bufferCache = new Map<string, AudioBuffer>();
    const bufferOf = (materialId: string): AudioBuffer => {
      let buf = bufferCache.get(materialId);
      if (!buf) {
        const pcm = pcmOf(materialId);
        buf = ctx.createBuffer(1, pcm.length, SAMPLE_RATE);
        buf.getChannelData(0).set(pcm);
        bufferCache.set(materialId, buf);
      }
      return buf;
    };

    // 淡化计划与渲染器共用同一份 LUT 求值器，保证试听与导出逐样本对应同一效果状态
    const fadePlans = buildClipFadePlans(doc);
    const evaluator = new FadeGainEvaluator();

    for (const clip of doc.clips) {
      const [, end] = [clip.start, clip.start + clipLength(clip)];
      if (end <= fromSample) continue;
      const len = clipLength(clip);
      const src = ctx.createBufferSource();
      src.buffer = bufferOf(clip.materialId);
      const gain = ctx.createGain();
      gain.gain.value = clip.gain;
      const fadeNode = ctx.createGain();
      fadeNode.gain.value = 1;
      scheduleClipFades(
        fadeNode,
        fadePlans.get(clip.id),
        evaluator,
        startCtxTime,
        fromSample,
      );
      src.connect(gain).connect(fadeNode).connect(ctx.destination);
      // 播放头到达 clip.start 的上下文时刻；若从片段中间开始，偏移源起点
      const when = startCtxTime + (clip.start - fromSample) / SAMPLE_RATE;
      const skip = Math.max(0, fromSample - clip.start);
      src.start(
        Math.max(startCtxTime, when),
        (clip.sourceStart + skip) / SAMPLE_RATE,
        (len - skip) / SAMPLE_RATE,
      );
      sources.push(src);
    }

    const session = { sessionId, sources };
    this.active = session;

    const totalDuration = (lengthSamples - fromSample) / SAMPLE_RATE;
    const stopAt = startCtxTime + totalDuration + 0.1;
    const tick = () => {
      if (this.active?.sessionId !== sessionId) return;
      const elapsed = Math.max(0, ctx.currentTime - startCtxTime + fromSeconds);
      const sample = Math.min(lengthSamples, Math.round(elapsed * SAMPLE_RATE));
      this.onHead?.(sample, true);
      if (ctx.currentTime >= stopAt) {
        this.stopInternal();
        this.onHead?.(Math.min(lengthSamples, Math.round((fromSeconds + totalDuration) * SAMPLE_RATE)), false);
        return;
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);

    return {
      sessionId,
      stop: () => {
        if (this.active?.sessionId === sessionId) this.stopInternal();
      },
    };
  }

  /** 仅移动播放头（暂停态定位） */
  seek(sample: number): void {
    this.stopInternal();
    this.onHead?.(sample, false);
  }

  private stopInternal(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    if (this.active) {
      for (const s of this.active.sources) {
        try {
          s.onended = null;
          s.stop();
        } catch {
          /* 已停止的节点忽略 */
        }
        try {
          s.disconnect();
        } catch {
          /* ignore */
        }
      }
      this.active = null;
    }
  }

  stop(): void {
    this.stopInternal();
  }

  /** 工程切换：彻底停掉播放并关闭上下文，杜绝旧任务出声 */
  async dispose(): Promise<void> {
    this.stopInternal();
    if (this.ctx) {
      await this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}

export function clipAudibleRange(clip: Clip, fromSample: number): [number, number] | null {
  const end = clip.start + clipLength(clip);
  if (end <= fromSample) return null;
  return [Math.max(clip.start, fromSample), end];
}
