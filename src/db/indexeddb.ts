/**
 * IndexedDB 持久化。
 *
 * 三个对象仓库：
 * - projects：工程文档（TimelineDoc，仅含素材元数据）+ revision 乐观锁
 * - materials：素材 PCM（Float32Array 结构化克隆），按 projectId 索引，与文档分离存储
 * - history：检查点+命令历史日志
 *
 * 多标签冲突：保存时携带期望 revision，与库内不一致即抛 ConflictError，
 * 由界面决定“载入远端”或“另存为新工程”，绝不静默覆盖。
 * 跨标签变更通过 BroadcastChannel 广播，触发当前标签的冲突提示。
 */
import { Material, MaterialMeta, TimelineDoc } from '../audio/types';
import { HistoryLog } from '../audio/history';

const DB_NAME = 'podcast-workbench-db';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_MATERIALS = 'materials';
const STORE_HISTORY = 'history';
export const CHANNEL_NAME = 'podcast-workbench-sync';

export interface ProjectRecord {
  id: string;
  name: string;
  doc: TimelineDoc;
  revision: number;
  updatedAt: number;
}

interface MaterialRecord extends MaterialMeta {
  projectId: string;
  pcm: Float32Array;
}

interface HistoryRecord {
  projectId: string;
  log: HistoryLog;
  updatedAt: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  revision: number;
  updatedAt: number;
  clipCount: number;
  materialCount: number;
}

export class ConflictError extends Error {
  constructor(
    public projectId: string,
    public expectedRevision: number,
    public actualRevision: number,
  ) {
    super(`工程已在其他标签保存：期望修订号 ${expectedRevision}，实际 ${actualRevision}`);
    this.name = 'ConflictError';
  }
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDatabase(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_MATERIALS)) {
        const store = db.createObjectStore(STORE_MATERIALS, { keyPath: ['projectId', 'id'] });
        store.createIndex('projectId', 'projectId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_HISTORY)) {
        db.createObjectStore(STORE_HISTORY, { keyPath: 'projectId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function reqAsPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txAsPromise(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** 新建工程（revision 从 1 开始） */
export async function createProject(record: ProjectRecord): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_PROJECTS, 'readwrite');
  const store = tx.objectStore(STORE_PROJECTS);
  const existing = await reqAsPromise(store.get(record.id));
  if (existing) throw new Error(`工程 ${record.id} 已存在`);
  store.add({ ...record, revision: 1, updatedAt: Date.now() });
  await txAsPromise(tx);
  broadcast({ type: 'project-created', projectId: record.id });
}

export async function listProjects(): Promise<ProjectSummary[]> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_PROJECTS, 'readonly');
  const all = (await reqAsPromise(tx.objectStore(STORE_PROJECTS).getAll())) as ProjectRecord[];
  return all
    .map((p) => ({
      id: p.id,
      name: p.name,
      revision: p.revision,
      updatedAt: p.updatedAt,
      clipCount: p.doc.clips.length,
      materialCount: p.doc.materials.length,
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function loadProject(projectId: string): Promise<ProjectRecord | null> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_PROJECTS, 'readonly');
  const rec = (await reqAsPromise(tx.objectStore(STORE_PROJECTS).get(projectId))) as
    | ProjectRecord
    | undefined;
  return rec ?? null;
}

/**
 * 乐观锁保存：expectedRevision 必须与库内一致，否则抛 ConflictError，
 * 调用方的选区与本地状态保持不变。
 */
export async function saveProject(
  record: ProjectRecord,
  expectedRevision: number,
): Promise<ProjectRecord> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_PROJECTS, 'readwrite');
  const store = tx.objectStore(STORE_PROJECTS);
  const existing = (await reqAsPromise(store.get(record.id))) as ProjectRecord | undefined;
  if (!existing) throw new Error(`工程 ${record.id} 不存在`);
  if (existing.revision !== expectedRevision) {
    tx.abort();
    throw new ConflictError(record.id, expectedRevision, existing.revision);
  }
  const next: ProjectRecord = {
    ...record,
    revision: existing.revision + 1,
    updatedAt: Date.now(),
  };
  store.put(next);
  await txAsPromise(tx);
  broadcast({ type: 'project-saved', projectId: record.id, revision: next.revision });
  return next;
}

