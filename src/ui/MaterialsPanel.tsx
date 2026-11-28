import { useEffect, useState } from 'react';
import type { Material } from '../audio/types';
import { SAMPLE_RATE, samplesToSeconds } from '../audio/types';
import type { WorkbenchStore } from '../state/store';

const KIND_LABEL: Record<Material['kind'], string> = {
  voice: '口播替代音',
  marker: '短音标记',
  music: '音乐',
  imported: '导入 WAV',
};

/** 单素材波形条（异步、代次保护，旧任务结果自动丢弃） */
function Waveform({ store, material }: { store: WorkbenchStore; material: Material }): JSX.Element {
  const [peaks, setPeaks] = useState<Float32Array | null>(null);
  useEffect(() => {
    let alive = true;
    void store.getWaveform(material.id).then((p) => {
      if (alive && p) setPeaks(p);
    });
    return () => {
      alive = false;
    };
  }, [store, material.id]);

  const width = 200;
  const height = 36;
  const points: string[] = [];
  if (peaks) {
    const n = peaks.length / 2;
    for (let i = 0; i < n; i += 1) {
      const x = (i / n) * width;
      const yMin = height / 2 + peaks[i * 2] * (height / 2 - 2);
      const yMax = height / 2 + peaks[i * 2 + 1] * (height / 2 - 2);
      points.push(`${x.toFixed(1)},${yMin.toFixed(1)} ${x.toFixed(1)},${yMax.toFixed(1)}`);
    }
  }
  return (
    <svg width={width} height={height} className="waveform" aria-label="素材波形">
      <line x1={0} y1={height / 2} x2={width} y2={height / 2} stroke="#444" strokeWidth={0.5} />
      {peaks &&
        points.map((p, i) => (
          <polyline key={i} points={p} stroke="#6ea8fe" strokeWidth={1} fill="none" />
        ))}
    </svg>
  );
}

export function MaterialsPanel({
  store,
  materials,
  onGenerateVoice,
  onGenerateMarker,
  onGenerateMusic,
  onImportClick,
}: {
  store: WorkbenchStore;
  materials: Material[];
  onGenerateVoice: () => void;
  onGenerateMarker: () => void;
  onGenerateMusic: () => void;
  onImportClick: () => void;
}): JSX.Element {
  const snap = store.getSnapshot();
  const addToTrack = (material: Material, trackId: string) => {
    // 新片段放到节目末尾（该轨视角），引用素材完整源区间
    const trackClips = snap.doc.clips.filter((c) => c.trackId === trackId);
    const start = trackClips.reduce((max, c) => Math.max(max, c.start + (c.sourceEnd - c.sourceStart)), 0);
    const r = store.createClip({
      trackId,
      materialId: material.id,
      sourceStart: 0,
      sourceEnd: material.sampleCount,
      start,
      gain: 1,
    });
    if (!r.ok) alert(r.reason);
  };

  return (
    <aside className="panel materials-panel">
      <h2>素材库（不可变资产）</h2>
      <div className="panel-actions">
        <button onClick={onGenerateVoice}>+ 口播替代音 12s</button>
        <button onClick={onGenerateMarker}>+ 短音标记 2s</button>
        <button onClick={onGenerateMusic}>+ 音乐 16s</button>
        <button onClick={onImportClick}>+ 导入 WAV</button>
      </div>
      <p className="hint">仅接受 {SAMPLE_RATE}Hz 单声道整数 PCM WAV；素材保持原样，片段只保存引用。</p>

      <ul className="material-list">
        {materials.map((m) => (
          <li key={m.id} className="material-item">
            <div className="material-head">
              <strong title={m.id}>{m.name}</strong>
              <span className="badge">{KIND_LABEL[m.kind]}</span>
            </div>
            <div className="hint">
              {m.sampleCount} 样本 · {samplesToSeconds(m.sampleCount).toFixed(3)}s
            </div>
            <Waveform store={store} material={m} />
            <select
              defaultValue=""
              onChange={(e) => {
                if (e.target.value) addToTrack(m, e.target.value);
                e.target.value = '';
              }}
            >
              <option value="">添加到轨道…</option>
              {snap.doc.tracks.map((t) => (
                <option key={t.id} value={t.id} disabled={t.locked}>
                  {t.name}
                  {t.locked ? '（已锁）' : ''}
                </option>
              ))}
            </select>
          </li>
        ))}
        {materials.length === 0 && <li className="hint">还没有素材，先代码生成或导入一个。</li>}
      </ul>
    </aside>
  );
}
