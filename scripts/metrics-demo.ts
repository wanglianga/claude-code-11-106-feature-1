/**
 * 验收演示（不依赖浏览器/DOM）：
 *   node_modules/.bin/vite-node scripts/metrics-demo.ts
 *
 * 1) 同轨 A(12s) 接 B(8s)，删除 4–6s：留白与收拢两条路径的实际结果
 * 2) 100 片段 × 20 次单片段移动：检查点+命令历史的实际状态量
 * 3) 回到第 15 步的实际恢复步骤与逐项一致性
 */
import {
  addTrack,
  createClip,
  deleteRange,
  emptyDoc,
  programLength,
} from '../src/audio/timeline';
import { EditorHistory } from '../src/audio/history';
import { SAMPLE_RATE } from '../src/audio/types';

const SR = SAMPLE_RATE;
const line = (s: string) => console.log(s);

function buildAbDoc() {
  let doc = emptyDoc('AB 场景');
  const t = addTrack(doc, '主轨', '#4f8cff');
  if (!t.ok) throw new Error(t.reason);
  doc = t.doc;
  const trackId = doc.tracks[0].id;
  doc = {
    ...doc,
    materials: [
      { id: 'matA', name: 'A', kind: 'voice' as const, sampleCount: 12 * SR, createdAt: 1 },
      { id: 'matB', name: 'B', kind: 'voice' as const, sampleCount: 8 * SR, createdAt: 2 },
    ],
  };
  const a = createClip(doc, {
    trackId, materialId: 'matA', sourceStart: 0, sourceEnd: 12 * SR, start: 0, gain: 1,
  });
  if (!a.ok) throw new Error(a.reason);
  const b = createClip(a.doc, {
    trackId, materialId: 'matB', sourceStart: 0, sourceEnd: 8 * SR, start: 12 * SR, gain: 1,
  });
  if (!b.ok) throw new Error(b.reason);
  return { doc: b.doc, trackId };
}

line('=== 场景：同轨 A(12s) 接 B(8s)，删除节目区间 [4s, 6s) ===');
const { doc: base, trackId } = buildAbDoc();

const blank = deleteRange(base, 4 * SR, 6 * SR, 'blank', [trackId]);
if (!blank.ok) throw new Error(blank.reason);
const blankB = blank.doc.clips.find((c) => c.materialId === 'matB')!;
line(
  `留白：总长=${programLength(blank.doc) / SR}s（期望20），B 起点=${blankB.start / SR}s（期望12），` +
    `A 片段数=${blank.doc.clips.filter((c) => c.materialId === 'matA').length}`,
);

const ripple = deleteRange(base, 4 * SR, 6 * SR, 'ripple', [trackId]);
if (!ripple.ok) throw new Error(ripple.reason);
const rippleB = ripple.doc.clips.find((c) => c.materialId === 'matB')!;
const aRemain = ripple.doc.clips
  .filter((c) => c.materialId === 'matA')
  .reduce((s, c) => s + (c.sourceEnd - c.sourceStart), 0);
line(
  `收拢：总长=${programLength(ripple.doc) / SR}s（期望18），B 起点=${rippleB.start / SR}s（期望10），` +
    `A 剩余=${aRemain / SR}s（期望10）`,
);

line('');
line('=== 历史计量：100 片段连续 20 次单片段移动 ===');
let doc = emptyDoc('百片段');
const t = addTrack(doc, '轨', '#4f8cff');
if (!t.ok) throw new Error(t.reason);
doc = t.doc;
const tid = doc.tracks[0].id;
doc = {
  ...doc,
  materials: [{ id: 'matX', name: 'X', kind: 'voice' as const, sampleCount: 1000 * SR, createdAt: 1 }],
};
for (let i = 0; i < 100; i += 1) {
  const r = createClip(doc, {
    trackId: tid, materialId: 'matX',
    sourceStart: i * 1000, sourceEnd: i * 1000 + 1000, start: i * 2000, gain: 1,
  });
  if (!r.ok) throw new Error(r.reason);
  doc = r.doc;
}
const history = new EditorHistory(doc);
const targetId = doc.clips[0].id;
for (let i = 1; i <= 20; i += 1) {
  const r = history.execute(`移动#${i}`, { type: 'move', clipId: targetId, newStart: 5000 + i * 100 });
  if (!r.ok) throw new Error(r.reason);
}
const m = history.metrics(100);
line(`检查点+命令方案：快照 ${m.checkpointCount} 份，快照内片段描述 ${m.snapshotClipDescriptions} 条，命令 ${m.commandCount} 条`);
line(`完整快照方案对照：快照 ${m.fullSnapshotEquivalent.snapshots} 份，片段描述 ${m.fullSnapshotEquivalent.clipDescriptions} 条`);

line('');
line('=== 回到第 15 步 ===');
const states = [structuredClone(history.doc)];
// 重新构建一份用于对照的逐步状态（当前已在第 20 步，用快照差值取第 15 步）
const expectedAt15 = history.snapshotAt(15);
const detail = history.seekTo(15);
line(`载入检查点步=${detail.checkpointStep}（期望10），严格重放命令序号=${JSON.stringify(detail.replayed)}（期望[11..15]）`);
let mismatches = 0;
const expectMap = new Map(expectedAt15.clips.map((c) => [c.id, c]));
for (const c of history.doc.clips) {
  const e = expectMap.get(c.id)!;
  if (
    e.sourceStart !== c.sourceStart || e.sourceEnd !== c.sourceEnd ||
    e.gain !== c.gain || e.start !== c.start || e.materialId !== c.materialId
  ) {
    mismatches += 1;
  }
}
line(`逐项一致性比对（标识/源区间/增益/位置/素材）：不一致 ${mismatches} 项（期望0）`);

// 撤销/重做与分支
history.undo();
line(`撤销一步后 cursor=${history.cursorStep}，可重做=${history.canRedo}`);
const fork = history.execute('分叉新移动', { type: 'move', clipId: targetId, newStart: 424242 });
if (!fork.ok) throw new Error(fork.reason);
line(`撤销后新编辑：可重做=${history.canRedo}（期望false，原重做分支已丢弃），命令总数=${history.appliedCount}（期望15：第15步作用域内撤销后再分叉）`);