/** 冲突解决后另存为全新工程（保留本地工作，不覆盖别人的修订） */
export async function saveAsNewProject(
  newId: string,
  name: string,
  doc: TimelineDoc,
  materials: Material[],
  log: HistoryLog,
): Promise<ProjectRecord> {
  const db = await openDatabase();
  const tx = db.transaction([STORE_PROJECTS, STORE_MATERIALS, STORE_HISTORY], 'readwrite');
  const record: ProjectRecord = {
    id: newId,
    name,
    doc: structuredClone(doc),
    revision: 1,
    updatedAt: Date.now(),
  };
  tx.objectStore(STORE_PROJECTS).add(record);
  const matStore = tx.objectStore(STORE_MATERIALS);
  for (const m of materials) {
    const rec: MaterialRecord = {
      projectId: newId,
      id: m.id,
      name: m.name,
      kind: m.kind,
      sampleCount: m.sampleCount,
      createdAt: m.createdAt,
      pcm: m.pcm,
    };
    matStore.add(rec);
  }
  const hist: HistoryRecord = { projectId: newId, log: structuredClone(log), updatedAt: Date.now() };
  tx.objectStore(STORE_HISTORY).put(hist);
  await txAsPromise(tx);
  broadcast({ type: 'project-created', projectId: newId });
  return record;
}

export async function deleteProject(projectId: string): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction([STORE_PROJECTS, STORE_MATERIALS, STORE_HISTORY], 'readwrite');
  tx.objectStore(STORE_PROJECTS).delete(projectId);
  const matIndex = tx.objectStore(STORE_MATERIALS).index('projectId');
  const matKeys = await reqAsPromise(matIndex.getAllKeys());
  for (const key of matKeys) tx.objectStore(STORE_MATERIALS).delete(key);
  tx.objectStore(STORE_HISTORY).delete(projectId);
  await txAsPromise(tx);
  broadcast({ type: 'project-deleted', projectId });
}

export async function putMaterials(projectId: string, materials: Material[]): Promise<void> {
  if (materials.length === 0) return;
  const db = await openDatabase();
  const tx = db.transaction(STORE_MATERIALS, 'readwrite');
  const store = tx.objectStore(STORE_MATERIALS);
  for (const m of materials) {
    const rec: MaterialRecord = {
      projectId,
      id: m.id,
      name: m.name,
      kind: m.kind,
      sampleCount: m.sampleCount,
      createdAt: m.createdAt,
      pcm: m.pcm,
    };
    store.put(rec);
  }
  await txAsPromise(tx);
}

export async function loadMaterials(projectId: string): Promise<Map<string, Material>> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_MATERIALS, 'readonly');
  const index = tx.objectStore(STORE_MATERIALS).index('projectId');
  const records = (await reqAsPromise(index.getAll(projectId))) as MaterialRecord[];
  const map = new Map<string, Material>();
  for (const r of records) {
    map.set(r.id, {
      id: r.id,
      name: r.name,
      kind: r.kind,
      sampleCount: r.sampleCount,
      createdAt: r.createdAt,
      pcm: r.pcm,
    });
  }
  return map;
}

export async function saveHistory(projectId: string, log: HistoryLog): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_HISTORY, 'readwrite');
  const rec: HistoryRecord = { projectId, log: structuredClone(log), updatedAt: Date.now() };
  tx.objectStore(STORE_HISTORY).put(rec);
  await txAsPromise(tx);
}

export async function loadHistory(projectId: string): Promise<HistoryLog | null> {
  const db = await openDatabase();
  const tx = db.transaction(STORE_HISTORY, 'readonly');
  const rec = (await reqAsPromise(tx.objectStore(STORE_HISTORY).get(projectId))) as
    | HistoryRecord
    | undefined;
  return rec?.log ?? null;
}

/** 测试辅助：重置单例连接 */
export function _resetDbPromise(): void {
  dbPromise = null;
}

export type SyncMessage =
  | { type: 'project-saved'; projectId: string; revision: number }
  | { type: 'project-created'; projectId: string }
  | { type: 'project-deleted'; projectId: string };

let channel: BroadcastChannel | null = null;

export function getSyncChannel(): BroadcastChannel | null {
  if (channel) return channel;
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
  } catch {
    channel = null; // 环境不支持时退化为无跨标签广播，乐观锁仍会拦住冲突保存
  }
  return channel;
}

function broadcast(msg: SyncMessage): void {
  try {
    getSyncChannel()?.postMessage(msg);
  } catch {
    /* 环境不支持时退化为无广播 */
  }
}
