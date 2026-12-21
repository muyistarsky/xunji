import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ElectronState, RecentRepo, RepoPick, RgraphBridge } from '../../electron/types.js';

interface LauncherProps {
  bridge: RgraphBridge;
  state: ElectronState;
}

interface BranchSel {
  base: string;
  changed: string;
}

function splitGlobs(text: string): string[] {
  return text
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 从 "base...changed" / "base..changed" 解析出两个分支（兼容旧版最近记录的 main...HEAD）。 */
function parseRange(range: string): BranchSel | null {
  const m = /^(.+?)(\.\.\.|\.\.)(.+)$/.exec(range.trim());
  if (!m) return null;
  const base = m[1].trim();
  const changed = m[3].trim();
  return base && changed ? { base, changed } : null;
}

/** 检查仓库信息后决定下拉框选中值：优先用 preferred（若在当前分支列表内），否则用推荐默认值。 */
function resolveBranches(res: RepoPick, preferred: BranchSel | null): BranchSel {
  const fallback: BranchSel = { base: res.defaultBase, changed: res.defaultChanged };
  if (!preferred) return fallback;
  const names = new Set(res.branches.map((b) => b.name));
  let { base, changed } = preferred;
  if (base === 'HEAD' && !names.has('HEAD')) base = res.defaultBase;
  if (changed === 'HEAD' && !names.has('HEAD')) changed = res.defaultChanged;
  if (base && changed && base !== changed && names.has(base) && names.has(changed)) return { base, changed };
  return fallback;
}

function fmtRecent(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diff = Date.now() - d.getTime();
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

function errText(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  return String(e);
}

export function Launcher({ bridge, state }: LauncherProps) {
  const initialSel: BranchSel | null =
    state.base && state.changed ? { base: state.base, changed: state.changed } : parseRange(state.range ?? '');
  const [repoInput, setRepoInput] = useState(state.repo ?? '');
  const [baseBranch, setBaseBranch] = useState(initialSel?.base ?? '');
  const [changedBranch, setChangedBranch] = useState(initialSel?.changed ?? '');
  const [configPath, setConfigPath] = useState('');
  const [exUp, setExUp] = useState('');
  const [exCh, setExCh] = useState('');
  const [info, setInfo] = useState<RepoPick | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const repoInputRef = useRef<HTMLInputElement | null>(null);
  const inspectSeq = useRef(0);

  const busy = starting || state.status === 'analyzing';
  const progress = state.progress;
  const shownError = localError ?? (state.status === 'error' ? state.error : null);

  const runInspect = useCallback(
    (repo: string, preferred: BranchSel | null): void => {
      const v = repo.trim();
      const seq = ++inspectSeq.current;
      if (!v) {
        setInfo(null);
        setInspecting(false);
        return;
      }
      setInspecting(true);
      bridge
        .inspectRepo(v)
        .then((res) => {
          if (seq !== inspectSeq.current) return;
          setInfo(res);
          if (!res.error) {
            const sel = resolveBranches(res, preferred);
            setBaseBranch(sel.base);
            setChangedBranch(sel.changed);
          }
        })
        .catch(() => {
          if (seq === inspectSeq.current) setInfo(null);
        })
        .finally(() => {
          if (seq === inspectSeq.current) setInspecting(false);
        });
    },
    [bridge],
  );

  useEffect(() => {
    if (state.repo) runInspect(state.repo, initialSel);
    // 仅在首次挂载时用最近一次仓库与分支选择初始化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickRepo = useCallback(async (): Promise<void> => {
    if (busy) return;
    setLocalError(null);
    try {
      const res = await bridge.pickRepo();
      if (!res) return;
      setInfo(res);
      setRepoInput(res.path);
      if (!res.error) {
        const sel = resolveBranches(res, null);
        setBaseBranch(sel.base);
        setChangedBranch(sel.changed);
      }
    } catch (e) {
      setLocalError(errText(e));
    }
  }, [bridge, busy]);

  const fillRecent = useCallback(
    (r: RecentRepo): void => {
      if (busy) return;
      setLocalError(null);
      setRepoInput(r.path);
      runInspect(r.path, parseRange(r.range));
    },
    [busy, runInspect],
  );

  const swapBranches = useCallback((): void => {
    if (busy) return;
    setLocalError(null);
    setBaseBranch(changedBranch);
    setChangedBranch(baseBranch);
  }, [baseBranch, busy, changedBranch]);

  const start = useCallback(async (): Promise<void> => {
    if (busy) return;
    const repo = repoInput.trim();
    const base = baseBranch.trim();
    const changed = changedBranch.trim();
    if (!repo) {
      setLocalError('请选择或填写 Git 仓库路径');
      repoInputRef.current?.focus();
      return;
    }
    if (info?.error) {
      setLocalError(info.error);
      return;
    }
    if (!base || !changed) {
      setLocalError('请选择 base 与 changed 分支后再比较');
      return;
    }
    if (base === changed) {
      setLocalError('base 与 changed 不能是同一个分支');
      return;
    }
    setLocalError(null);
    setStarting(true);
    try {
      const res = await bridge.analyze({
        repo,
        base,
        changed,
        configPath: configPath.trim(),
        excludeUpstreamGlobs: splitGlobs(exUp),
        excludeChangedGlobs: splitGlobs(exCh),
      });
      if (!res.ok && !res.cancelled) setLocalError(res.error ?? '分析失败');
    } catch (e) {
      setLocalError(errText(e));
    } finally {
      setStarting(false);
    }
  }, [bridge, busy, baseBranch, changedBranch, configPath, exCh, exUp, info, repoInput]);

  const cancel = useCallback((): void => {
    void bridge.cancel();
  }, [bridge]);

  const repoMeta = useMemo(() => {
    if (!info || info.error) return null;
    return (
      <div className="launch-repo-meta" data-launch="repo-meta">
        <span className="lrm-name">{info.name}</span>
        {info.branch && (
          <>
            <span className="lrm-sep">·</span>
            <span>
              当前分支 <code>{info.branch}</code>
            </span>
          </>
        )}
        <span className="lrm-sep">·</span>
        <span className={info.hasConfig ? 'lrm-ok' : ''} title={info.configPath}>
          {info.hasConfig ? '已保存项目配置（软件目录），将按项目配置分析' : '尚无项目配置（Java 默认排除 **/test/**）'}
        </span>
      </div>
    );
  }, [info]);

  const groups = useMemo(() => {
    const list = info && !info.error ? info.branches : [];
    return {
      local: list.filter((b) => b.kind === 'local'),
      head: list.filter((b) => b.kind === 'head'),
      remote: list.filter((b) => b.kind === 'remote'),
    };
  }, [info]);

  const hasBranches = groups.local.length + groups.head.length + groups.remote.length > 0;
  const branchDisabled = busy || !hasBranches;
  const sameBranch = !!baseBranch && baseBranch === changedBranch;
  const compareRange = baseBranch && changedBranch && !sameBranch ? `${baseBranch}...${changedBranch}` : '';
  const canStart = !busy && repoInput.trim().length > 0 && !!baseBranch && !!changedBranch && !sameBranch;

  const renderOptions = () => (
    <>
      <option value="">{hasBranches ? '请选择分支…' : '请先选择仓库'}</option>
      {groups.local.length > 0 && (
        <optgroup label="本地分支">
          {groups.local.map((b) => (
            <option key={b.name} value={b.name}>
              {b.name}
              {b.current ? '（当前）' : ''}
            </option>
          ))}
        </optgroup>
      )}
      {groups.head.length > 0 && (
        <optgroup label="当前提交">
          {groups.head.map((b) => (
            <option key={b.name} value={b.name}>
              {b.name}（当前提交 · 游离）
            </option>
          ))}
        </optgroup>
      )}
      {groups.remote.length > 0 && (
        <optgroup label="远程分支">
          {groups.remote.map((b) => (
            <option key={b.name} value={b.name}>
              {b.name}
            </option>
          ))}
        </optgroup>
      )}
    </>
  );

  return (
    <div className="launch-root" data-launch-root>
      <div className="launch-wrap">
        <header className="launch-head">
          <div className="brand launch-brand" aria-label="循迹 Callgraph Review">
            <span className="brand-mark launch-mark" aria-hidden="true">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
                <path d="M5 17.5 L10.2 7.2 L19 15.2" stroke="#FBF8F1" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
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
          <h1>选择仓库，开始审查</h1>
          <p className="launch-sub">
            循迹读取两个分支之间的变更，解析 Java 调用图，把 diff 放回调用链里逐层查看。分析完全在本机完成，不联网、不调用 LLM。
          </p>
        </header>

        <form
          className="launch-card"
          aria-label="选择仓库并分析"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) void start();
          }}
        >
          <div className="launch-field">
            <label htmlFor="launch-repo">Git 仓库路径</label>
            <div className="launch-path-row">
              <input
                id="launch-repo"
                ref={repoInputRef}
                className="launch-input mono"
                data-launch="repo"
                type="text"
                value={repoInput}
                disabled={busy}
                spellCheck={false}
                autoComplete="off"
                placeholder="选择本地仓库，或粘贴仓库的绝对路径"
                onChange={(e) => {
                  setRepoInput(e.target.value);
                  setLocalError(null);
                  if (info) setInfo(null);
                }}
                onBlur={() => {
                  const v = repoInput.trim();
                  if (!v) {
                    setInfo(null);
                    return;
                  }
                  if (info && info.path === v) return;
                  if (!info) runInspect(v, null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    const v = repoInput.trim();
                    if (v) runInspect(v, null);
                  }
                }}
              />
              <button
                type="button"
                className="btn launch-browse"
                data-action="pick-repo"
                disabled={busy}
                onClick={() => void pickRepo()}
              >
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M1.8 4.2c0-.7.5-1.2 1.2-1.2h3l1.4 1.6h5.6c.7 0 1.2.5 1.2 1.2v5.8c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2V4.2z" />
                </svg>
                选择文件夹…
              </button>
            </div>
            {repoMeta}
            {inspecting && <div className="launch-hint">正在检查仓库…</div>}
            {info?.error && (
              <div className="launch-field-err" role="alert" data-launch="repo-error">
                {info.error}
              </div>
            )}
          </div>

          <div className="launch-branch-row">
            <div className="launch-field">
              <label htmlFor="launch-base">
                基准分支 <span className="lf-tag">base</span>
              </label>
              <div className="launch-select-wrap">
                <select
                  id="launch-base"
                  className={`launch-input launch-select mono${sameBranch ? ' is-invalid' : ''}`}
                  data-launch="base"
                  value={baseBranch}
                  disabled={branchDisabled}
                  aria-invalid={sameBranch}
                  onChange={(e) => {
                    setBaseBranch(e.target.value);
                    setLocalError(null);
                  }}
                >
                  {renderOptions()}
                </select>
              </div>
            </div>
            <button
              type="button"
              className="launch-swap"
              data-action="swap-branches"
              title="交换 base 与 changed"
              aria-label="交换 base 与 changed"
              disabled={busy || !baseBranch || !changedBranch}
              onClick={swapBranches}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.6 5.5h10M10.2 2.8l2.7 2.7-2.7 2.7" />
                <path d="M13.4 10.5h-10M5.8 7.8L3.1 10.5l2.7 2.7" />
              </svg>
            </button>
            <div className="launch-field">
              <label htmlFor="launch-changed">
                变更分支 <span className="lf-tag">changed</span>
              </label>
              <div className="launch-select-wrap">
                <select
                  id="launch-changed"
                  className={`launch-input launch-select mono${sameBranch ? ' is-invalid' : ''}`}
                  data-launch="changed"
                  value={changedBranch}
                  disabled={branchDisabled}
                  aria-invalid={sameBranch}
                  onChange={(e) => {
                    setChangedBranch(e.target.value);
                    setLocalError(null);
                  }}
                >
                  {renderOptions()}
                </select>
              </div>
            </div>
          </div>

          <div className={`launch-range-note${sameBranch ? ' is-warn' : ''}`} data-launch="range-note">
            {sameBranch ? (
              'base 与 changed 不能是同一个分支，请重新选择。'
            ) : compareRange ? (
              <>
                比较 <code>{compareRange}</code>：以两者 merge-base 为基准，查看 changed 分支相对 base 分支的变更。
              </>
            ) : (
              '选择 base 与 changed 分支后开始比较。'
            )}
          </div>

          <details className="launch-advanced">
            <summary>高级选项：配置文件路径与额外排除规则</summary>
            <div className="launch-grid">
              <div className="launch-field">
                <label htmlFor="launch-config">配置文件覆盖路径（可选）</label>
                <input
                  id="launch-config"
                  className="launch-input mono"
                  data-launch="config"
                  type="text"
                  value={configPath}
                  disabled={busy}
                  spellCheck={false}
                  placeholder="留空：使用软件目录下的项目配置"
                  onChange={(e) => setConfigPath(e.target.value)}
                />
                <div className="launch-hint">
                  默认读写软件数据目录下的项目配置（不放在仓库里）；仅需临时指定其它 YAML 时填写（绝对路径或相对仓库根）。
                </div>
              </div>
              <div className="launch-field">
                <label htmlFor="launch-ex-up">额外排除上游调用方</label>
                <textarea
                  id="launch-ex-up"
                  className="launch-input mono launch-ta"
                  data-launch="exclude-upstream"
                  rows={2}
                  value={exUp}
                  disabled={busy}
                  spellCheck={false}
                  placeholder={'每行一个 glob，例如：\nsrc/test/**'}
                  onChange={(e) => setExUp(e.target.value)}
                />
              </div>
              <div className="launch-field">
                <label htmlFor="launch-ex-ch">额外排除变更对象</label>
                <textarea
                  id="launch-ex-ch"
                  className="launch-input mono launch-ta"
                  data-launch="exclude-changed"
                  rows={2}
                  value={exCh}
                  disabled={busy}
                  spellCheck={false}
                  placeholder={'每行一个 glob，例如：\n**/generated/**'}
                  onChange={(e) => setExCh(e.target.value)}
                />
              </div>
            </div>
          </details>

          {shownError && (
            <div className="launch-error" role="alert" data-launch="error">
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
            <div className="launch-progress" data-launch="progress" role="status" aria-live="polite">
              <div className="lp-head">
                <span className="lp-spin" aria-hidden="true" />
                <span>
                  正在分析 {state.repoName ?? '仓库'}
                  {state.range ? <code className="lp-range">{state.range}</code> : null}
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
                <span className="lp-tip">首次分析大仓库可能需要数秒到数十秒；期间可继续使用其他窗口。</span>
                <button type="button" className="ghost-btn" data-action="cancel-analysis" onClick={cancel}>
                  取消分析
                </button>
              </div>
            </div>
          )}

          <div className="launch-actions">
            <button type="submit" className="primary-launch-btn" data-action="start-analysis" disabled={!canStart}>
              {busy ? '正在分析…' : '开始分析'}
              <span className="lp-arrow" aria-hidden="true">
                →
              </span>
            </button>
            <span className="launch-actions-note">
              结果写入 <code>&lt;仓库&gt;/.review-graph/bundle.json</code>（临时分析产物），项目配置保存在软件数据目录
            </span>
          </div>
        </form>

        {state.recent.length > 0 && (
          <section className="launch-recent" aria-label="最近分析">
            <h2>最近分析</h2>
            <ul>
              {state.recent.map((r) => (
                <li key={r.path}>
                  <button type="button" className="recent-row" data-recent={r.path} disabled={busy} onClick={() => fillRecent(r)} title="填入表单，随后点击「开始分析」">
                    <span className="recent-name">{r.name}</span>
                    <span className="recent-path mono">{r.path}</span>
                    <span className="recent-range mono">{r.range}</span>
                    <span className="recent-time">{fmtRecent(r.lastAnalyzedAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <footer className="launch-foot">
          分析只读取 Git 对象与源码，写入仓库下的 <code>.review-graph/bundle.json</code> 与 <code>.git/rgraph-cache</code> 快照缓存，不修改工作区文件；
          排除规则等项目配置保存在软件数据目录（%APPDATA%/xuji-review），不会写入被分析的仓库。
        </footer>
      </div>
    </div>
  );
}
