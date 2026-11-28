import { describe, expect, it } from 'vitest';
import {
  addTrack,
  createClip,
  deleteRange,
  moveClip,
  programLength,
  setTrackLocked,
  splitClip,
  checkClipIntegrity,
  emptyDoc,
} from './timeline';
import { SAMPLE_RATE, type TimelineDoc } from './types';

const SR = SAMPLE_RATE;

/** 构造单轨 + 两个素材元数据（A=12s，B=8s）的文档 */
function setupDoc(): TimelineDoc {
  let doc = emptyDoc('场景');
  const t = addTrack(doc, '主轨', '#4f8cff');
  if (!t.ok) throw new Error('建轨失败');
  doc = t.doc;
  const trackId = doc.tracks[0].id;
  doc = {
    ...doc,
    materials: [
      { id: 'matA', name: 'A', kind: 'voice', sampleCount: 12 * SR, createdAt: 1 },
      { id: 'matB', name: 'B', kind: 'voice', sampleCount: 8 * SR, createdAt: 2 },
    ],
  };
  const a = createClip(doc, {
    trackId,
    materialId: 'matA',
    sourceStart: 0,
    sourceEnd: 12 * SR,
    start: 0,
    gain: 1,
  });
  if (!a.ok) throw new Error(a.reason);
  doc = a.doc;
  const b = createClip(doc, {
    trackId,
    materialId: 'matB',
    sourceStart: 0,
    sourceEnd: 8 * SR,
    start: 12 * SR,
    gain: 1,
  });
  if (!b.ok) throw new Error(b.reason);
  return b.doc;
}

describe('题给场景：同轨 A(12s) 接 B(8s)，删除 4s–6s', () => {
  it('留白删除：B 仍从 12s 开始，总长 20s，删除区留下空白', () => {
    const doc0 = setupDoc();
    const trackId = doc0.tracks[0].id;
    const r = deleteRange(doc0, 4 * SR, 6 * SR, 'blank', [trackId]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const doc = r.doc;

    expect(programLength(doc)).toBe(20 * SR); // 总长不变
    const bClip = doc.clips.find((c) => c.materialId === 'matB')!;
    expect(bClip.start).toBe(12 * SR); // B 时码保持
    const aClips = doc.clips.filter((c) => c.materialId === 'matA');
    expect(aClips).toHaveLength(2); // A 被拆成头尾两段
    const [head, tail] = [
      aClips.find((c) => c.start === 0)!,
      aClips.find((c) => c.start === 6 * SR)!,
    ];
    expect(head.sourceEnd).toBe(4 * SR);
    expect(tail.sourceStart).toBe(6 * SR); // 源样本跳过删除区
    expect(tail.start).toBe(6 * SR); // 节目时码不动 => 4–6s 为空白
    // 任何片段都不再引用被删源样本 [4s,6s)
    for (const c of aClips) {
      const overlapsDeleted = c.sourceStart < 6 * SR && c.sourceEnd > 4 * SR;
      expect(overlapsDeleted).toBe(false);
    }
    expect(checkClipIntegrity(doc)).toEqual([]);
  });

  it('联动收拢：A 剩 10s、B 从 10s 开始、总长 18s', () => {
    const doc0 = setupDoc();
    const trackId = doc0.tracks[0].id;
    const r = deleteRange(doc0, 4 * SR, 6 * SR, 'ripple', [trackId]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const doc = r.doc;

    expect(programLength(doc)).toBe(18 * SR);
    const bClip = doc.clips.find((c) => c.materialId === 'matB')!;
    expect(bClip.start).toBe(10 * SR); // B 前移 2s
    const aClips = doc.clips.filter((c) => c.materialId === 'matA');
    const aTotal = aClips.reduce((s, c) => s + (c.sourceEnd - c.sourceStart), 0);
    expect(aTotal).toBe(10 * SR); // A 剩余总时长 10s
    const tail = aClips.find((c) => c.start === 4 * SR)!;
    expect(tail.sourceStart).toBe(6 * SR); // 接缝处直接接删除区之后的源样本
    for (const c of aClips) {
      expect(c.sourceStart < 6 * SR && c.sourceEnd > 4 * SR).toBe(false);
    }
    expect(checkClipIntegrity(doc)).toEqual([]);
  });

  it('锁定轨道：删除触及锁轨时整次拒绝，文档原样不变', () => {
    const doc0 = setupDoc();
    const trackId = doc0.tracks[0].id;
    const locked = setTrackLocked(doc0, trackId, true);
    if (!locked.ok) throw new Error(locked.reason);
    const before = JSON.stringify(locked.doc);
    const r = deleteRange(locked.doc, 4 * SR, 6 * SR, 'ripple', [trackId]);
    if (r.ok) throw new Error('锁轨删除应当被拒绝');
    expect(r.reason).toContain('锁定');
    expect(JSON.stringify(locked.doc)).toBe(before);

    // 锁定轨上的移动/拆分同样被拒绝
    const clipId = locked.doc.clips[0].id;
    expect(moveClip(locked.doc, clipId, 100).ok).toBe(false);
    expect(splitClip(locked.doc, clipId, 100).ok).toBe(false);
  });

  it('联动集合包含锁定轨时整次拒绝，且未锁定轨也不发生任何改动', () => {
    let doc = setupDoc();
    const extra = addTrack(doc, '第二轨', '#35b779');
    if (!extra.ok) throw new Error(extra.reason);
    doc = extra.doc;
    const [t1, t2] = doc.tracks.map((t) => t.id);
    // 先在 t2 放一个位于删除区之后的片段，再锁定 t2
    const add = createClip(doc, {
      trackId: t2,
      materialId: 'matB',
      sourceStart: 0,
      sourceEnd: 8 * SR,
      start: 12 * SR,
      gain: 1,
    });
    if (!add.ok) throw new Error(add.reason);
    const lock2 = setTrackLocked(add.doc, t2, true);
    if (!lock2.ok) throw new Error(lock2.reason);
    const before = JSON.stringify(lock2.doc);
    const r = deleteRange(lock2.doc, 4 * SR, 6 * SR, 'ripple', [t1, t2]);
    if (r.ok) throw new Error('触及锁定联动轨应当整次拒绝');
    expect(r.reason).toContain('锁定');
    expect(JSON.stringify(lock2.doc)).toBe(before);
  });
});

describe('整数样本与左闭右开约定', () => {
  it('所有位置始终为整数，空区间/越界源区间被拒绝', () => {
    const doc = setupDoc();
    const clip = doc.clips[0];
    expect(Number.isInteger(clip.start)).toBe(true);
    const bad = createClip(doc, {
      trackId: doc.tracks[0].id,
      materialId: 'matA',
      sourceStart: 100,
      sourceEnd: 100, // 空区间
      start: 0,
      gain: 1,
    });
    expect(bad.ok).toBe(false);
    const over = createClip(doc, {
      trackId: doc.tracks[0].id,
      materialId: 'matA',
      sourceStart: 0,
      sourceEnd: 12 * SR + 1, // 越界
      start: 0,
      gain: 1,
    });
    expect(over.ok).toBe(false);
  });
});
