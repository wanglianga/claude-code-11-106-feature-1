/**
 * 历史组织：间隔检查点 + 可逆命令。
 *
 * - 每 CHECKPOINT_INTERVAL 条“已应用”命令保存一份完整时间线快照（含第 0 步初始态）
 * - 命令只记录 ClipChange（内含被移除片段前值）及其逆变化，配合可序列化 OpSpec
 * - 被拒绝的操作不改变状态，进入 rejections 审计表；恢复重放时重新执行并断言仍被拒绝
 * - 撤销后产生新编辑 => 截断重做分支（含其后的检查点），不改动此前留白/收拢决定
 *
 * 以 100 片段、20 次单片段移动为例：
 *   完整快照方案：21 份快照 × 100 = 2100 条片段描述
 *   本方案：3 份快照 × 100 = 300 条描述 + 20 条前后位置命令
 *   回到第 15 步：载入第 10 步检查点，再严格重放 5 条命令
 */
import type { Clip, CrossfadeCurve, TimelineDoc } from './types';
import { applyChange, invertChange, normalizeDoc } from './timeline';
import type { ClipChange, DeleteMode, OpResult } from './timeline';
import * as engine from './timeline';

export const CHECKPOINT_INTERVAL = 10;

/** 可序列化的操作描述，使恢复时能够“严格重放”而非仅套差值 */
export type OpSpec =
  | { type: 'addTrack'; name: string; color: string }
  | { type: 'lock'; trackId: string; locked: boolean }
  | { type: 'renameTrack'; trackId: string; name: string }
  | { type: 'create'; spec: Omit<Clip, 'id'> }
  | { type: 'move'; clipId: string; newStart: number }
  | { type: 'gain'; clipId: string; gain: number }
  | { type: 'trim'; clipId: string; sourceStart: number; sourceEnd: number }
  | { type: 'split'; clipId: string; at: number }
  | {
      type: 'delete';
      rangeStart: number;
      rangeEnd: number;
      mode: DeleteMode;
      linkedTracks: string[];
    }
  | {
      type: 'xfCreate';
      id: string;
      firstClipId: string;
      secondClipId: string;
      curve: CrossfadeCurve;
      windowSamples: number;
      bypassed: boolean;
    }
  | { type: 'xfRemove'; xfId: string }
  | { type: 'xfCurve'; xfId: string; curve: CrossfadeCurve }
  | { type: 'xfWindow'; xfId: string; windowSamples: number }
  | { type: 'xfBypass'; xfId: string; bypassed: boolean };

export interface AppliedEntry {
  label: string;
  spec: OpSpec;
  /** 正向变化（重做直接套用） */
  change: ClipChange;
  /** 逆向变化（撤销直接套用） */
  inverse: ClipChange;
}

export interface RejectedEntry {
  label: string;
  spec: OpSpec;
  reason: string;
  /** 发生在第几个已应用命令之后 */
  atStep: number;
}

export interface Checkpoint {
  /** 截至该点已应用命令数（初始态为 0） */
  step: number;
  doc: TimelineDoc;
}

export interface HistoryLog {
  checkpoints: Checkpoint[];
  entries: AppliedEntry[];
  rejections: RejectedEntry[];
  /** 持久化时所处步数；缺省视为日志末尾（兼容旧数据） */
  cursor?: number;
}

