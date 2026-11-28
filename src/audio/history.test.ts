import { describe, expect, it } from 'vitest';
import { EditorHistory, CHECKPOINT_INTERVAL } from './history';
import { addTrack, createClip, emptyDoc } from './timeline';
import { SAMPLE_RATE, type Clip, type TimelineDoc } from './types';

const SR = SAMPLE_RATE;

/** 构造含 100 个片段的初始时间线（同一素材反复引用） */
function build100ClipDoc(): TimelineDoc {
  let doc = emptyDoc('百片段');
  const t = addTrack(doc, '轨', '#4f8cff');
  if (!t.ok) throw new Error(t.reason);
  doc = t.doc;
  const trackId = doc.tracks[0].id;
  doc = {
    ...doc,
    materials: [{ id: 'matX', name: 'X', kind: 'voice', sampleCount: 1000 * SR, createdAt: 1 }],
  };
  for (let i = 0; i < 100; i += 1) {
    const r = createClip(doc, {
      trackId,
      materialId: 'matX',
      sourceStart: i * 1000,
      sourceEnd: i * 1000 + 1000,
      start: i * 2000,
      gain: 1,
    });
    if (!r.ok) throw new Error(r.reason);
    doc = r.doc;
  }
  return doc;
}

describe('历史组织：检查点 + 可逆命令', () => {
  it('100 片段连续 20 次单片段移动的实际状态量与题给数字一致', () => {
    const initial = build100ClipDoc();
    expect(initial.clips).toHaveLength(100);
    const h = new EditorHistory(initial);
    const targetId = initial.clips[0].id;

    for (let i = 1; i <= 20; i += 1) {
      const r = h.execute(`移动#${i}`, { type: 'move', clipId: targetId, newStart: 5000 + i * 100 });
      expect(r.ok).toBe(true);
    }

    const m = h.metrics(100);
    // 本方案：每 10 条一个检查点，含初始态共 3 份快照（步 0/10/20）
    expect(CHECKPOINT_INTERVAL).toBe(10);
    expect(m.checkpointCount).toBe(3);
    expect(m.snapshotClipDescriptions).toBe(300);
    expect(m.commandCount).toBe(20);
    // 对照完整快照方案：21 份 × 100 = 2100 条
    expect(m.fullSnapshotEquivalent).toEqual({ snapshots: 21, clipDescriptions: 2100 });
  });

  it('回到第 15 步：从第 10 步检查点再严格重放 5 条，片段集合逐项一致', () => {
    const initial = build100ClipDoc();
    const h = new EditorHistory(initial);
    const targetId = initial.clips[0].id;
    const states: TimelineDoc[] = [structuredClone(h.doc)];
    for (let i = 1; i <= 20; i += 1) {
      h.execute(`移动#${i}`, { type: 'move', clipId: targetId, newStart: 5000 + i * 100 });
      states.push(structuredClone(h.doc));
    }

    const detail = h.seekTo(15);
    expect(detail.checkpointStep).toBe(10);
    expect(detail.replayed).toEqual([11, 12, 13, 14, 15]);

    const expected = states[15];
    expect(h.doc.clips).toHaveLength(expected.clips.length);
    const actualMap = new Map(h.doc.clips.map((c) => [c.id, c]));
    for (const c of expected.clips) {
      const a = actualMap.get(c.id)!;
      expect(a).toBeDefined();
      expect(a.sourceStart).toBe(c.sourceStart);
      expect(a.sourceEnd).toBe(c.sourceEnd);
      expect(a.gain).toBe(c.gain);
      expect(a.start).toBe(c.start);
      expect(a.materialId).toBe(c.materialId);
      expect(a.trackId).toBe(c.trackId);
    }
    // 目标片段位置应等于第 15 次移动的落点
    expect(actualMap.get(targetId)!.start).toBe(5000 + 15 * 100);
  });

  it('连续撤销/重做恢复完整片段集合；撤销后新编辑丢弃重做分支且不替换此前决定', () => {
    const initial = build100ClipDoc();
    const h = new EditorHistory(initial);
    const id = initial.clips[0].id;
    h.execute('移动1', { type: 'move', clipId: id, newStart: 900000 });
    h.execute('移动2', { type: 'move', clipId: id, newStart: 800000 });
    const afterTwo = structuredClone(h.doc.clips);

    h.undo();
    h.undo();
    expect(h.doc.clips).toEqual(initial.clips);
    h.redo();
    h.redo();
    expect(h.doc.clips).toEqual(afterTwo);

    // 撤销一步后做新编辑 => 原重做分支被丢弃
    h.undo();
    expect(h.canRedo).toBe(true);
    const r = h.execute('分叉移动', { type: 'move', clipId: id, newStart: 424242 });
    expect(r.ok).toBe(true);
    expect(h.canRedo).toBe(false);
    expect(h.appliedCount).toBe(2); // 两条命令：移动1 + 分叉移动
    expect(h.doc.clips.find((c) => c.id === id)!.start).toBe(424242);
  });

  it('删除把片段拆成两段时，逆记录保留原片段与两个稳定子片段身份，撤销可完整复原', () => {
    let doc = emptyDoc('拆分');
    const t = addTrack(doc, '轨', '#4f8cff');
    if (!t.ok) throw new Error(t.reason);
    doc = t.doc;
    const trackId = doc.tracks[0].id;
    doc = {
      ...doc,
      materials: [{ id: 'm', name: 'm', kind: 'voice', sampleCount: 10 * SR, createdAt: 1 }],
    };
    const c = createClip(doc, {
      trackId,
      materialId: 'm',
      sourceStart: 0,
      sourceEnd: 10 * SR,
      start: 0,
      gain: 1,
    });
    if (!c.ok) throw new Error(c.reason);
    doc = c.doc;
    const h = new EditorHistory(doc);
    const originalId = doc.clips[0].id;

    const r = h.execute('拆分', { type: 'split', clipId: originalId, at: 4 * SR });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.change.removed).toHaveLength(1); // 原片段
    expect(r.change.removed[0].id).toBe(originalId);
    expect(r.change.added).toHaveLength(2); // 两个稳定子片段
    const childIds = r.change.added.map((x) => x.id).sort();

    h.undo();
    const restored = h.doc.clips;
    expect(restored).toHaveLength(1);
    expect(restored[0].id).toBe(originalId); // 不是“加回一段时长”，而是原身份
    expect(restored[0].sourceEnd).toBe(10 * SR);

    h.redo();
    expect(h.doc.clips.map((x) => x.id).sort()).toEqual(childIds);
  });

  it('被拒绝的操作进入审计表，重放验证在原步数仍被拒绝且原因一致', () => {
    let doc = emptyDoc('拒绝');
    const t = addTrack(doc, '轨', '#4f8cff');
    if (!t.ok) throw new Error(t.reason);
    doc = t.doc;
    const trackId = doc.tracks[0].id;
    doc = {
      ...doc,
      materials: [{ id: 'm', name: 'm', kind: 'voice', sampleCount: 10 * SR, createdAt: 1 }],
    };
    const c = createClip(doc, {
      trackId,
      materialId: 'm',
      sourceStart: 0,
      sourceEnd: 10 * SR,
      start: 0,
      gain: 1,
    });
    if (!c.ok) throw new Error(c.reason);
    const h = new EditorHistory(c.doc);
    const clipId = c.doc.clips[0].id;
    const lock = h.execute('锁轨', { type: 'lock', trackId, locked: true });
    expect(lock.ok).toBe(true);

    const rejected = h.execute('锁轨上移动', { type: 'move', clipId, newStart: 123 });
    expect(rejected.ok).toBe(false);
    expect(h.appliedCount).toBe(1); // 拒绝不产生命令、不改状态
    const verify = h.verifyRejections();
    expect(verify).toHaveLength(1);
    expect(verify[0].ok).toBe(true);
    expect(verify[0].atStep).toBe(1);
  });

  it('历史日志可序列化并从日志恢复，恢复后状态与当前一致', () => {
    const initial = build100ClipDoc();
    const h = new EditorHistory(initial);
    h.execute('移动', { type: 'move', clipId: initial.clips[5].id, newStart: 777 });
    const log = h.toLog();
    const json = JSON.stringify(log); // 必须可结构化持久化
    const h2 = EditorHistory.fromLog(JSON.parse(json));
    const a = h.doc.clips as Clip[];
    const b = h2.doc.clips as Clip[];
    expect(b).toEqual(a);
  });

  it('seek 后的步数随日志持久化，刷新恢复停在同一撤销位置', () => {
    const initial = build100ClipDoc();
    const h = new EditorHistory(initial);
    const id = initial.clips[0].id;
    for (let i = 1; i <= 12; i += 1) {
      h.execute(`m${i}`, { type: 'move', clipId: id, newStart: 1000 + i });
    }
    h.seekTo(7);
    expect(h.cursorStep).toBe(7);
    const restored = EditorHistory.fromLog(h.toLog());
    expect(restored.cursorStep).toBe(7);
    expect(restored.doc.clips.find((c) => c.id === id)!.start).toBe(1007);
    expect(restored.canRedo).toBe(true);
  });
});
