import { describe, expect, it } from 'vitest';
import {
  decodeWav16,
  encodeWav16,
  floatToInt16Sample,
  int16ToFloatSample,
  parseWav,
  WavFormatError,
} from './wav';
import { generateMarker, generateMusic, generatePulseMaterial, generateVoice } from './generator';
import { TaskToken, renderProgram, renderProgramAsync } from './render';
import { addTrack, createClip, deleteRange, emptyDoc, setClipGain } from './timeline';
import { SAMPLE_RATE, type TimelineDoc } from './types';

const SR = SAMPLE_RATE;

function singleTrackDoc(materialId: string, sampleCount: number): TimelineDoc {
  let doc = emptyDoc('t');
  const t = addTrack(doc, '轨', '#000');
  if (!t.ok) throw new Error(t.reason);
  doc = t.doc;
  doc = {
    ...doc,
    materials: [{ id: materialId, name: materialId, kind: 'marker', sampleCount, createdAt: 1 }],
  };
  return doc;
}

describe('16 位 PCM 量化：乘 32768、中点远离零、钳制、统一除回', () => {
  it('±0.5 缩放值向远离零方向取整', () => {
    expect(floatToInt16Sample(0.5 / 32768)).toBe(1);
    expect(floatToInt16Sample(-0.5 / 32768)).toBe(-1);
    expect(floatToInt16Sample(0.4999 / 32768)).toBe(0);
    expect(floatToInt16Sample(-0.4999 / 32768)).toBe(0);
  });

  it('超范围值钳制到 -32768..32767 而不抛异常（导出前另有超幅拦截）', () => {
    expect(floatToInt16Sample(1.2)).toBe(32767);
    expect(floatToInt16Sample(-1.2)).toBe(-32768);
    expect(floatToInt16Sample(1)).toBe(32767);
    expect(floatToInt16Sample(-1)).toBe(-32768);
  });

  it('读回统一除以 32768', () => {
    expect(int16ToFloatSample(32767)).toBeCloseTo(0.99996948, 7);
    expect(int16ToFloatSample(-32768)).toBe(-1);
  });

  it('WAV 编码后回读：量化误差不超过 1/32768', () => {
    const pcm = Float32Array.from([0, 0.25, -0.25, 0.99, -0.99, 0.0001, -0.0001]);
    const buf = encodeWav16(pcm);
    const back = decodeWav16(buf);
    expect(back.length).toBe(pcm.length);
    for (let i = 0; i < pcm.length; i += 1) {
      expect(Math.abs(back[i] - pcm[i])).toBeLessThanOrEqual(1 / 32768 + 1e-12);
    }
  });

  it('拒绝非 48kHz 或立体声 WAV', () => {
    const stereo = makeWav({ channels: 2, sampleRate: SR, bits: 16, frames: 8 });
    expect(() => parseWav(stereo)).toThrow(WavFormatError);
    const wrongRate = makeWav({ channels: 1, sampleRate: 44100, bits: 16, frames: 8 });
    expect(() => parseWav(wrongRate)).toThrow(/48000/);
  });
});

/** 手工拼最小 WAV，用于格式拒绝测试 */
function makeWav(opts: { channels: number; sampleRate: number; bits: number; frames: number }): ArrayBuffer {
  const { channels, sampleRate, bits, frames } = opts;
  const blockAlign = channels * (bits / 8);
  const dataLength = frames * blockAlign;
  const buf = new ArrayBuffer(44 + dataLength);
  const v = new DataView(buf);
  const w = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) v.setUint8(off + i, s.charCodeAt(i));
  };
  w(0, 'RIFF');
  v.setUint32(4, 36 + dataLength, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, bits, true);
  w(36, 'data');
  v.setUint32(40, dataLength, true);
  return buf;
}

