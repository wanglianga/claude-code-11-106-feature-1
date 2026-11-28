import { useRef, useState } from 'react';
import type { WorkbenchStore } from '../state/store';
import type { DeleteMode } from '../audio/timeline';
import { SAMPLE_RATE, clipLength, clipProgramRange, formatSeconds } from '../audio/types';
import { fadeWindowRegion } from '../audio/crossfade';

const TRACK_HEIGHT = 84;
const RULER_HEIGHT = 34;
const LABEL_WIDTH = 150;

const PALETTE = ['#4f8cff', '#35b779', '#f58518', '#b07cc6', '#e45756', '#54a24b'];

export function TimelineView({ store }: { store: WorkbenchStore }): JSX.Element {
  const snap = store.getSnapshot();
  const [pxPerSecond, setPxPerSecond] = useState(40);
  const pxPerSample = pxPerSecond / SAMPLE_RATE;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const [dragRange, setDragRange] = useState<{ start: number; end: number } | null>(null);
  const [dragClip, setDragClip] = useState<{ id: string; baseStart: number; dxSamples: number } | null>(null);

  const programLen = Math.max(store.programLengthSamples, SAMPLE_RATE * 5);
  const contentWidth = Math.max(800, programLen * pxPerSample + 200);

  const xToSample = (clientX: number, el: HTMLElement): number => {
    const rect = el.getBoundingClientRect();
    const x = clientX - rect.left + (scrollRef.current?.scrollLeft ?? 0) - LABEL_WIDTH;
    return Math.max(0, Math.round(x / pxPerSample));
  };

  // ---------- 标尺：单击定位播放头，拖拽建选区 ----------
  const onRulerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const s = xToSample(e.clientX, e.currentTarget);
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setDragRange({ start: s, end: s });
  };
  const onRulerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRange) return;
    const s = xToSample(e.clientX, e.currentTarget);
    setDragRange({ ...dragRange, end: s });
  };
  const onRulerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRange) return;
    const [a, b] = [Math.min(dragRange.start, dragRange.end), Math.max(dragRange.start, dragRange.end)];
    if (b - a < SAMPLE_RATE * 0.02) {
      store.setHead(a); // 视为单击：定位播放头
    } else {
      const prev = snap.selection;
      store.setSelection({
        start: a,
        end: b,
        mode: prev?.mode ?? 'blank',
        linkedTrackIds: prev?.linkedTrackIds ?? snap.doc.tracks.filter((t) => !t.locked).map((t) => t.id),
      });
    }
    setDragRange(null);
    void e;
  };

  // ---------- 片段拖拽移动 ----------
  const onClipDown = (e: React.PointerEvent<HTMLDivElement>, clipId: string, baseStart: number) => {
    e.stopPropagation();
    const track = snap.doc.tracks.find((t) => t.id === snap.doc.clips.find((c) => c.id === clipId)?.trackId);
    if (track?.locked) return;
    store.setSelectedClip(clipId);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const move = (ev: PointerEvent) => {
      const dx = Math.round(((ev.clientX - startX) / pxPerSecond) * SAMPLE_RATE);
      setDragClip({ id: clipId, baseStart, dxSamples: dx });
    };
    const up = (ev: PointerEvent) => {
      const dx = Math.round(((ev.clientX - startX) / pxPerSecond) * SAMPLE_RATE);
      const target = Math.max(0, baseStart + dx);
      setDragClip(null);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (target !== baseStart) {
        const r = store.moveClip(clipId, target); // 锁轨/非法时整次拒绝，选区不动
        if (!r.ok) alert(r.reason);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const activeRange = dragRange
    ? [Math.min(dragRange.start, dragRange.end), Math.max(dragRange.start, dragRange.end)]
    : snap.selection
      ? [snap.selection.start, snap.selection.end]
      : null;

  const setMode = (mode: DeleteMode) => {
    if (snap.selection) store.setSelection({ ...snap.selection, mode });
  };
  const toggleLinked = (trackId: string) => {
    if (!snap.selection) return;
    const set = new Set(snap.selection.linkedTrackIds);
    if (set.has(trackId)) set.delete(trackId);
    else set.add(trackId);
    store.setSelection({ ...snap.selection, linkedTrackIds: [...set] });
  };

  const ticks: number[] = [];
  for (let s = 0; s <= programLen / SAMPLE_RATE; s += 1) ticks.push(s * SAMPLE_RATE);

  return (
    <section className="panel timeline-panel">
      <div className="timeline-toolbar">
        <button
          onClick={() => {
            const r = store.addTrack(`轨道 ${snap.doc.tracks.length + 1}`, PALETTE[snap.doc.tracks.length % PALETTE.length]);
            if (!r.ok) alert(r.reason);
          }}
        >
          + 新建轨道
        </button>
        <span className="hint">标尺单击定位播放头，拖拽划出删除选区</span>
        <button onClick={() => setPxPerSecond((v) => Math.max(8, v - 16))}>缩小</button>
        <button onClick={() => setPxPerSecond((v) => Math.min(240, v + 16))}>放大</button>
        <span className="hint">{pxPerSecond} px/秒</span>
      </div>

      {snap.selection && (
        <div className="selection-bar">
          <span>
            选区 [{formatSeconds(snap.selection.start)} → {formatSeconds(snap.selection.end)}]，
            共 {snap.selection.end - snap.selection.start} 样本
          </span>
          <label>
            <input type="radio" checked={snap.selection.mode === 'blank'} onChange={() => setMode('blank')} />
            留白删除（保持其他素材时码对齐）
          </label>
          <label>
            <input type="radio" checked={snap.selection.mode === 'ripple'} onChange={() => setMode('ripple')} />
            联动收拢（缩短节目，移动后文）
          </label>
          <span className="hint">联动轨道：</span>
          {snap.doc.tracks.map((t) => (
            <label key={t.id} className="linked-chip">
              <input
                type="checkbox"
                checked={snap.selection!.linkedTrackIds.includes(t.id)}
                disabled={t.locked}
                onChange={() => toggleLinked(t.id)}
              />
              {t.name}
              {t.locked ? '🔒' : ''}
            </label>
          ))}
          <button
            className="danger"
            onClick={() => {
              const r = store.deleteSelection();
              if (!r.ok) alert(r.reason);
            }}
          >
            执行删除
          </button>
          <button onClick={() => store.setSelection(null)}>清除选区</button>
        </div>
      )}

      <div className="timeline-scroll" ref={scrollRef}>
        <div className="timeline-content" style={{ width: contentWidth }}>
          {/* 标尺 */}
          <div className="ruler-row" style={{ height: RULER_HEIGHT }}>
            <div className="track-label" style={{ width: LABEL_WIDTH }}>
              时间 →
            </div>
            <div
              ref={rulerRef}
              className="ruler"
              style={{ left: LABEL_WIDTH, width: contentWidth - LABEL_WIDTH, height: RULER_HEIGHT }}
              onPointerDown={onRulerDown}
              onPointerMove={onRulerMove}
              onPointerUp={onRulerUp}
            >
              {ticks.map((t) => (
                <div key={t} className="tick" style={{ left: t * pxPerSample }}>
                  <span>{(t / SAMPLE_RATE).toFixed(0)}s</span>
                </div>
              ))}
            </div>
          </div>

          {/* 轨道 */}
          {snap.doc.tracks.map((track) => (
            <div key={track.id} className="track-row" style={{ height: TRACK_HEIGHT }}>
              <div className="track-label" style={{ width: LABEL_WIDTH }}>
                <span className="track-dot" style={{ background: track.color }} />
                <span title={track.id}>{track.name}</span>
                <button onClick={() => store.setTrackLocked(track, !track.locked)}>
                  {track.locked ? '🔒' : '🔓'}
                </button>
              </div>
              <div
                className={`track-lane ${track.locked ? 'locked' : ''}`}
                style={{ left: LABEL_WIDTH, width: contentWidth - LABEL_WIDTH, height: TRACK_HEIGHT }}
                onPointerDown={(e) => {
                  if (e.target === e.currentTarget) store.setHead(xToSample(e.clientX, e.currentTarget));
                }}
              >
                {activeRange && (
                  <div
                    className={`range-highlight ${snap.selection?.mode ?? 'blank'}`}
                    style={{
                      left: activeRange[0] * pxPerSample,
                      width: (activeRange[1] - activeRange[0]) * pxPerSample,
                    }}
                  />
                )}
                {snap.doc.clips
                  .filter((c) => c.trackId === track.id)
                  .map((c) => {
                    const [, end] = clipProgramRange(c);
                    const dragging = dragClip?.id === c.id;
                    const left = (dragging ? dragClip!.baseStart + dragClip!.dxSamples : c.start) * pxPerSample;
                    const width = clipLength(c) * pxPerSample;
                    const mat = snap.doc.materials.find((m) => m.id === c.materialId);
                    return (
                      <div
                        key={c.id}
                        className={`clip-block ${snap.selectedClipId === c.id ? 'selected' : ''} ${track.locked ? 'is-locked' : ''}`}
                        style={{ left, width, background: track.color }}
                        onPointerDown={(e) => onClipDown(e, c.id, c.start)}
                        title={`${mat?.name ?? c.materialId}\n源[${c.sourceStart},${c.sourceEnd}) 起${c.start} 增益${c.gain} 止${end}`}
                      >
                        <span className="clip-label">{mat?.name ?? c.materialId.slice(-6)}</span>
                        <span className="clip-meta">
                          [{c.sourceStart},{c.sourceEnd}) g={c.gain}
                        </span>
                        {(snap.doc.crossfades ?? [])
                          .filter((xf) => xf.firstClipId === c.id || xf.secondClipId === c.id)
                          .map((xf) => {
                            const region = fadeWindowRegion(snap.doc, xf);
                            if (!region) return null;
                            const side = xf.firstClipId === c.id ? 'out' : 'in';
                            return (
                              <span
                                key={xf.id}
                                className={`fade-window ${side} ${xf.bypassed ? 'bypassed' : ''}`}
                                title={`交叉淡化 ${xf.curve} 窗${xf.windowSamples}样本${xf.bypassed ? '（旁路）' : ''}`}
                                style={{
                                  left: (region.start - c.start) * pxPerSample,
                                  width: (region.end - region.start) * pxPerSample,
                                }}
                              />
                            );
                          })}
                      </div>
                    );
                  })}
              </div>
            </div>
          ))}
          {snap.doc.tracks.length === 0 && (
            <p className="hint empty-hint">还没有轨道。点击上方“新建轨道”，再从左侧素材库添加片段。</p>
          )}

          {/* 播放头 */}
          <div
            className="playhead"
            style={{ left: LABEL_WIDTH + snap.headSample * pxPerSample, height: RULER_HEIGHT + snap.doc.tracks.length * TRACK_HEIGHT }}
          />
        </div>
      </div>
    </section>
  );
}