/** 通过真实引擎重放 OpSpec，保证拒绝/接受行为与当初一致 */
export function dispatchSpec(doc: TimelineDoc, spec: OpSpec): OpResult {
  switch (spec.type) {
    case 'addTrack':
      return engine.addTrack(doc, spec.name, spec.color);
    case 'lock':
      return engine.setTrackLocked(doc, spec.trackId, spec.locked);
    case 'renameTrack':
      return engine.renameTrack(doc, spec.trackId, spec.name);
    case 'create':
      return engine.createClip(doc, spec.spec);
    case 'move':
      return engine.moveClip(doc, spec.clipId, spec.newStart);
    case 'gain':
      return engine.setClipGain(doc, spec.clipId, spec.gain);
    case 'trim':
      return engine.trimClipSource(doc, spec.clipId, spec.sourceStart, spec.sourceEnd);
    case 'split':
      return engine.splitClip(doc, spec.clipId, spec.at);
    case 'delete':
      return engine.deleteRange(
        doc,
        spec.rangeStart,
        spec.rangeEnd,
        spec.mode,
        spec.linkedTracks,
      );
    case 'xfCreate':
      return engine.createCrossfade(doc, {
        id: spec.id,
        firstClipId: spec.firstClipId,
        secondClipId: spec.secondClipId,
        curve: spec.curve,
        windowSamples: spec.windowSamples,
        bypassed: spec.bypassed,
      });
    case 'xfRemove':
      return engine.removeCrossfade(doc, spec.xfId);
    case 'xfCurve':
      return engine.setCrossfadeCurve(doc, spec.xfId, spec.curve);
    case 'xfWindow':
      return engine.setCrossfadeWindow(doc, spec.xfId, spec.windowSamples);
    case 'xfBypass':
      return engine.setCrossfadeBypassed(doc, spec.xfId, spec.bypassed);
  }
}

export interface HistoryMetrics {
  /** 检查点（完整快照）份数 */
  checkpointCount: number;
  /** 所有快照中的片段描述总数 */
  snapshotClipDescriptions: number;
  /** 可逆命令条数 */
  commandCount: number;
  /** 对照：若用完整快照方案会有的快照份数与片段描述数 */
  fullSnapshotEquivalent: { snapshots: number; clipDescriptions: number };
}

export class EditorHistory {
  private log: HistoryLog;
  /** 当前已应用到 current 的命令数（撤销/重做指针） */
  private cursor = 0;
  private current: TimelineDoc;

  constructor(initial: TimelineDoc) {
    const normalized = normalizeDoc(initial);
    this.current = structuredClone(normalized);
    this.log = {
      checkpoints: [{ step: 0, doc: structuredClone(normalized) }],
      entries: [],
      rejections: [],
    };
  }

  get doc(): TimelineDoc {
    return this.current;
  }

  /** 已应用命令总数（不含被撤销的分支） */
  get appliedCount(): number {
    return this.log.entries.length;
  }

  get canUndo(): boolean {
    return this.cursor > 0;
  }

  get canRedo(): boolean {
    return this.cursor < this.log.entries.length;
  }

  /** 当前命令指针（撤销/重做所处步数） */
  get cursorStep(): number {
    return this.cursor;
  }

  /**
   * 执行一个操作。
   * 成功：若当前处于撤销位置，先丢弃重做分支再追加（新编辑分叉）。
   * 失败：状态不变，记录拒绝审计，返回失败原因供界面保留选区。
   */
  execute(label: string, spec: OpSpec): OpResult {
    const result = dispatchSpec(this.current, spec);
    if (!result.ok) {
      this.log.rejections.push({ label, spec, reason: result.reason, atStep: this.cursor });
      return result;
    }
    if (this.cursor < this.log.entries.length) {
      // 撤销后产生新编辑：截断原重做分支及其检查点
      this.log.entries.length = this.cursor;
      this.log.checkpoints = this.log.checkpoints.filter((cp) => cp.step <= this.cursor);
    }
    const entry: AppliedEntry = {
      label,
      spec,
      change: result.change,
      inverse: invertChange(result.change),
    };
    this.log.entries.push(entry);
    this.current = result.doc;
    this.cursor += 1;
    if (this.cursor % CHECKPOINT_INTERVAL === 0) {
      this.log.checkpoints.push({ step: this.cursor, doc: structuredClone(this.current) });
    }
    return result;
  }

  undo(): boolean {
    if (!this.canUndo) return false;
    const entry = this.log.entries[this.cursor - 1];
    this.current = applyChange(this.current, entry.inverse);
    this.cursor -= 1;
    return true;
  }

  redo(): boolean {
    if (!this.canRedo) return false;
    const entry = this.log.entries[this.cursor];
    this.current = applyChange(this.current, entry.change);
    this.cursor += 1;
    return true;
  }

