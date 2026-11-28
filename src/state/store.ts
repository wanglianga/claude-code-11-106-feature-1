/**
 * 工作台状态控制器：把时间线引擎、历史、IndexedDB、异步任务代次与播放串起来。
 *
 * 关键纪律：
 * - 每次成功编辑 bump 代次令牌：旧的解码/波形/渲染任务回写时若代次不符一律丢弃；
 *   结构性编辑同时停止播放，旧声音不会替换当前时间线的声音。
 * - 被引擎拒绝的操作不改状态、不清选区，只把原因回给界面。
 * - 自动保存带 revision 乐观锁；冲突后置冲突态，等待编辑选择“载入远端/另存为”。
 * - 素材是不可变资产，不进撤销栈；seek 后把已知素材元数据并回文档。
 */
import {
  Clip,
  Material,
  MaterialMeta,
  TimelineDoc,
  Track,
  makeId,
} from '../audio/types';
import {
  DeleteMode,
  OpResult,
  addTrack,
  checkClipIntegrity,
  createClip,
  createCrossfade,
  deleteRange,
  effectiveOverlapSamples,
  emptyDoc,
  moveClip,
  programLength,
  removeCrossfade,
  renameTrack,
  setClipGain,
  setCrossfadeBypassed,
  setCrossfadeCurve,
  setCrossfadeWindow,
  setTrackLocked,
  splitClip,
  trimClipSource,
} from '../audio/timeline';
import {
  EditorHistory,
  HistoryLog,
  HistoryMetrics,
  OpSpec,
} from '../audio/history';
import {
  ConflictError,
  ProjectRecord,
  ProjectSummary,
  createProject,
  deleteProject as dbDeleteProject,
  getSyncChannel,
  listProjects,
  loadHistory,
  loadMaterials,
  loadProject,
  putMaterials,
  saveAsNewProject,
  saveHistory,
  saveProject,
} from '../db/indexeddb';
import { TaskToken, buildExportSnapshot, renderProgram } from '../audio/render';
import { encodeWav16 } from '../audio/wav';
import { PlaybackEngine } from '../audio/playback';

export interface ExportOutcome {
  blob: Blob;
  peak: number;
  peakAt: number;
  lengthSamples: number;
  snapshot: ReturnType<typeof buildExportSnapshot>;
}

export class OverrangeError extends Error {
  constructor(
    public peak: number,
    public peakAt: number,
  ) {
    super(`峰值 ${peak.toFixed(4)}（样本 ${peakAt}）超出 ±1 范围，请调整增益后再导出`);
    this.name = 'OverrangeError';
  }
}

export interface Selection {
  start: number;
  end: number;
  mode: DeleteMode;
  linkedTrackIds: string[];
}

export interface ConflictState {
  expected: number;
  actual: number;
  remote: ProjectRecord | null;
}

export interface StoreSnapshot {
  projectId: string | null;
  projectName: string;
  doc: TimelineDoc;
  revision: number;
  dirty: boolean;
  selection: Selection | null;
  conflict: ConflictState | null;
  playing: boolean;
  headSample: number;
  selectedClipId: string | null;
  lastMessage: string | null;
  saving: boolean;
}

const AUTOSAVE_DELAY = 800;

export class WorkbenchStore {
  private history: EditorHistory | null = null;
  private materials = new Map<string, Material>();
  private projectId: string | null = null;
  private revision = 0;
  private dirty = false;
  private saving = false;
  private selection: Selection | null = null;
  private conflict: ConflictState | null = null;
  private generation = 0;
  private headSample = 0;
  private playing = false;
  private selectedClipId: string | null = null;
  private lastMessage: string | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  private cachedSnapshot: StoreSnapshot | null = null;
  private waveformCache = new Map<string, Float32Array>();
  /** 在途异步任务令牌：结构变更时全部取消，旧任务回写即作废 */
  private activeTokens = new Set<TaskToken>();
  /** 测试/验证记录：最近一次 seek 的恢复步骤 */
  lastRestoreSteps: { checkpointStep: number; replayed: number[] } | null = null;