describe('脉冲小样本：删段位置、接缝、同源多次引用', () => {
  const mat = generatePulseMaterial(2000, 100, '脉冲');
  const pcmOf = () => mat.pcm;

  it('收拢删除后接缝精确，且被删源样本不会在任何位置重播', () => {
    let doc = singleTrackDoc(mat.id, 2000);
    const r0 = createClip(doc, {
      trackId: doc.tracks[0].id,
      materialId: mat.id,
      sourceStart: 0,
      sourceEnd: 2000,
      start: 0,
      gain: 1,
    });
    if (!r0.ok) throw new Error(r0.reason);
    const r = deleteRange(r0.doc, 400, 600, 'ripple', [doc.tracks[0].id]);
    if (!r.ok) throw new Error(r.reason);
    doc = r.doc;
    const out = renderProgram(doc, pcmOf);
    expect(out.lengthSamples).toBe(1800);
    // 接缝：399 仍是源 399，400 直接是源 600
    expect(out.pcm[399]).toBe(mat.pcm[399]);
    expect(out.pcm[400]).toBe(mat.pcm[600]);
    // 逐样本映射：头部 out[i]=pcm[i]（i<400），尾部 out[i]=pcm[i+200]（i>=400）
    for (let i = 0; i < 400; i += 1) expect(out.pcm[i]).toBe(mat.pcm[i]);
    for (let i = 400; i < 1800; i += 1) expect(out.pcm[i]).toBe(mat.pcm[i + 200]);
    // 结构性断言：没有任何片段的源区间与被删区 [400,600) 相交
    for (const c of doc.clips) {
      expect(c.sourceStart < 600 && c.sourceEnd > 400).toBe(false);
    }
  });

  it('留白删除：删除区输出严格为零，其他素材时码不动', () => {
    let doc = singleTrackDoc(mat.id, 2000);
    const r0 = createClip(doc, {
      trackId: doc.tracks[0].id,
      materialId: mat.id,
      sourceStart: 0,
      sourceEnd: 2000,
      start: 0,
      gain: 1,
    });
    if (!r0.ok) throw new Error(r0.reason);
    const r = deleteRange(r0.doc, 400, 600, 'blank', [doc.tracks[0].id]);
    if (!r.ok) throw new Error(r.reason);
    const out = renderProgram(r.doc, pcmOf);
    expect(out.lengthSamples).toBe(2000);
    for (let i = 400; i < 600; i += 1) expect(out.pcm[i]).toBe(0);
    // 600 处仍是源 600（时码未移动）
    expect(out.pcm[600]).toBe(mat.pcm[600]);
  });

  it('同一素材被两个片段引用：重叠处按增益相加，无素材处为零，超幅可被检出', () => {
    let doc = singleTrackDoc(mat.id, 2000);
    const trackId = doc.tracks[0].id;
    const c1 = createClip(doc, {
      trackId,
      materialId: mat.id,
      sourceStart: 0,
      sourceEnd: 1000,
      start: 0,
      gain: 1,
    });
    if (!c1.ok) throw new Error(c1.reason);
    const c2 = createClip(c1.doc, {
      trackId,
      materialId: mat.id,
      sourceStart: 0,
      sourceEnd: 1000,
      start: 500,
      gain: 1,
    });
    if (!c2.ok) throw new Error(c2.reason);
    const loud = renderProgram(c2.doc, pcmOf);
    expect(loud.overrange).toBe(true); // 重叠脉冲 0.9+0.9=1.8
    expect(loud.peak).toBeCloseTo(1.8, 5);

    let d2 = c2.doc;
    for (const clip of d2.clips) {
      const g = setClipGain(d2, clip.id, 0.4);
      if (!g.ok) throw new Error(g.reason);
      d2 = g.doc;
    }
    const quiet = renderProgram(d2, pcmOf);
    expect(quiet.overrange).toBe(false);
    // 重叠脉冲 0.36+0.36=0.72
    expect(quiet.peak).toBeCloseTo(0.72, 5);
    // 节目尾部 1500..2000 无片段覆盖 => 零
    for (let i = 1500; i < quiet.lengthSamples; i += 1) expect(quiet.pcm[i]).toBe(0);
  });

  it('异步渲染与同步结果一致；令牌取消后旧任务抛 AbortError', async () => {
    let doc = singleTrackDoc(mat.id, 2000);
    const c1 = createClip(doc, {
      trackId: doc.tracks[0].id,
      materialId: mat.id,
      sourceStart: 0,
      sourceEnd: 2000,
      start: 0,
      gain: 0.5,
    });
    if (!c1.ok) throw new Error(c1.reason);
    doc = c1.doc;
    const sync = renderProgram(doc, pcmOf);
    const token = new TaskToken();
    const asyncRes = await renderProgramAsync(doc, pcmOf, token);
    expect(Array.from(asyncRes.pcm)).toEqual(Array.from(sync.pcm));

    const cancelled = new TaskToken();
    cancelled.cancel();
    await expect(renderProgramAsync(doc, pcmOf, cancelled)).rejects.toThrow(/取代|取消|AbortError/);
  });
});

describe('代码生成素材', () => {
  it('长度、采样位置与有界幅值正确', () => {
    const voice = generateVoice(12);
    expect(voice.pcm.length).toBe(12 * SR);
    expect(voice.kind).toBe('voice');
    const marker = generateMarker(2, 0.5);
    expect(marker.pulsePositions[0]).toBe(0);
    expect(marker.pulsePositions[1]).toBe(Math.round(0.5 * SR));
    const music = generateMusic(16);
    expect(music.pcm.length).toBe(16 * SR);
    for (const v of music.pcm) expect(Number.isFinite(v)).toBe(true);
    for (const m of [voice, marker, music]) {
      let peak = 0;
      for (const v of m.pcm) peak = Math.max(peak, Math.abs(v));
      expect(peak).toBeLessThanOrEqual(1);
    }
  });
});