  /**
   * 恢复到第 step 条已应用命令后的状态：
   * 取不晚于 step 的最近检查点，再通过真实引擎严格重放其后的命令。
   * 例：step=15 时取 step=10 检查点，再放 5 条。
   * 返回恢复步骤（检查点步数、重放命令序号），用于记录实际恢复过程。
   */
  seekTo(step: number): { doc: TimelineDoc; checkpointStep: number; replayed: number[] } {
    if (step < 0 || step > this.log.entries.length) {
      throw new Error(`恢复目标步数越界: ${step}`);
    }
    let baseIdx = 0;
    for (let i = 0; i < this.log.checkpoints.length; i += 1) {
      if (this.log.checkpoints[i].step <= step) baseIdx = i;
    }
    const checkpoint = this.log.checkpoints[baseIdx];
    let doc = structuredClone(checkpoint.doc);
    const replayed: number[] = [];
    for (let i = checkpoint.step; i < step; i += 1) {
      const entry = this.log.entries[i];
      const r = dispatchSpec(doc, entry.spec);
      if (!r.ok) throw new Error(`重放第 ${i + 1} 条命令时意外被拒绝: ${r.reason}`);
      doc = r.doc;
      replayed.push(i + 1);
    }
    // 严格重放结果必须与差值套用结果逐字节一致
    let viaChanges = structuredClone(checkpoint.doc);
    for (let i = checkpoint.step; i < step; i += 1) {
      viaChanges = applyChange(viaChanges, this.log.entries[i].change);
    }
    if (JSON.stringify(doc) !== JSON.stringify(viaChanges)) {
      throw new Error('严格重放与差值回放结果不一致');
    }
    this.current = doc;
    this.cursor = step;
    return { doc, checkpointStep: checkpoint.step, replayed };
  }

  /** 恢复重放：重跑全部拒绝审计并断言它们在对应步数仍被拒绝 */
  verifyRejections(): Array<{ atStep: number; reason: string; ok: boolean }> {
    return this.log.rejections.map((rej) => {
      const state = this.snapshotAt(rej.atStep);
      const r = dispatchSpec(state, rej.spec);
      return { atStep: rej.atStep, reason: rej.reason, ok: !r.ok && r.reason === rej.reason };
    });
  }

  /** 只读方式取得某一步的文档（不移动当前指针） */
  snapshotAt(step: number): TimelineDoc {
    let baseIdx = 0;
    for (let i = 0; i < this.log.checkpoints.length; i += 1) {
      if (this.log.checkpoints[i].step <= step) baseIdx = i;
    }
    const checkpoint = this.log.checkpoints[baseIdx];
    let doc = structuredClone(checkpoint.doc);
    for (let i = checkpoint.step; i < step; i += 1) {
      doc = applyChange(doc, this.log.entries[i].change);
    }
    return doc;
  }

  /** 实际状态量计量（片段描述忽略共同 PCM：TimelineDoc 本就不含 PCM） */
  metrics(initialClipCount: number): HistoryMetrics {
    const snapshotClipDescriptions = this.log.checkpoints.reduce(
      (sum, cp) => sum + cp.doc.clips.length,
      0,
    );
    const applied = this.log.entries.length;
    return {
      checkpointCount: this.log.checkpoints.length,
      snapshotClipDescriptions,
      commandCount: applied,
      fullSnapshotEquivalent: {
        snapshots: applied + 1,
        clipDescriptions: (applied + 1) * initialClipCount,
      },
    };
  }

  /** 可持久化的历史日志（检查点中的文档不含 PCM，PCM 另存），含当前步数 */
  toLog(): HistoryLog {
    return { ...structuredClone(this.log), cursor: this.cursor };
  }

  static fromLog(log: HistoryLog): EditorHistory {
    const normalizedLog: HistoryLog = {
      ...structuredClone(log),
      checkpoints: log.checkpoints.map((cp) => ({ step: cp.step, doc: normalizeDoc(cp.doc) })),
    };
    const initial = normalizedLog.checkpoints.find((cp) => cp.step === 0)?.doc;
    if (!initial) throw new Error('历史日志缺少初始检查点');
    const h = new EditorHistory(initial);
    h.log = normalizedLog;
    const target = Math.min(normalizedLog.cursor ?? normalizedLog.entries.length, normalizedLog.entries.length);
    h.current = h.snapshotAt(target);
    h.cursor = target;
    return h;
  }
}