  constructor(private playback: { stop: () => void; setHeadListener: (fn: null | ((s: number, p: boolean) => void)) => void }) {
    this.playback.setHeadListener((sample, playing) => {
      this.headSample = sample;
      this.playing = playing;
      this.emit();
    });
    getSyncChannel()?.addEventListener('message', (ev: MessageEvent) => {
      const msg = ev.data as { type: string; projectId?: string; revision?: number };
      if (msg.projectId && msg.projectId === this.projectId && msg.type === 'project-saved') {
        if (msg.revision !== undefined && msg.revision !== this.revision) {
          this.lastMessage = `检测到其他标签已保存（修订号 ${msg.revision}），下次保存将走冲突处理`;
          this.emit();
        }
      }
    });
  }

  // ---------- 订阅 ----------
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit(): void {
    this.cachedSnapshot = null; // 状态已变，使缓存快照失效后再通知
    for (const fn of this.listeners) fn();
  }

  getSnapshot(): StoreSnapshot {
    // useSyncExternalStore 要求无变化时返回同一引用，避免重渲染循环
    if (this.cachedSnapshot) return this.cachedSnapshot;
    this.cachedSnapshot = {
      projectId: this.projectId,
      projectName: this.history ? this.history.doc.programName : '',
      doc: this.history ? this.history.doc : emptyDoc(''),
      revision: this.revision,
      dirty: this.dirty,
      selection: this.selection ? structuredClone(this.selection) : null,
      conflict: this.conflict,
      playing: this.playing,
      headSample: this.headSample,
      selectedClipId: this.selectedClipId,
      lastMessage: this.lastMessage,
      saving: this.saving,
    };
    return this.cachedSnapshot;
  }

  setSelectedClip(id: string | null): void {
    this.selectedClipId = id;
    this.emit();
  }

  // ---------- 代次令牌 ----------
  /** 每次结构变更调用：作废旧异步任务并停止旧播放 */
  private bumpGeneration(): void {
    this.generation += 1;
    for (const t of this.activeTokens) t.cancel();
    this.activeTokens.clear();
    this.playback.stop();
    this.playing = false;
  }

  /** 生成一个会在下次变更时自动作废的令牌 */
  issueToken(): { token: TaskToken; generation: number } {
    const gen = this.generation;
    const token = new TaskToken();
    this.activeTokens.add(token);
    return { token, generation: gen };
  }

  isStale(generation: number): boolean {
    return generation !== this.generation;
  }

  // ---------- 工程 ----------
  async listProjects(): Promise<ProjectSummary[]> {
    return listProjects();
  }

  async createNewProject(name: string): Promise<string> {
    const id = makeId('proj');
    const doc = emptyDoc(name);
    const record: ProjectRecord = { id, name, doc, revision: 1, updatedAt: Date.now() };
    await createProject(record);
    await this.openProject(id);
    return id;
  }

  async openProject(projectId: string): Promise<void> {
    const record = await loadProject(projectId);
    if (!record) throw new Error(`工程不存在: ${projectId}`);
    const log = await loadHistory(projectId);
    const mats = await loadMaterials(projectId);
    this.bumpGeneration();
    this.history = log ? EditorHistory.fromLog(log) : new EditorHistory(record.doc);
    this.materials = mats;
    this.projectId = record.id;
    this.revision = record.revision;
    this.dirty = false;
    this.conflict = null;
    this.selection = null;
    this.headSample = 0;
    this.selectedClipId = null;
    this.waveformCache.clear();
    this.reconcileMaterials();
    this.emit();
  }

  async closeProject(): Promise<void> {
    if (this.dirty) await this.flushSave();
    this.bumpGeneration();
    this.history = null;
    this.materials.clear();
    this.projectId = null;
    this.revision = 0;
    this.dirty = false;
    this.selection = null;
    this.conflict = null;
    this.headSample = 0;
    this.selectedClipId = null;
    this.waveformCache.clear();
    this.emit();
  }

  async removeProject(projectId: string): Promise<void> {
    await dbDeleteProject(projectId);
    if (projectId === this.projectId) await this.closeProject();
  }

