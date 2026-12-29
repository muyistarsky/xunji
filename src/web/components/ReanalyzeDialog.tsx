import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ElectronState, RepoPick, RgraphBridge } from '../../electron/types.js';
import { BranchPicker } from './BranchPicker.js';

interface ReanalyzeDialogProps {
  bridge: RgraphBridge;
  state: ElectronState;
  onClose: () => void;
  onDone: () => Promise<void> | void;
}

function errText(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  return String(e);
}

/** 画布内「切换分支 / 重新分析」弹窗：复用桌面桥重新分析当前仓库并热更新审查视图。 */
export function ReanalyzeDialog({ bridge, state, onClose, onDone }: ReanalyzeDialogProps) {
  const repo = state.repo ?? '';
  const [info, setInfo] = useState<RepoPick | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [base, setBase] = useState(state.base ?? '');
  const [changed, setChanged] = useState(state.changed ?? '');
  const [localError, setLocalError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const aliveRef = useRef(true);
  const seqRef = useRef(0);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const inspect = useCallback(
    (preferredBase: string, preferredChanged: string): void => {
      if (!repo) return;
      const seq = ++seqRef.current;
      setInspecting(true);
      bridge
        .inspectRepo(repo)
        .then((res) => {
          if (!aliveRef.current || seq !== seqRef.current) return;
          setInfo(res);
          if (!res.error) {
            const names = new Set(res.branches.map((b) => b.name));
            const nextBase = names.has(preferredBase) && preferredBase ? preferredBase : res.defaultBase;
            const nextChanged = names.has(preferredChanged) && preferredChanged ? preferredChanged : res.defaultChanged;
            setBase(nextBase);
            setChanged(nextChanged);
          }
        })
        .catch((e) => {
          if (aliveRef.current && seq === seqRef.current) setLocalError(errText(e));
        })
        .finally(() => {
          if (aliveRef.current && seq === seqRef.current) setInspecting(false);
        });
    },
    [bridge, repo],
  );

  useEffect(() => {
    inspect(state.base ?? '', state.changed ?? '');
    // 仅在打开弹窗时检查一次仓库分支列表
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const busy = starting || state.status === 'analyzing';
  const branches = useMemo(() => (info && !info.error ? info.branches : []), [info]);
  const sameBranch = !!base && base === changed;
  const currentBranch = info && !info.error && info.branch && info.branch !== '游离 HEAD' ? info.branch : null;
  const changedIsCurrent = !!changed && changed === currentBranch;
  const repoReady = !!info && !info.error;
  const canStart = !busy && repoReady && !!base && !!changed && !sameBranch;

  const close = useCallback((): void => {
    if (busy) return;
    onClose();
  }, [busy, onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || busy) return;
      const t = e.target as Element | null;
      // 分支下拉菜单打开时，Esc 只关闭菜单，不关闭整个弹窗
      if (t && typeof t.closest === 'function' && t.closest('.branch-picker')) return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onClose]);

  const start = useCallback(async (): Promise<void> => {
    if (!canStart) return;
    setLocalError(null);
    setStarting(true);
    try {
      const res = await bridge.analyze({ repo, base, changed });
      if (!aliveRef.current) return;
      if (res.ok) {
        await onDone();
      } else if (!res.cancelled) {
        setLocalError(res.error ?? '分析失败');
      }
    } catch (e) {
      if (aliveRef.current) setLocalError(errText(e));
    } finally {
      if (aliveRef.current) setStarting(false);
    }
  }, [base, bridge, canStart, changed, onDone, repo]);

  const swap = useCallback((): void => {
    if (busy) return;
    setBase(changed);
    setChanged(base);
  }, [base, busy, changed]);

  const shownError = localError ?? (state.status === 'error' ? state.error : null);
  const progress = state.progress ?? [];

  return (
    <div
      className="reanalyze-backdrop"
      data-reanalyze-root
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <form
        className="reanalyze-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="切换分支并重新分析"
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        <div className="ra-head">
          <div>
            <div className="ra-kicker">当前仓库 · {repo}</div>
            <h3>切换分支 / 重新分析</h3>
          </div>
          <button type="button" className="icon-close" data-action="close-reanalyze" aria-label="关闭" disabled={busy} onClick={close}>
            ×
          </button>
        </div>

        {info?.error ? (
          <div className="launch-field-err" role="alert" data-reanalyze="repo-error">
            {info.error}
          </div>
        ) : (
          <>
            <div className="ra-meta">
              {inspecting
                ? '正在检查仓库分支…'
                : info
                  ? `当前分支 ${info.branch}${info.dirty ? ' · 工作区有未提交变更' : ''}`
                  : '尚未读取仓库信息'}
            </div>
            <div className="launch-branch-row ra-branch-row">
              <div className="launch-field">
                <label htmlFor="ra-base">
                  基准分支 <span className="lf-tag">base</span>
                </label>
                <BranchPicker
                  id="ra-base"
                  pickerKey="base"
                  value={base}
                  options={branches}
                  disabled={busy || !repoReady}
                  invalid={sameBranch}
                  placeholder="请选择分支…"
                  onChange={(v) => {
                    setBase(v);
                    setLocalError(null);
                  }}
                />
              </div>
              <button
                type="button"
                className="launch-swap"
                data-action="reanalyze-swap"
                title="交换 base 与 changed"
                aria-label="交换 base 与 changed"
                disabled={busy || !base || !changed}
                onClick={swap}
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2.6 5.5h10M10.2 2.8l2.7 2.7-2.7 2.7" />
                  <path d="M13.4 10.5h-10M5.8 7.8L3.1 10.5l2.7 2.7" />
                </svg>
              </button>
              <div className="launch-field">
                <label htmlFor="ra-changed">
                  变更分支 <span className="lf-tag">changed</span>
                </label>
                <BranchPicker
                  id="ra-changed"
                  pickerKey="changed"
                  value={changed}
                  options={branches}
                  disabled={busy || !repoReady}
                  invalid={sameBranch}
                  placeholder="请选择分支…"
                  onChange={(v) => {
                    setChanged(v);
                    setLocalError(null);
                  }}
                />
              </div>
            </div>
            <div className={`launch-range-note ra-note${sameBranch ? ' is-warn' : ''}`} data-reanalyze="note">
              {sameBranch ? (
                'base 与 changed 不能是同一个分支，请重新选择。'
              ) : base && changed ? (
                <>
                  比较 <code>{base}...{changed}</code>
                  {changedIsCurrent ? '；当前分支工作区的未提交变更也会纳入分析' : '；非当前本地分支优先使用远程跟踪分支（如 origin/分支名）比较'}。
                </>
              ) : (
                '选择 base 与 changed 分支后重新分析。'
              )}
            </div>
          </>
        )}

        {shownError && (
          <div className="launch-error" role="alert" data-reanalyze="error">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
              <circle cx="8" cy="8" r="6.2" />
              <path d="M8 4.6v4M8 11.1v.3" />
            </svg>
            <div>
              <b>分析失败</b>
              <span>{shownError}</span>
            </div>
          </div>
        )}

        {busy && (
          <div className="ra-progress" data-reanalyze="progress" role="status" aria-live="polite">
            <div className="lp-head">
              <span className="lp-spin" aria-hidden="true" />
              <span>
                正在重新分析 {state.repoName ?? ''} {state.range ? <code className="lp-range">{state.range}</code> : null}
              </span>
            </div>
            <ol className="lp-steps">
              {progress.map((stage, i) => (
                <li key={`${i}-${stage}`} className={i === progress.length - 1 ? 'active' : 'done'}>
                  {stage}
                </li>
              ))}
              {progress.length === 0 && <li className="active">准备分析…</li>}
            </ol>
            <div className="lp-foot">
              <span className="lp-tip">分析期间当前视图保持可用，完成后自动刷新。</span>
              <button type="button" className="ghost-btn" data-action="reanalyze-cancel" onClick={() => void bridge.cancel()}>
                取消分析
              </button>
            </div>
          </div>
        )}

        <div className="ra-actions">
          <button type="button" className="ghost-btn" data-action="reanalyze-close" disabled={busy} onClick={close}>
            取消
          </button>
          <button type="submit" className="primary-launch-btn ra-submit" data-action="reanalyze-start" disabled={!canStart}>
            {busy ? '正在分析…' : '重新分析'}
            <span className="lp-arrow" aria-hidden="true">
              →
            </span>
          </button>
        </div>
      </form>
    </div>
  );
}
