import { useEffect, useState } from 'react';
import type { WorkbenchStore } from '../state/store';
import type { ProjectSummary } from '../db/indexeddb';
import { formatSeconds } from '../audio/types';

export function ProjectList({ store }: { store: WorkbenchStore }): JSX.Element {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [name, setName] = useState('我的播客节目');

  const refresh = () => {
    void store.listProjects().then(setProjects);
  };
  useEffect(refresh, [store]);

  return (
    <main className="project-list">
      <section className="card">
        <h2>新建工程</h2>
        <div className="row">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="节目名称" />
          <button
            className="primary"
            onClick={() =>
              void store.createNewProject(name.trim() || '未命名节目').then(() => undefined)
            }
          >
            创建并打开
          </button>
        </div>
        <p className="hint">所有数据仅保存在本浏览器 IndexedDB 中，无后台服务也能完整工作。</p>
      </section>

      <section className="card">
        <h2>已有工程（刷新后可继续编辑）</h2>
        {projects.length === 0 && <p className="hint">还没有工程。</p>}
        <ul className="projects">
          {projects.map((p) => (
            <li key={p.id} className="project-item">
              <div>
                <strong>{p.name}</strong>
                <div className="hint">
                  修订号 {p.revision} · {p.clipCount} 片段 · {p.materialCount} 素材 ·
                  更新于 {new Date(p.updatedAt).toLocaleString()}
                </div>
              </div>
              <div className="row">
                <button className="primary" onClick={() => void store.openProject(p.id)}>
                  打开
                </button>
                <button
                  className="danger"
                  onClick={() => {
                    if (confirm(`删除工程「${p.name}」？此操作不可恢复。`)) {
                      void store.removeProject(p.id).then(refresh);
                    }
                  }}
                >
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
        <p className="hint">
          时间单位说明：内部全部为整数样本（48kHz），界面秒数仅供阅读，例如{' '}
          {formatSeconds(48000)} = 48000 样本。
        </p>
      </section>
    </main>
  );
}