  // ---------- 素材 ----------
  getMaterial(id: string): Material | undefined {
    return this.materials.get(id);
  }

  listMaterials(): Material[] {
    return [...this.materials.values()];
  }

  pcmOf = (materialId: string): Float32Array => {
    const m = this.materials.get(materialId);
    if (!m) throw new Error(`素材 PCM 缺失: ${materialId}`);
    return m.pcm;
  };

  /** 新增不可变素材（生成或导入）。素材不进撤销栈，立即落库。 */
  async addMaterial(material: Material): Promise<void> {
    if (!this.projectId) throw new Error('请先新建或打开工程');
    this.materials.set(material.id, material);
    this.ensureHistory().doc.materials.push(this.stripPcm(material));
    this.reconcileMaterials();
    await putMaterials(this.projectId, [material]);
    this.dirty = true;
    this.bumpGeneration();
    this.scheduleSave();
    this.emit();
  }

  private stripPcm(m: Material): MaterialMeta {
    return {
      id: m.id,
      name: m.name,
      kind: m.kind,
      sampleCount: m.sampleCount,
      createdAt: m.createdAt,
    };
  }

  /** 把已知素材元数据并入文档（seek/重放后旧快照可能缺少新素材） */
  private reconcileMaterials(): void {
    if (!this.history) return;
    const doc = this.history.doc;
    const known = new Map(doc.materials.map((m) => [m.id, m]));
    for (const m of this.materials.values()) {
      if (!known.has(m.id)) doc.materials.push(this.stripPcm(m));
    }
  }

  // ---------- 选区 ----------
  setSelection(sel: Selection | null): void {
    this.selection = sel;
    this.emit();
  }

  // ---------- 编辑动作（全部走历史，拒绝则原样保留选区） ----------
  private ensureHistory(): EditorHistory {
    if (!this.history) throw new Error('没有打开的工程');
    return this.history;
  }

  private run(label: string, spec: OpSpec): OpResult {
    const h = this.ensureHistory();
    const result = h.execute(label, spec);
    if (!result.ok) {
      this.lastMessage = `已拒绝：${result.reason}（选区保留）`;
      this.emit();
      return result;
    }
    this.reconcileMaterials();
    this.bumpGeneration();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
    return result;
  }

  addTrack(name: string, color: string): OpResult {
    return this.run('新建轨道', { type: 'addTrack', name, color });
  }

  setTrackLocked(track: Track, locked: boolean): OpResult {
    return this.run(locked ? '锁定轨道' : '解锁轨道', { type: 'lock', trackId: track.id, locked });
  }

  renameTrack(trackId: string, name: string): OpResult {
    return this.run('重命名轨道', { type: 'renameTrack', trackId, name });
  }

  createClip(spec: Omit<Clip, 'id'>): OpResult {
    return this.run('新建片段', { type: 'create', spec });
  }

  moveClip(clipId: string, newStart: number): OpResult {
    return this.run('移动片段', { type: 'move', clipId, newStart });
  }

  setClipGain(clipId: string, gain: number): OpResult {
    return this.run('调整增益', { type: 'gain', clipId, gain });
  }

  trimClipSource(clipId: string, sourceStart: number, sourceEnd: number): OpResult {
    return this.run('裁短片段', { type: 'trim', clipId, sourceStart, sourceEnd });
  }

  splitClip(clipId: string, at: number): OpResult {
    return this.run('拆分片段', { type: 'split', clipId, at });
  }

  // ---------- 交叉淡化（效果与素材 PCM 分离；每次成功编辑 bump 代次，旧试听/渲染作废） ----------
  createCrossfade(spec: {
    firstClipId: string;
    secondClipId: string;
    curve: 'linear' | 'equalPower';
    windowSamples: number;
    bypassed?: boolean;
  }): OpResult {
    return this.run('新建交叉淡化', {
      type: 'xfCreate',
      id: makeId('xf'),
      firstClipId: spec.firstClipId,
      secondClipId: spec.secondClipId,
      curve: spec.curve,
      windowSamples: spec.windowSamples,
      bypassed: spec.bypassed ?? false,
    });
  }

