import { useEffect, useMemo, useRef, useState } from 'react';
import { PlaybackEngine } from './audio/playback';
import { parseWav, WavFormatError } from './audio/wav';
import { generateMarker, generateMusic, generateVoice } from './audio/generator';
import { SAMPLE_RATE, makeId, type Material } from './audio/types';
import { OverrangeError, WorkbenchStore } from './state/store';
import { useStore } from './ui/useStore';
import { ProjectList } from './ui/ProjectList';
import { Toolbar } from './ui/Toolbar';
import { MaterialsPanel } from './ui/MaterialsPanel';
import { TimelineView } from './ui/TimelineView';
import { Inspector } from './ui/Inspector';

export function App(): JSX.Element {
  const playbackRef = useRef<PlaybackEngine | null>(null);
  const storeRef = useRef<WorkbenchStore | null>(null);
  if (!playbackRef.current) playbackRef.current = new PlaybackEngine();
  if (!storeRef.current) storeRef.current = new WorkbenchStore(playbackRef.current);
  const store = storeRef.current;
  const snap = useStore(store);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportInfo, setExportInfo] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      void playbackRef.current?.dispose();
    };
  }, []);

  const materials = useMemo(() => store.listMaterials(), [snap.doc.materials.length, snap.projectId]);

  if (!snap.projectId) {
    return (
      <div className="app-shell">
        <header className="topbar">
          <h1>播客多轨剪辑工作台</h1>
          <p className="subtitle">本地浏览器 · React + TypeScript + IndexedDB + Web Audio · 48kHz 单声道</p>
        </header>
        <ProjectList store={store} />
      </div>
    );
  }

  const handleFiles = async (files: FileList | null) => {
    if (!files) return;
    for (const file of Array.from(files)) {
      try {
        const buf = await file.arrayBuffer();
        const parsed = parseWav(buf);
        const material: Material = {
          id: makeId('mat'),
          name: file.name.replace(/\.wav$/i, ''),
          kind: 'imported',
          sampleCount: parsed.pcm.length,
          createdAt: Date.now(),
          pcm: parsed.pcm,
        };
        await store.addMaterial(material);
      } catch (e) {
        alert(`导入失败（${file.name}）：${(e as WavFormatError).message}`);
      }
    }
  };

  const doExport = () => {
    setExportError(null);
    setExportInfo(null);
    try {
      const outcome = store.exportWav();
      const url = URL.createObjectURL(outcome.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${snap.projectName || 'program'}_${outcome.lengthSamples}samples.wav`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      setExportInfo(
        `导出成功：${outcome.lengthSamples} 样本（${(outcome.lengthSamples / SAMPLE_RATE).toFixed(3)}s）` +
          `，峰值 ${outcome.peak.toFixed(4)} @样本${outcome.peakAt}，片段 ${outcome.snapshot.clipCount} 个；` +
          `快照已固定，后续编辑只影响下次导出。`,
      );
    } catch (e) {
      if (e instanceof OverrangeError) {
        setExportError(e.message);
      } else {
        setExportError((e as Error).message);
      }
    }
  };

  return (
    <div className="app-shell editor">
      <Toolbar store={store} onExport={doExport} onImportClick={() => fileInputRef.current?.click()} />
      <input
        ref={fileInputRef}
        type="file"
        accept=".wav,audio/wav,audio/x-wav"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => void handleFiles(e.target.files)}
      />
      <div className="workspace">
        <MaterialsPanel
          store={store}
          materials={materials}
          onGenerateVoice={() => void store.addMaterial(generateVoice(12))}
          onGenerateMarker={() => void store.addMaterial(generateMarker(2, 0.5))}
          onGenerateMusic={() => void store.addMaterial(generateMusic(16))}
          onImportClick={() => fileInputRef.current?.click()}
        />
        <TimelineView store={store} />
        <Inspector store={store} />
      </div>

      {snap.conflict && (
        <div className="modal-backdrop">
          <div className="modal">
            <h3>多标签保存冲突</h3>
            <p>
              本地基于修订号 {snap.conflict.expected}，另一标签已保存到修订号 {snap.conflict.actual}。
              为避免覆盖，本次保存被拒绝，编辑与选区均保留。
            </p>
            <div className="modal-actions">
              <button onClick={() => void store.resolveConflictReload()}>载入远端版本（放弃本地）</button>
              <button onClick={() => void store.resolveConflictSaveAs(`${snap.projectName}-本地副本`)}>
                另存为新工程
              </button>
            </div>
          </div>
        </div>
      )}

      {exportError && (
        <div className="modal-backdrop">
          <div className="modal">
            <h3>导出被拒绝</h3>
            <p>{exportError}</p>
            <p className="hint">请在右侧检查器调低相关片段增益后再导出，系统不会悄悄截顶。</p>
            <div className="modal-actions">
              <button onClick={() => setExportError(null)}>知道了，去调整</button>
            </div>
          </div>
        </div>
      )}

      {exportInfo && (
        <div className="modal-backdrop">
          <div className="modal">
            <h3>导出完成</h3>
            <p>{exportInfo}</p>
            <div className="modal-actions">
              <button onClick={() => setExportInfo(null)}>关闭</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
