import { useEffect, useRef, useState } from 'react';
import type { BundleResponse, Diagnostic, ViewModel } from '../../core/types.js';
import { shortSha } from '../format.js';

interface TopBarProps {
  bundle: BundleResponse;
  vm: ViewModel;
  configActive: boolean;
  onReset: () => void;
  onToggleConfig: () => void;
  /** 桌面版：在画布内切换分支并重新分析当前仓库 */
  onReanalyze?: () => void;
  /** 桌面版：关闭当前仓库并回到选择仓库页 */
  onSwitchRepo?: () => void;
}

const SEV_LABEL: Record<Diagnostic['severity'], string> = {
  error: '错误',
  warning: '警告',
  info: '提示',
};

export function TopBar({ bundle, vm, configActive, onReset, onToggleConfig, onReanalyze, onSwitchRepo }: TopBarProps) {
  const { meta } = bundle;
  const [diagOpen, setDiagOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!diagOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) setDiagOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [diagOpen]);

  const stats = vm.stats;
  const hiddenChanged = vm.changeLists.excluded.length;
  const hiddenCallers = stats.excludedCallers;
  const excludedPatterns = vm.excluded.patterns.length ? vm.excluded.patterns.join('、') : '当前规则';
  const summaryTitle = `${hiddenChanged} 个变更对象因 asChanged 被排除（${excludedPatterns}）；${hiddenCallers} 个上游调用方因 asUpstream 被隐藏。点击「排除规则」调整。`;
  const diagTotal = bundle.diagnostics.length;
  const diagTitle = `确定性分析诊断：${vm.diagnostics.errors} error / ${vm.diagnostics.warnings} warning / ${vm.diagnostics.infos} info`;

  return (
    <header className="topbar">
      <div className="brand" aria-label="循迹 Callgraph Review">
        <span className="brand-mark" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
            <path
              d="M5 17.5 L10.2 7.2 L19 15.2"
              stroke="#FBF8F1"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <circle cx="5" cy="17.5" r="2.2" fill="#FBF8F1" />
            <circle cx="10.2" cy="7.2" r="2.2" fill="#FFC46B" />
            <circle cx="19" cy="15.2" r="2.2" fill="#FBF8F1" />
          </svg>
        </span>
        <span className="brand-text">
          <strong>循迹</strong>
          <em>callgraph review</em>
        </span>
      </div>

      <div className="repo-context" aria-label="审查范围">
        <span className="repo-name">{meta.repo || '本地仓库'}</span>
        <span className="repo-range" title={`${meta.baseLabel} ← ${meta.headLabel}`}>
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="4" cy="3.5" r="1.7" stroke="currentColor" strokeWidth="1.2" />
            <circle cx="4" cy="12.5" r="1.7" stroke="currentColor" strokeWidth="1.2" />
            <circle cx="12" cy="5.5" r="1.7" stroke="currentColor" strokeWidth="1.2" />
            <path
              d="M4 5.2v5.6M4 9.2c0-1.8 1.8-2.2 3.5-2.2H8c1.5 0 2.3-.5 2.3-1.2"
              stroke="currentColor"
              strokeWidth="1.2"
              strokeLinecap="round"
            />
          </svg>
          <span className="rr-branch rr-base">{meta.baseLabel}</span>
          <span className="arrow">←</span>
          <span className="rr-branch rr-head">{meta.headLabel}</span>
        </span>
        <span className="repo-commits" title={`merge-base ${shortSha(meta.mergeBase)} · range ${meta.range}`}>
          {shortSha(meta.base)}..{shortSha(meta.head)}
        </span>
      </div>

      <div className="top-spacer" />

      <div className="summary" id="top-summary" title={summaryTitle}>
        <span className="sum-add plus">+{stats.add}</span>
        <span className="sum-del minus">−{stats.del}</span>
        <span className="sum-sep" />
        <span className="sum-seed">{stats.methodsInGraph} 图内方法</span>
        <span className="sum-dot sum-seed">·</span>
        <span>{stats.isolatedCount} 孤立</span>
        {hiddenChanged > 0 && (
          <>
            <span className="sum-sep" />
            <span className="sum-warn">{hiddenChanged} 排除</span>
          </>
        )}
      </div>

      {diagTotal > 0 && (
        <div className="diag-wrap" ref={wrapRef}>
          <button
            type="button"
            className="diag-badge"
            data-action="toggle-diagnostics"
            aria-expanded={diagOpen}
            title={diagTitle}
            onClick={() => setDiagOpen((v) => !v)}
          >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
              <path d="M8 2.2l5.6 9.6H2.4L8 2.2z" strokeLinejoin="round" />
              <path d="M8 6v2.6M8 10.6v.3" />
            </svg>
            {vm.diagnostics.errors > 0
              ? `${vm.diagnostics.errors} 错误 · ${vm.diagnostics.warnings} 警告`
              : `${vm.diagnostics.warnings} 警告`}
          </button>
          {diagOpen && (
            <div className="diag-pop" role="dialog" aria-label="分析诊断">
              <h4>
                <span>分析诊断 · 共 {diagTotal} 条（{diagTitle}）</span>
                <button type="button" className="icon-btn-plain" aria-label="关闭诊断" onClick={() => setDiagOpen(false)}>
                  ×
                </button>
              </h4>
              {bundle.diagnostics.map((d) => (
                <div key={d.id} className={`diag-item ${d.severity}`}>
                  <div className="d-head">
                    <code>{d.code}</code>
                    <span>{SEV_LABEL[d.severity]}</span>
                    {d.path ? (
                      <span>
                        {d.path}
                        {d.line ? `:${d.line}` : ''}
                      </span>
                    ) : null}
                    {d.count && d.count > 1 ? <span>× {d.count}</span> : null}
                  </div>
                  <div className="d-msg">{d.message}</div>
                  {d.sites && d.sites.length > 0 && (
                    <ul className="d-sites">
                      {d.sites.map((s, i) => (
                        <li key={i} title={s.detail || s.symbol || undefined}>
                          {s.path}:{s.line}
                          {s.symbol ? ` · ${s.symbol}` : ''}
                          {s.detail ? ` — ${s.detail}` : ''}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="top-actions">
        {onReanalyze && (
          <button
            type="button"
            className="btn btn-accent"
            data-action="reanalyze"
            title="在画布内切换 base / changed 分支并重新分析当前仓库"
            onClick={onReanalyze}
          >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="4" cy="3.5" r="1.6" />
              <circle cx="4" cy="12.5" r="1.6" />
              <circle cx="12" cy="5.5" r="1.6" />
              <path d="M4 5.1v5.8M4 9.2c0-1.8 1.8-2.2 3.5-2.2H8c1.5 0 2.3-.5 2.3-1.2" />
            </svg>
            切换分支 / 重新分析
          </button>
        )}
        {onSwitchRepo && (
          <button
            type="button"
            className="btn"
            data-action="switch-repo"
            title="关闭当前仓库，重新选择仓库进行分析"
            onClick={onSwitchRepo}
          >
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M1.8 4.2c0-.7.5-1.2 1.2-1.2h3l1.4 1.6h5.6c.7 0 1.2.5 1.2 1.2v5.8c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2V4.2z" />
              <path d="M6.2 8.2h3.6M8.4 6.6l1.6 1.6-1.6 1.6" />
            </svg>
            切换仓库
          </button>
        )}
        <button type="button" className="btn" data-action="reset" title="恢复默认视图与配置" onClick={onReset}>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M13.2 6.2A5.5 5.5 0 1 0 13.5 9" />
            <path d="M13.4 2.8v3.6H9.8" />
          </svg>
          重置
        </button>
        <button
          type="button"
          className={`btn${configActive ? ' is-active' : ''}`}
          id="config-btn"
          data-action="open-config"
          title="配置上游与变更对象的排除规则"
          onClick={onToggleConfig}
        >
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
            <path d="M2.2 4.5h6.4M11.8 4.5h2M2.2 11.5h2M7.8 11.5h6" />
            <circle cx="10.3" cy="4.5" r="1.6" />
            <circle cx="5.8" cy="11.5" r="1.6" />
          </svg>
          排除规则
        </button>
      </div>
    </header>
  );
}
