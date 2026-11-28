import { useState } from 'react';
import type { WorkbenchStore } from '../state/store';
import { SAMPLE_RATE, clipLength, formatSeconds } from '../audio/types';
import { MIN_FADE_SAMPLES, fadeWindowRegion } from '../audio/crossfade';
import { effectiveOverlapSamples } from '../audio/timeline';

export function Inspector({ store }: { store: WorkbenchStore }): JSX.Element {
  const snap = store.getSnapshot();
  const selectedClipId = snap.selectedClipId;
  const clip = snap.doc.clips.find((c) => c.id === selectedClipId) ?? null;
  const problems = store.integrityProblems();

  return (
    <aside className="panel inspector">
      <h2>检查器</h2>

      <section>
        <h3>轨道</h3>
        {snap.doc.tracks.length === 0 && <p className="hint">还没有轨道，先在时间线区新建。</p>}
        <ul className="track-list">
          {snap.doc.tracks.map((t) => (
            <li key={t.id} className="track-item">
              <span className="track-dot" style={{ background: t.color }} />
              <input
                className="track-name-input"
                value={t.name}
                onChange={(e) => store.renameTrack(t.id, e.target.value)}
              />
              <button
                className={t.locked ? 'danger' : ''}
                onClick={() => store.setTrackLocked(t, !t.locked)}
              >
                {t.locked ? '🔒 已锁' : '🔓 锁定'}
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h3>片段选择与编辑</h3>
        <select value={selectedClipId ?? ''} onChange={(e) => store.setSelectedClip(e.target.value || null)}>
          <option value="">选择片段…</option>
          {snap.doc.clips.map((c) => (
            <option key={c.id} value={c.id}>
              {c.id.slice(-6)} · 轨 {snap.doc.tracks.find((t) => t.id === c.trackId)?.name ?? c.trackId.slice(-4)}
            </option>
          ))}
        </select>

        {clip && (
          <div className="clip-editor">
            <div className="hint">
              源区间 [{clip.sourceStart}, {clip.sourceEnd})，长度 {formatSeconds(clipLength(clip))}
              <br />
              节目起点 {clip.start}（{formatSeconds(clip.start)}）
            </div>
            <label>
              增益（线性）
              <input
                type="number"
                step={0.05}
                min={0}
                value={clip.gain}
                onChange={(e) => store.setClipGain(clip.id, Number(e.target.value))}
              />
            </label>
            <label>
              源起点（秒）
              <input
                type="number"
                step={0.001}
                defaultValue={(clip.sourceStart / SAMPLE_RATE).toFixed(3)}
                onBlur={(e) => {
                  const s = Math.round(Number(e.target.value) * SAMPLE_RATE);
                  const r = store.trimClipSource(clip.id, s, clip.sourceEnd);
                  if (!r.ok) alert(r.reason);
                }}
              />
            </label>
            <label>
              源终点（秒）
              <input
                type="number"
                step={0.001}
                defaultValue={(clip.sourceEnd / SAMPLE_RATE).toFixed(3)}
                onBlur={(e) => {
                  const s = Math.round(Number(e.target.value) * SAMPLE_RATE);
                  const r = store.trimClipSource(clip.id, clip.sourceStart, s);
                  if (!r.ok) alert(r.reason);
                }}
              />
            </label>
            <label>
              节目起点（秒）
              <input
                type="number"
                step={0.001}
                defaultValue={(clip.start / SAMPLE_RATE).toFixed(3)}
                onBlur={(e) => {
                  const s = Math.round(Number(e.target.value) * SAMPLE_RATE);
                  const r = store.moveClip(clip.id, s);
                  if (!r.ok) alert(r.reason);
                }}
              />
            </label>
            <button
              onClick={() => {
                const r = store.splitClip(clip.id, clip.start + Math.floor(clipLength(clip) / 2));
                if (!r.ok) alert(r.reason);
              }}
            >
              从中点拆分
            </button>
          </div>
        )}
      </section>

      <CrossfadePanel store={store} />

      <section>
        <h3>源区间完整性检查</h3>
        {problems.length === 0 ? (
          <p className="hint ok">全部片段的素材标识、源区间、增益与位置合法。</p>
        ) : (
          <ul className="problems">
            {problems.map((p, i) => (
              <li key={i} className="problem">
                {p}
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}

const CURVE_LABEL: Record<'linear' | 'equalPower', string> = {
  linear: '线性 (1−t / t)',
  equalPower: '等功率 (cos / sin)',
};

/** 交叉淡化管理：效果与素材分离保存；所有非法编辑（超重叠、窗相碰、锁轨）由引擎整次拒绝并提示 */
function CrossfadePanel({ store }: { store: WorkbenchStore }): JSX.Element {
  const snap = store.getSnapshot();
  const doc = snap.doc;
  const crossfades = doc.crossfades ?? [];
  const [firstId, setFirstId] = useState('');
  const [secondId, setSecondId] = useState('');
  const [curve, setCurve] = useState<'linear' | 'equalPower'>('equalPower');
  const [windowSeconds, setWindowSeconds] = useState('1');

  const clipName = (id: string): string => {
    const c = doc.clips.find((x) => x.id === id);
    if (!c) return id.slice(-6);
    const mat = doc.materials.find((m) => m.id === c.materialId);
    return `${mat?.name ?? c.materialId.slice(-6)}#${id.slice(-4)}`;
  };
  const lockedOf = (id: string): boolean =>
    doc.tracks.find((t) => t.id === doc.clips.find((c) => c.id === id)?.trackId)?.locked ?? false;

  const overlap = firstId && secondId ? effectiveOverlapSamples(doc, firstId, secondId) : 0;

  const onCreate = () => {
    if (!firstId || !secondId) {
      alert('请先选择淡出侧（前段）与淡入侧（后段）两个片段');
      return;
    }
    if (firstId === secondId) {
      alert('交叉淡化必须连接两个不同片段');
      return;
    }
    const win = Math.max(MIN_FADE_SAMPLES, Math.round(Number(windowSeconds) * SAMPLE_RATE));
    const r = store.createCrossfade({ firstClipId: firstId, secondClipId: secondId, curve, windowSamples: win });
    if (!r.ok) alert(r.reason);
  };

  return (
    <section>
      <h3>交叉淡化（接缝效果，与素材分开保存）</h3>
      {crossfades.length === 0 && <p className="hint">还没有交叉淡化。先让两个片段在时间线上重叠，再在下方创建。</p>}
      <ul className="xf-list">
        {crossfades.map((xf) => {
          const region = fadeWindowRegion(doc, xf);
          const ov = effectiveOverlapSamples(doc, xf.firstClipId, xf.secondClipId);
          const locked = lockedOf(xf.firstClipId) || lockedOf(xf.secondClipId);
          return (
            <li key={xf.id} className={`xf-item ${xf.bypassed ? 'bypassed' : ''}`}>
              <div className="hint">
                {clipName(xf.firstClipId)}（淡出）→ {clipName(xf.secondClipId)}（淡入）
                {locked && ' 🔒'}
                <br />
                有效重叠 {ov} 样本（{formatSeconds(ov)}），淡化窗 {xf.windowSamples} 样本
                {region ? `，节目区间 [${region.start}, ${region.end})` : '，窗口几何失效'}
                <br />
                效果修订号 v{xf.effectVersion}
                {xf.bypassed && ' · 旁路中（硬切叠加）'}
              </div>
              <label>
                曲线
                <select
                  value={xf.curve}
                  disabled={locked}
                  onChange={(e) => {
                    const r = store.setCrossfadeCurve(xf.id, e.target.value as 'linear' | 'equalPower');
                    if (!r.ok) alert(r.reason);
                  }}
                >
                  <option value="linear">{CURVE_LABEL.linear}</option>
                  <option value="equalPower">{CURVE_LABEL.equalPower}</option>
                </select>
              </label>
              <label>
                窗长（秒，≥{MIN_FADE_SAMPLES} 样本且不超重叠）
                <input
                  type="number"
                  step={0.01}
                  min={MIN_FADE_SAMPLES / SAMPLE_RATE}
                  max={ov / SAMPLE_RATE}
                  defaultValue={(xf.windowSamples / SAMPLE_RATE).toFixed(3)}
                  disabled={locked}
                  onBlur={(e) => {
                    const n = Math.round(Number(e.target.value) * SAMPLE_RATE);
                    const r = store.setCrossfadeWindow(xf.id, n);
                    if (!r.ok) {
                      alert(r.reason);
                      e.target.value = (xf.windowSamples / SAMPLE_RATE).toFixed(3);
                    }
                  }}
                />
              </label>
              <div className="xf-actions">
                <button
                  disabled={locked}
                  onClick={() => {
                    const r = store.setCrossfadeBypassed(xf.id, !xf.bypassed);
                    if (!r.ok) alert(r.reason);
                  }}
                >
                  {xf.bypassed ? '取消旁路' : '旁路试听'}
                </button>
                <button
                  className="danger"
                  disabled={locked}
                  onClick={() => {
                    const r = store.removeCrossfade(xf.id);
                    if (!r.ok) alert(r.reason);
                  }}
                >
                  删除效果
                </button>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="xf-create">
        <h4>新建交叉淡化</h4>
        <label>
          淡出侧（前段，1→0）
          <select value={firstId} onChange={(e) => setFirstId(e.target.value)}>
            <option value="">选择片段…</option>
            {doc.clips.map((c) => (
              <option key={c.id} value={c.id}>
                {clipName(c.id)}
                {lockedOf(c.id) ? ' 🔒' : ''}
              </option>
            ))}
          </select>
        </label>
        <label>
          淡入侧（后段，0→1）
          <select value={secondId} onChange={(e) => setSecondId(e.target.value)}>
            <option value="">选择片段…</option>
            {doc.clips.map((c) => (
              <option key={c.id} value={c.id}>
                {clipName(c.id)}
                {lockedOf(c.id) ? ' 🔒' : ''}
              </option>
            ))}
          </select>
        </label>
        <label>
          曲线
          <select value={curve} onChange={(e) => setCurve(e.target.value as 'linear' | 'equalPower')}>
            <option value="equalPower">{CURVE_LABEL.equalPower}</option>
            <option value="linear">{CURVE_LABEL.linear}</option>
          </select>
        </label>
        <label>
          淡化窗（秒）
          <input type="number" step={0.01} min={MIN_FADE_SAMPLES / SAMPLE_RATE} value={windowSeconds} onChange={(e) => setWindowSeconds(e.target.value)} />
        </label>
        <p className="hint">
          {firstId && secondId
            ? overlap > 0
              ? `当前有效重叠 ${overlap} 样本（${formatSeconds(overlap)}），窗长不得超过它。`
              : '两个片段没有有效重叠，请先在时间线上拖出重叠。'
            : '选择两个片段后显示有效重叠。'}
        </p>
        <button onClick={onCreate}>创建交叉淡化</button>
      </div>
    </section>
  );
}
