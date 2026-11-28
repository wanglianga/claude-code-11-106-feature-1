import type { WorkbenchStore } from '../state/store';
import { SAMPLE_RATE } from '../audio/types';

export function Toolbar({
  store,
  onExport,
  onImportClick,
}: {
  store: WorkbenchStore;
  onExport: () => void;
  onImportClick: () => void;
}): JSX.Element {
  const snap = store.getSnapshot();
  const info = store.stepInfo;
  return (
    <header className="topbar editor-topbar">
      <div className="toolbar-group">
        <strong className="program-name">{snap.projectName}</strong>
        <span className="badge">修订 {snap.revision}</span>
        {snap.dirty && <span className="badge dirty">未保存</span>}
        {snap.saving && <span className="badge">保存中…</span>}
      </div>

      <div className="toolbar-group">
        <button onClick={() => store.undo()} disabled={!info.canUndo}>
          ↶ 撤销
        </button>
        <button onClick={() => store.redo()} disabled={!info.canRedo}>
          ↷ 重做
        </button>
        <span className="badge">
          步骤 {info.cursor}/{info.total}
        </span>
        <button onClick={() => store.seekToStep(Math.max(0, info.cursor - 1))} disabled={info.cursor === 0}>
          恢复到上一步（检查点重放）
        </button>
      </div>

      <div className="toolbar-group">
        <button className="primary" onClick={() => store.togglePlay()}>
          {snap.playing ? '⏸ 暂停' : '▶ 试听'}
        </button>
        <button onClick={() => store.stopPlay()}>⏹ 停止</button>
        <button onClick={onImportClick}>导入 48k 单声道 WAV</button>
        <button className="primary" onClick={onExport}>
          导出 WAV（16-bit PCM）
        </button>
        <button
          onClick={() => {
            if (confirm('保存并关闭当前工程？')) void store.closeProject();
          }}
        >
          关闭工程
        </button>
      </div>

      <div className="toolbar-group head-readout">
        <span>
          播放头 {snap.headSample} 样本 / {(snap.headSample / SAMPLE_RATE).toFixed(3)}s
        </span>
        <span>节目长 {store.programLengthSamples} 样本</span>
      </div>
      {snap.lastMessage && (
        <div className="toast" onClick={() => store.clearMessage()}>
          {snap.lastMessage}
        </div>
      )}
    </header>
  );
}