  removeCrossfade(xfId: string): OpResult {
    return this.run('删除交叉淡化', { type: 'xfRemove', xfId });
  }

  setCrossfadeCurve(xfId: string, curve: 'linear' | 'equalPower'): OpResult {
    return this.run('切换淡化曲线', { type: 'xfCurve', xfId, curve });
  }

  setCrossfadeWindow(xfId: string, windowSamples: number): OpResult {
    return this.run('调整淡化窗', { type: 'xfWindow', xfId, windowSamples });
  }

  setCrossfadeBypassed(xfId: string, bypassed: boolean): OpResult {
    return this.run(bypassed ? '旁路淡化' : '恢复淡化', { type: 'xfBypass', xfId, bypassed });
  }

  deleteSelection(): OpResult {
    if (!this.selection) return { ok: false, reason: '没有选区' };
    const s = this.selection;
    return this.run(s.mode === 'blank' ? '留白删除' : '联动收拢', {
      type: 'delete',
      rangeStart: s.start,
      rangeEnd: s.end,
      mode: s.mode,
      linkedTracks: s.linkedTrackIds,
    });
  }

  undo(): void {
    const h = this.ensureHistory();
    if (!h.canUndo) return;
    h.undo();
    this.reconcileMaterials();
    this.bumpGeneration();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
  }

  redo(): void {
    const h = this.ensureHistory();
    if (!h.canRedo) return;
    h.redo();
    this.reconcileMaterials();
    this.bumpGeneration();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
  }

  /** 恢复到第 step 步：记录实际检查点与重放命令序号 */
  seekToStep(step: number): void {
    const h = this.ensureHistory();
    const detail = h.seekTo(step);
    this.lastRestoreSteps = { checkpointStep: detail.checkpointStep, replayed: detail.replayed };
    this.reconcileMaterials();
    this.bumpGeneration();
    this.dirty = true;
    this.scheduleSave();
    this.emit();
  }

  historyMetrics(initialClipCount: number): HistoryMetrics {
    return this.ensureHistory().metrics(initialClipCount);
  }

  historyLog(): HistoryLog {
    return this.ensureHistory().toLog();
  }

  get stepInfo(): { cursor: number; total: number; canUndo: boolean; canRedo: boolean } {
    const h = this.history;
    if (!h) return { cursor: 0, total: 0, canUndo: false, canRedo: false };
    return { cursor: h.cursorStep, total: h.appliedCount, canUndo: h.canUndo, canRedo: h.canRedo };
  }

  // ---------- 播放头 ----------
  setHead(sample: number): void {
    this.headSample = Math.max(0, Math.round(sample));
    this.playback.stop();
    this.playing = false;
    this.emit();
  }

  get head(): number {
    return this.headSample;
  }

  get programLengthSamples(): number {
    return this.history ? programLength(this.history.doc) : 0;
  }

  integrityProblems(): string[] {
    return this.history ? checkClipIntegrity(this.history.doc) : [];
  }

  // ---------- 播放（按引用调度，不预混） ----------
  togglePlay(): void {
    if (!this.history) return;
    if (this.playing) {
      this.playback.stop();
      this.playing = false;
      this.emit();
      return;
    }
    const doc = this.history.doc;
    const length = programLength(doc);
    if (length === 0) {
      this.lastMessage = '节目为空，没有可播放的片段';
      this.emit();
      return;
    }
    const from = Math.min(this.headSample, length);
    (this.playback as PlaybackEngine).play(doc, this.pcmOf, from, length);
    this.playing = true;
    this.emit();
  }

  stopPlay(): void {
    this.playback.stop();
    this.playing = false;
    this.emit();
  }

  /**
   * 导出 WAV：先固定导出快照（引用与编辑状态），再实际解析引用渲染。
   * 超幅 => OverrangeError，拒绝导出，绝不截顶。
   * 导出启动后文档再变化，也只影响下一次导出（本次基于快照）。
   */
  exportWav(): ExportOutcome {
    if (!this.history) throw new Error('没有打开的工程');
    const problems = checkClipIntegrity(this.history.doc);
    if (problems.length > 0) throw new Error(`完整性校验失败：${problems.join('；')}`);
    const snapshot = buildExportSnapshot(this.history.doc);
    const rendered = renderProgram(snapshot.doc, this.pcmOf);
    if (rendered.overrange) throw new OverrangeError(rendered.peak, rendered.peakAt);
    const buffer = encodeWav16(rendered.pcm);
    return {
      blob: new Blob([buffer], { type: 'audio/wav' }),
      peak: rendered.peak,
      peakAt: rendered.peakAt,
      lengthSamples: rendered.lengthSamples,
      snapshot,
    };
  }

  // ---------- 波形（异步、代次保护） ----------
  async getWaveform(materialId: string): Promise<Float32Array | null> {
    const cached = this.waveformCache.get(materialId);
    if (cached) return cached;
    const m = this.materials.get(materialId);
    if (!m) return null;
    const { token, generation } = this.issueToken();
    const { computeWaveformPeaks } = await import('../audio/render');
    const peaks = await computeWaveformPeaks(m.pcm, 240, token);
    if (this.isStale(generation)) return null; // 旧任务，丢弃
    this.waveformCache.set(materialId, peaks);
    this.emit();
    return peaks;
  }

  // ---------- 保存 ----------
  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    if (!this.projectId || this.conflict) return; // 冲突未解决前不自动覆盖
    this.saveTimer = setTimeout(() => {
      void this.flushSave();
    }, AUTOSAVE_DELAY);
  }

  async flushSave(): Promise<void> {
    if (!this.projectId || !this.history || !this.dirty || this.saving) return;
    this.saving = true;
    this.emit();
    const record: ProjectRecord = {
      id: this.projectId,
      name: this.history.doc.programName,
      doc: structuredClone(this.history.doc),
      revision: this.revision,
      updatedAt: Date.now(),
    };
    try {
      const saved = await saveProject(record, this.revision);
      await saveHistory(this.projectId, this.history.toLog());
      this.revision = saved.revision;
      this.dirty = false;
      this.lastMessage = `已自动保存（修订号 ${this.revision}）`;
    } catch (e) {
      if (e instanceof ConflictError) {
        const remote = await loadProject(this.projectId);
        this.conflict = { expected: e.expectedRevision, actual: e.actualRevision, remote };
        this.lastMessage = '保存冲突：工程已在其他标签修改';
      } else {
        this.lastMessage = `保存失败：${(e as Error).message}`;
      }
    } finally {
      this.saving = false;
      this.emit();
    }
  }

  /** 冲突解决：放弃本地，载入远端版本 */
  async resolveConflictReload(): Promise<void> {
    if (!this.projectId || !this.conflict) return;
    await this.openProject(this.projectId);
    this.lastMessage = '已载入其他标签保存的版本';
    this.emit();
  }

  /** 冲突解决：本地版本另存为新工程 */
  async resolveConflictSaveAs(newName: string): Promise<void> {
    if (!this.history) return;
    const newId = makeId('proj');
    const rec = await saveAsNewProject(
      newId,
      newName,
      this.history.doc,
      this.listMaterials(),
      this.history.toLog(),
    );
    this.projectId = rec.id;
    this.revision = rec.revision;
    this.conflict = null;
    this.dirty = false;
    this.lastMessage = `已另存为新工程「${newName}」`;
    this.emit();
  }

  clearMessage(): void {
    this.lastMessage = null;
    this.emit();
  }
}

// 引擎动作再导出，供无 store 的测试/脚本直接使用
export {
  addTrack,
  createClip,
  deleteRange,
  moveClip,
  setClipGain,
  setTrackLocked,
  splitClip,
  trimClipSource,
  renameTrack,
  createCrossfade,
  removeCrossfade,
  setCrossfadeCurve,
  setCrossfadeWindow,
  setCrossfadeBypassed,
  effectiveOverlapSamples,
};
