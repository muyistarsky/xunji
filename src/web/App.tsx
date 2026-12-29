import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BundleResponse,
  EffectiveConfig,
  EntryGroup,
  PreviewResult,
  ViewModel,
  ViewModelNode,
  ViewRelation,
  ViewSession,
} from '../core/types.js';
import { getBundle, postConfig, postPreview, postView } from './api.js';
import { cloneConfig, errText, uniq } from './format.js';
import { computeLayout } from './layout.js';
import { TopBar } from './components/TopBar.js';
import { Sidebar, type SidebarTab } from './components/Sidebar.js';
import { GraphCanvas } from './components/GraphCanvas.js';
import { ChangeDrawer, type DiffTab } from './components/ChangeDrawer.js';
import { ContextDrawer } from './components/ContextDrawer.js';
import { ConfigDrawer, type CfgEdit } from './components/ConfigDrawer.js';
import { Launcher } from './components/Launcher.js';
import { ReanalyzeDialog } from './components/ReanalyzeDialog.js';
import type { ElectronState, RgraphBridge } from '../electron/types.js';
import { yamlFromConfig } from './yaml.js';

type DrawerState =
  | { type: 'change'; changeId: string }
  | { type: 'context'; nodeId: string }
  | { type: 'config' }
  | null;

interface SessionState {
  expandedEntryIds: string[];
  revealedCallerIds: string[];
  revealedChangeIds: string[];
  excludedChangeIds: string[];
  expandAllEntries: boolean;
}

const EMPTY_SESSION: SessionState = {
  expandedEntryIds: [],
  revealedCallerIds: [],
  revealedChangeIds: [],
  excludedChangeIds: [],
  expandAllEntries: false,
};

function makeSession(cfg: EffectiveConfig, s: SessionState): ViewSession {
  return {
    exclude: { asUpstream: cfg.exclude.asUpstream, asChanged: cfg.exclude.asChanged },
    upstreamDepth: cfg.view.upstreamDepth,
    expandedEntryIds: s.expandedEntryIds,
    revealedCallerIds: s.revealedCallerIds,
    revealedChangeIds: s.revealedChangeIds,
    excludedChangeIds: s.excludedChangeIds,
    expandAllEntries: s.expandAllEntries,
  };
}

function mapConfig(cfg: EffectiveConfig): EffectiveConfig {
  return {
    version: 1,
    exclude: {
      asUpstream: { enabled: !!cfg.exclude.asUpstream.enabled, patterns: [...cfg.exclude.asUpstream.patterns] },
      asChanged: { enabled: !!cfg.exclude.asChanged.enabled, patterns: [...cfg.exclude.asChanged.patterns] },
    },
    view: { upstreamDepth: cfg.view.upstreamDepth },
  };
}

export default function App() {
  const bridge: RgraphBridge | null =
    typeof window !== 'undefined' && window.rgraph && window.rgraph.isElectron ? window.rgraph : null;
  const [bundle, setBundle] = useState<BundleResponse | null>(null);
  const [config, setConfig] = useState<EffectiveConfig | null>(null);
  const [vm, setVm] = useState<ViewModel | null>(null);
  const [loading, setLoading] = useState(true);
  const [fatal, setFatal] = useState<string | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);
  const [viewBusy, setViewBusy] = useState(false);

  const [tab, setTab] = useState<SidebarTab>('changes');
  const [drawer, setDrawer] = useState<DrawerState>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [highlightRoot, setHighlightRoot] = useState<string | null>(null);
  const [diffTab, setDiffTab] = useState<DiffTab>('unified');
  const [cfgDraft, setCfgDraft] = useState<EffectiveConfig | null>(null);
  const [cfgEdit, setCfgEdit] = useState<CfgEdit | null>(null);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; nonce: number } | null>(null);
  const [fitNonce, setFitNonce] = useState(0);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [electronState, setElectronState] = useState<ElectronState | null>(null);
  const [inLauncher, setInLauncher] = useState(false);
  const [reanalyzeOpen, setReanalyzeOpen] = useState(false);

  const bundleRef = useRef<BundleResponse | null>(null);
  const configRef = useRef<EffectiveConfig | null>(null);
  const sessionRef = useRef<SessionState>(EMPTY_SESSION);
  const vmRef = useRef<ViewModel | null>(null);
  const drawerRef = useRef<DrawerState>(null);
  const highlightRef = useRef<string | null>(null);
  const reqSeq = useRef(0);
  const focusSeq = useRef(0);
  const toastTimer = useRef<number | undefined>(undefined);
  const enteringReview = useRef(false);

  bundleRef.current = bundle;
  configRef.current = config;
  vmRef.current = vm;
  drawerRef.current = drawer;
  highlightRef.current = highlightRoot;

  const showToast = useCallback((msg: string): void => {
    setToastMsg(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 2300);
  }, []);

  useEffect(() => {
    return () => window.clearTimeout(toastTimer.current);
  }, []);

  const applyView = useCallback(async (cfg: EffectiveConfig, sess: SessionState): Promise<void> => {
    const seq = ++reqSeq.current;
    setViewBusy(true);
    try {
      const v = await postView(makeSession(cfg, sess));
      if (seq !== reqSeq.current) return;
      setVm(v);
      setViewError(null);
    } catch (e) {
      if (seq !== reqSeq.current) return;
      setViewError(errText(e));
    } finally {
      if (seq === reqSeq.current) setViewBusy(false);
    }
  }, []);

  const commit = useCallback(
    (nextCfg: EffectiveConfig, nextSess: SessionState): void => {
      configRef.current = nextCfg;
      sessionRef.current = nextSess;
      setConfig(nextCfg);
      void applyView(nextCfg, nextSess);
    },
    [applyView],
  );

  /* 载入服务中的 bundle 并重置视图（浏览器模式首载 / 桌面版分析完成后调用） */
  const loadReview = useCallback(async (): Promise<void> => {
    if (enteringReview.current) return;
    enteringReview.current = true;
    setLoading(true);
    try {
      const b = await getBundle();
      const cfg = mapConfig(b.config);
      const v = await postView(makeSession(cfg, EMPTY_SESSION));
      bundleRef.current = b;
      configRef.current = cfg;
      sessionRef.current = EMPTY_SESSION;
      vmRef.current = v;
      drawerRef.current = null;
      highlightRef.current = null;
      reqSeq.current++;
      setBundle(b);
      setConfig(cfg);
      setVm(v);
      setTab('changes');
      setDrawer(null);
      setSelectedNodeId(null);
      setHighlightRoot(null);
      setDiffTab('unified');
      setCfgDraft(null);
      setCfgEdit(null);
      setPreview(null);
      setPreviewError(null);
      setViewError(null);
      setViewBusy(false);
      setFatal(null);
      setInLauncher(false);
      setReanalyzeOpen(false);
      setFitNonce((n) => n + 1);
      setLoading(false);
    } catch (e) {
      setFatal(errText(e));
      setLoading(false);
    } finally {
      enteringReview.current = false;
    }
  }, []);

  /* 首次加载：桌面版先看主进程状态（未分析 → 选择仓库页；已有结果 → 直接进入审查视图） */
  useEffect(() => {
    let cancelled = false;
    if (bridge) {
      const off = bridge.onState((st) => {
        if (!cancelled) setElectronState(st);
      });
      (async () => {
        try {
          const st = await bridge.getState();
          if (cancelled) return;
          setElectronState(st);
          if (st.status === 'ready') {
            await loadReview();
          } else {
            setInLauncher(true);
            setLoading(false);
          }
        } catch (e) {
          if (cancelled) return;
          setFatal(errText(e));
          setLoading(false);
        }
      })();
      return () => {
        cancelled = true;
        off();
      };
    }
    void loadReview();
    return () => {
      cancelled = true;
    };
  }, [bridge, loadReview]);

  /* 桌面版：分析完成后主进程推送 ready 状态 → 载入服务中的新 bundle */
  useEffect(() => {
    if (!bridge || !electronState) return;
    if (electronState.status === 'ready' && inLauncher) {
      void loadReview();
    }
  }, [bridge, electronState, inLauncher, loadReview]);

  /* 桌面版：回到选择仓库页（关闭当前 bundle） */
  const switchRepo = useCallback(async (): Promise<void> => {
    if (!bridge) return;
    try {
      await bridge.reset();
    } catch {
      /* ignore */
    }
    bundleRef.current = null;
    configRef.current = null;
    vmRef.current = null;
    sessionRef.current = EMPTY_SESSION;
    drawerRef.current = null;
    highlightRef.current = null;
    reqSeq.current++;
    setBundle(null);
    setConfig(null);
    setVm(null);
    setTab('changes');
    setDrawer(null);
    setSelectedNodeId(null);
    setHighlightRoot(null);
    setDiffTab('unified');
    setCfgDraft(null);
    setCfgEdit(null);
    setPreview(null);
    setPreviewError(null);
    setViewError(null);
    setViewBusy(false);
    setFatal(null);
    try {
      const st = await bridge.getState();
      setElectronState(st);
    } catch {
      /* ignore */
    }
    setInLauncher(true);
    setLoading(false);
  }, [bridge]);

  const closeDrawer = useCallback((): void => {
    setDrawer(null);
    setSelectedNodeId(null);
    setCfgDraft(null);
    setCfgEdit(null);
    setPreview(null);
    setPreviewError(null);
  }, []);

  const findChangeById = useCallback((id: string): import('../core/types.js').ChangeObject | null => {
    const b = bundleRef.current;
    const v = vmRef.current;
    return b?.changes.find((x) => x.id === id) ?? v?.isolated.find((x) => x.id === id) ?? null;
  }, []);

  const openChange = useCallback(
    (changeId: string, opts: { pan?: boolean; keepHighlight?: boolean } = {}): void => {
      const b = bundleRef.current;
      const v = vmRef.current;
      if (!b || !v) return;
      if (v.changeLists.excluded.includes(changeId)) return;
      if (v.changeLists.tempExcluded.includes(changeId)) return;
      const c = findChangeById(changeId);
      if (!c) return;
      const prev = drawerRef.current;
      const same = !!prev && prev.type === 'change' && prev.changeId === changeId;
      if (!opts.keepHighlight) setHighlightRoot(null);
      if (!same) setDiffTab('unified');
      setCfgDraft(null);
      setCfgEdit(null);
      setPreview(null);
      setPreviewError(null);
      setDrawer({ type: 'change', changeId });
      const nodeVisible = !!(c.nodeId && v.nodes.some((n) => n.id === c.nodeId));
      setSelectedNodeId(nodeVisible ? c.nodeId! : null);
      if (nodeVisible && opts.pan !== false) {
        setFocusRequest({ nodeId: c.nodeId!, nonce: ++focusSeq.current });
      }
    },
    [findChangeById],
  );

  const openContext = useCallback((nodeId: string, opts: { pan?: boolean; keepHighlight?: boolean } = {}): void => {
    const v = vmRef.current;
    if (!v || !v.nodes.some((n) => n.id === nodeId)) return;
    if (!opts.keepHighlight) setHighlightRoot(null);
    setDrawer({ type: 'context', nodeId });
    setSelectedNodeId(nodeId);
    setCfgDraft(null);
    setCfgEdit(null);
    setPreview(null);
    setPreviewError(null);
    if (opts.pan !== false) setFocusRequest({ nodeId, nonce: ++focusSeq.current });
  }, []);

  const openConfig = useCallback((): void => {
    const d = drawerRef.current;
    if (d && d.type === 'config') {
      closeDrawer();
      return;
    }
    const cfg = configRef.current;
    if (!cfg) return;
    setHighlightRoot(null);
    setSelectedNodeId(null);
    setCfgDraft(cloneConfig(cfg));
    setCfgEdit(null);
    setPreview(null);
    setPreviewError(null);
    setDrawer({ type: 'config' });
  }, [closeDrawer]);

  const toggleCaller = useCallback(
    (nodeId: string, reveal: boolean, highlight = false): void => {
      const s = sessionRef.current;
      const v = vmRef.current;
      const entry = v?.entries.find((e) => e.rootNodeId === nodeId);
      if (reveal) {
        if (s.revealedCallerIds.includes(nodeId)) {
          if (highlight) {
            closeDrawer();
            setHighlightRoot(nodeId);
          }
          return;
        }
        const next: SessionState = { ...s, revealedCallerIds: uniq([...s.revealedCallerIds, nodeId]) };
        if (highlight) {
          closeDrawer();
          setHighlightRoot(nodeId);
        }
        commit(configRef.current!, next);
        if (highlight) {
          showToast(`已临时展开并高亮 ${entry?.label ?? nodeId}`);
        } else {
          showToast('已临时展开 1 个被排除的上游调用方（仅本次会话）');
        }
      } else {
        if (!s.revealedCallerIds.includes(nodeId)) return;
        const next: SessionState = { ...s, revealedCallerIds: s.revealedCallerIds.filter((id) => id !== nodeId) };
        if (highlightRef.current === nodeId) setHighlightRoot(null);
        const d = drawerRef.current;
        if (d && d.type === 'context' && d.nodeId === nodeId) {
          setDrawer(null);
          setSelectedNodeId(null);
        }
        commit(configRef.current!, next);
        showToast('已收起临时展开的调用方');
      }
    },
    [closeDrawer, commit, showToast],
  );

  const handleChipAction = useCallback(
    (nodeId: string, kind: 'hidden' | 'revealed', hiddenCallerIds: string[], tempCallerIds: string[]): void => {
      void nodeId;
      const s = sessionRef.current;
      if (kind === 'hidden') {
        const ids = hiddenCallerIds.filter((id) => !s.revealedCallerIds.includes(id));
        if (!ids.length) return;
        const next: SessionState = { ...s, revealedCallerIds: uniq([...s.revealedCallerIds, ...ids]) };
        commit(configRef.current!, next);
        showToast(
          ids.length === 1
            ? '已临时展开 1 个被排除的上游调用方（仅本次会话）'
            : `已临时展开 ${ids.length} 个被排除的上游调用方（仅本次会话）`,
        );
      } else {
        const ids = tempCallerIds.filter((id) => s.revealedCallerIds.includes(id));
        if (!ids.length) return;
        const remove = new Set(ids);
        const next: SessionState = {
          ...s,
          revealedCallerIds: s.revealedCallerIds.filter((id) => !remove.has(id)),
        };
        if (highlightRef.current && remove.has(highlightRef.current)) setHighlightRoot(null);
        const d = drawerRef.current;
        if (d && d.type === 'context' && remove.has(d.nodeId)) {
          setDrawer(null);
          setSelectedNodeId(null);
        }
        commit(configRef.current!, next);
        showToast('已收起临时展开的调用方');
      }
    },
    [commit, showToast],
  );

  const handleEntryClick = useCallback(
    (entry: EntryGroup): void => {
      if (entry.state === 'hidden') {
        const s = sessionRef.current;
        const next: SessionState = {
          ...s,
          revealedCallerIds: uniq([...s.revealedCallerIds, entry.rootNodeId]),
        };
        closeDrawer();
        setHighlightRoot(entry.rootNodeId);
        commit(configRef.current!, next);
        showToast(`已临时展开并高亮 ${entry.label}`);
        return;
      }
      if (highlightRef.current === entry.rootNodeId) {
        setHighlightRoot(null);
        return;
      }
      closeDrawer();
      setHighlightRoot(entry.rootNodeId);
      if (entry.state === 'folded') {
        const s = sessionRef.current;
        if (!s.expandedEntryIds.includes(entry.id)) {
          const next: SessionState = {
            ...s,
            expandedEntryIds: uniq([...s.expandedEntryIds, entry.id]),
            expandAllEntries: false,
          };
          commit(configRef.current!, next);
        }
        showToast(`已展开并高亮入口 ${entry.label} 的完整链路`);
      } else {
        showToast(`已高亮入口 ${entry.label} 到变更方法的完整路径`);
      }
    },
    [closeDrawer, commit, showToast],
  );

  const expandBucket = useCallback(
    (entryIds: string[], count: number): void => {
      const s = sessionRef.current;
      const next: SessionState = {
        ...s,
        expandedEntryIds: uniq([...s.expandedEntryIds, ...entryIds]),
        expandAllEntries: false,
      };
      commit(configRef.current!, next);
      showToast(`已展开 ${count} 个上游入口`);
    },
    [commit, showToast],
  );

  const collapseEntries = useCallback((): void => {
    const s = sessionRef.current;
    const had = s.expandedEntryIds.length > 0 || s.expandAllEntries;
    const next: SessionState = { ...s, expandedEntryIds: [], expandAllEntries: false };
    if (highlightRef.current) {
      const v = vmRef.current;
      const ent = v?.entries.find((e) => e.rootNodeId === highlightRef.current);
      if (ent) setHighlightRoot(null);
    }
    commit(configRef.current!, next);
    if (had) showToast('已折叠回计数节点');
  }, [commit, showToast]);

  const handleViewMode = useCallback(
    (mode: 'focus' | 'all'): void => {
      if (mode === 'focus') {
        collapseEntries();
        return;
      }
      const v = vmRef.current;
      if (!v || v.effective.expandAllEntries) return;
      const s = sessionRef.current;
      const foldedCount = v.entries.filter((e) => e.state === 'folded').length;
      const next: SessionState = { ...s, expandAllEntries: true, expandedEntryIds: [] };
      setHighlightRoot(null);
      commit(configRef.current!, next);
      if (foldedCount > 0) showToast(`已展开 ${foldedCount} 个上游入口`);
    },
    [collapseEntries, commit, showToast],
  );

  const revealChanges = useCallback(
    (ids: string[]): void => {
      if (!ids.length) return;
      const s = sessionRef.current;
      const next: SessionState = { ...s, revealedChangeIds: uniq([...s.revealedChangeIds, ...ids]) };
      setTab('isolated');
      setHighlightRoot(null);
      if (drawerRef.current?.type === 'config') closeDrawer();
      commit(configRef.current!, next);
      showToast(`已临时显示 ${ids.length} 个变更对象，见「孤立」页`);
    },
    [closeDrawer, commit, showToast],
  );

  const hideChanges = useCallback(
    (ids: string[]): void => {
      if (!ids.length) return;
      const s = sessionRef.current;
      const remove = new Set(ids);
      const next: SessionState = {
        ...s,
        revealedChangeIds: s.revealedChangeIds.filter((id) => !remove.has(id)),
      };
      const d = drawerRef.current;
      if (d && d.type === 'change' && remove.has(d.changeId)) {
        setDrawer(null);
        setSelectedNodeId(null);
        setDiffTab('unified');
      }
      if (highlightRef.current) {
        const v = vmRef.current;
        const ent = v?.entries.find((e) => e.rootNodeId === highlightRef.current);
        if (ent) setHighlightRoot(null);
      }
      commit(configRef.current!, next);
      showToast('已收起临时显示的变更对象');
    },
    [commit, showToast],
  );

  const excludeChange = useCallback(
    (ids: string[]): void => {
      const b = bundleRef.current;
      const v = vmRef.current;
      if (!b || !v) return;
      const s = sessionRef.current;
      const expanded: string[] = [];
      const names: string[] = [];
      for (const id of ids) {
        const c = findChangeById(id);
        if (!c) continue;
        for (const mid of c.memberIds ?? [c.id]) {
          if (!b.changes.some((x) => x.id === mid)) continue;
          if (expanded.includes(mid) || s.excludedChangeIds.includes(mid) || v.changeLists.excluded.includes(mid)) continue;
          expanded.push(mid);
          names.push(c.kind === 'method' ? c.name : c.display);
        }
      }
      if (!expanded.length) return;
      const remove = new Set(expanded);
      const next: SessionState = { ...s, excludedChangeIds: uniq([...s.excludedChangeIds, ...expanded]) };
      const d = drawerRef.current;
      if (d && d.type === 'change' && remove.has(d.changeId)) {
        setDrawer(null);
        setSelectedNodeId(null);
        setDiffTab('unified');
      }
      if (highlightRef.current) {
        const ent = v.entries.find((e) => e.rootNodeId === highlightRef.current && e.state !== 'hidden');
        if (ent) {
          const changedNodes = b.changes.filter((c) => remove.has(c.id) && c.nodeId).map((c) => c.nodeId!);
          if (changedNodes.length && changedNodes.every((nid) => !ent.nodeIds.includes(nid))) setHighlightRoot(null);
        }
      }
      commit(configRef.current!, next);
      showToast(`已临时排除 ${names[0] ?? '变更'}${expanded.length > 1 ? ` 等 ${expanded.length} 项` : ''}（仅本次会话，不写入排除配置）`);
    },
    [commit, findChangeById, showToast],
  );

  const restoreChange = useCallback(
    (id: string): void => {
      const b = bundleRef.current;
      if (!b) return;
      const c = b.changes.find((x) => x.id === id);
      if (!c) return;
      const s = sessionRef.current;
      if (!s.excludedChangeIds.includes(id)) return;
      const next: SessionState = { ...s, excludedChangeIds: s.excludedChangeIds.filter((x) => x !== id) };
      commit(configRef.current!, next);
      showToast(`已恢复 ${c.kind === 'method' ? c.name : c.display}`);
    },
    [commit, showToast],
  );

  const handleNodeClick = useCallback(
    (node: ViewModelNode): void => {
      const v = vmRef.current;
      if (!v) return;
      if (node.entry && node.entryIds.length > 0) {
        const entry = v.entries.find((e) => e.rootNodeId === node.id && e.state !== 'hidden');
        if (entry) {
          const d = drawerRef.current;
          const already =
            highlightRef.current === entry.rootNodeId &&
            !!d &&
            ((d.type === 'context' && d.nodeId === node.id) ||
              (d.type === 'change' && !!node.changeId && d.changeId === node.changeId));
          if (already) {
            setHighlightRoot(null);
            closeDrawer();
            return;
          }
          setHighlightRoot(entry.rootNodeId);
          if (entry.state === 'folded') {
            const s = sessionRef.current;
            if (!s.expandedEntryIds.includes(entry.id)) {
              commit(configRef.current!, {
                ...s,
                expandedEntryIds: uniq([...s.expandedEntryIds, entry.id]),
                expandAllEntries: false,
              });
            }
          }
          if (node.changeId) openChange(node.changeId, { keepHighlight: true, pan: false });
          else openContext(node.id, { keepHighlight: true, pan: false });
          showToast(`已高亮入口 ${node.display} 到变更方法的完整路径，并打开入口详情`);
          return;
        }
      }
      if (node.changeId) {
        openChange(node.changeId);
        return;
      }
      openContext(node.id);
    },
    [closeDrawer, commit, openChange, openContext, showToast],
  );

  const gotoRelation = useCallback(
    (rel: ViewRelation): void => {
      const v = vmRef.current;
      if (!v) return;
      if (rel.excluded) {
        toggleCaller(rel.nodeId, true, true);
        return;
      }
      const node = v.nodes.find((n) => n.id === rel.nodeId);
      if (!node) return;
      if (node.entry && node.entryIds.length > 0) {
        const entry = v.entries.find((e) => e.rootNodeId === node.id && e.state !== 'hidden');
        if (entry) {
          setHighlightRoot(entry.rootNodeId);
          if (entry.state === 'folded') {
            const s = sessionRef.current;
            if (!s.expandedEntryIds.includes(entry.id)) {
              commit(configRef.current!, {
                ...s,
                expandedEntryIds: uniq([...s.expandedEntryIds, entry.id]),
                expandAllEntries: false,
              });
            }
          }
          if (node.changeId) openChange(node.changeId, { keepHighlight: true });
          else openContext(node.id, { keepHighlight: true });
          showToast(`已展开并高亮入口 ${entry.label} 的完整链路`);
          return;
        }
      }
      if (node.changeId) {
        openChange(node.changeId);
        return;
      }
      openContext(node.id);
    },
    [commit, openChange, openContext, showToast, toggleCaller],
  );

  const applyConfig = useCallback(
    async (nextDraft: EffectiveConfig): Promise<void> => {
      try {
        const res = await postConfig(nextDraft);
        const savedCfg = mapConfig(res.config);
        const b = bundleRef.current;
        if (b) {
          const nb: BundleResponse = {
            ...b,
            config: res.config,
            configSource: 'file',
            configPath: res.configPath,
          };
          bundleRef.current = nb;
          setBundle(nb);
        }
        setDrawer(null);
        setSelectedNodeId(null);
        setCfgDraft(null);
        setCfgEdit(null);
        setPreview(null);
        setPreviewError(null);
        if (highlightRef.current) {
          const v = vmRef.current;
          const ent = v?.entries.find((e) => e.rootNodeId === highlightRef.current && e.state !== 'hidden');
          if (ent) setHighlightRoot(null);
        }
        commit(savedCfg, { ...EMPTY_SESSION });
        showToast('排除规则已保存到项目配置，视图已重新计算');
      } catch (e) {
        showToast(`保存配置失败：${errText(e)}`);
      }
    },
    [commit, showToast],
  );

  const copyYaml = useCallback(
    async (draft: EffectiveConfig): Promise<void> => {
      const text = yamlFromConfig(draft);
      try {
        if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('clipboard unavailable');
        await navigator.clipboard.writeText(text);
        showToast('已复制当前草稿的 YAML 到剪贴板');
      } catch {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          const ok = document.execCommand('copy');
          document.body.removeChild(ta);
          if (!ok) throw new Error('copy failed');
          showToast('已复制当前草稿的 YAML 到剪贴板');
        } catch {
          showToast('复制失败，请手动复制配置');
        }
      }
    },
    [showToast],
  );

  const resetAll = useCallback((): void => {
    const b = bundleRef.current;
    if (!b) return;
    setTab('changes');
    setDrawer(null);
    setSelectedNodeId(null);
    setHighlightRoot(null);
    setDiffTab('unified');
    setCfgDraft(null);
    setCfgEdit(null);
    setPreview(null);
    setPreviewError(null);
    commit(mapConfig(b.config), { ...EMPTY_SESSION });
    setFitNonce((n) => n + 1);
    showToast('已恢复默认视图与排除规则');
  }, [commit, showToast]);

  /* 配置草稿影响预估（防抖，随草稿实时重算） */
  useEffect(() => {
    if (!(drawer?.type === 'config') || !cfgDraft) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      postPreview(cfgDraft)
        .then((res) => {
          if (cancelled) return;
          setPreview(res.preview);
          setPreviewError(null);
        })
        .catch((e) => {
          if (cancelled) return;
          setPreview(null);
          setPreviewError(errText(e));
        });
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [drawer, cfgDraft]);

  /* Esc 关闭抽屉 / 清除高亮 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target as Element | null;
      if (t && typeof t.matches === 'function' && t.matches('[data-rule-input]')) return;
      if (e.key !== 'Escape') return;
      if (drawerRef.current) closeDrawer();
      else if (highlightRef.current) setHighlightRoot(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeDrawer]);

  const layout = useMemo(() => (vm ? computeLayout(vm) : null), [vm]);
  const navTargets = useMemo(() => {
    if (!vm) return [] as { key: string; kind: 'change' | 'context'; id: string }[];
    const out: { key: string; kind: 'change' | 'context'; id: string }[] = [];
    const seen = new Set<string>();
    const tempExcl = new Set(vm.changeLists.tempExcluded);
    const cfgExcl = new Set(vm.changeLists.excluded);
    for (const n of vm.nodes) {
      if (n.changeId && !tempExcl.has(n.changeId) && !cfgExcl.has(n.changeId)) {
        const k = `c:${n.changeId}`;
        if (!seen.has(k)) {
          seen.add(k);
          out.push({ key: k, kind: 'change', id: n.changeId });
        }
      } else {
        const k = `n:${n.id}`;
        if (!seen.has(k)) {
          seen.add(k);
          out.push({ key: k, kind: 'context', id: n.id });
        }
      }
    }
    for (const id of uniq([...vm.changeLists.isolated, ...vm.changeLists.revealedExcluded])) {
      if (tempExcl.has(id)) continue;
      const k = `c:${id}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push({ key: k, kind: 'change', id });
      }
    }
    return out;
  }, [vm]);

  if (loading) {
    return (
      <div style={{ position: 'fixed', inset: 0 }}>
        <div className="loading-state">
          <div className="loading-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </div>
          <p>正在加载分析结果…</p>
        </div>
      </div>
    );
  }

  if (bridge && inLauncher && electronState) {
    if (electronState.status === 'ready') {
      return (
        <div style={{ position: 'fixed', inset: 0 }}>
          <div className="loading-state">
            <div className="loading-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </div>
            <p>正在载入分析结果…</p>
          </div>
        </div>
      );
    }
    return <Launcher bridge={bridge} state={electronState} />;
  }

  if (fatal || !bundle || !config || !vm || !layout) {
    return (
      <div style={{ position: 'fixed', inset: 0, background: 'var(--paper)' }}>
        <div className="graph-empty" style={{ position: 'absolute', left: '50%', top: '46%', transform: 'translate(-50%,-50%)' }}>
          <h3>{bridge ? '无法载入分析结果' : '无法加载审查数据'}</h3>
          <p>{fatal ?? '缺少必要的分析数据。'}</p>
          {bridge ? (
            <p>可以重试载入，或返回选择仓库页重新分析。</p>
          ) : (
            <p>
              请先运行 <code>rgraph analyze</code> 生成 bundle，再用 <code>rgraph serve</code> 打开本页。
            </p>
          )}
          <div className="ge-actions">
            {bridge && (
              <button type="button" className="ghost-btn" data-action="back-to-launcher" onClick={() => void switchRepo()}>
                返回选择仓库
              </button>
            )}
            <button type="button" className="ghost-btn" onClick={() => window.location.reload()}>
              重试
            </button>
          </div>
        </div>
      </div>
    );
  }

  const changeForDrawer =
    drawer?.type === 'change' ? findChangeById(drawer.changeId) : null;
  const contextForDrawer =
    drawer?.type === 'context' ? vm.nodes.find((n) => n.id === drawer.nodeId) ?? null : null;
  const drawerOpen =
    (drawer?.type === 'change' && !!changeForDrawer && !vm.changeLists.excluded.includes(changeForDrawer.id) && !vm.changeLists.tempExcluded.includes(changeForDrawer.id)) ||
    (drawer?.type === 'context' && !!contextForDrawer) ||
    (drawer?.type === 'config' && !!cfgDraft);

  const activeChangeId = drawer?.type === 'change' && changeForDrawer ? changeForDrawer.id : null;

  const currentNavKey =
    drawer?.type === 'change' && changeForDrawer
      ? `c:${changeForDrawer.id}`
      : drawer?.type === 'context' && contextForDrawer
        ? `n:${contextForDrawer.id}`
        : null;
  const navIndex = currentNavKey ? navTargets.findIndex((t) => t.key === currentNavKey) : -1;

  const stepNode = (delta: number): void => {
    if (!navTargets.length) return;
    let idx = navIndex;
    if (idx < 0) idx = delta > 0 ? -1 : navTargets.length;
    const target = navTargets[idx + delta];
    if (!target) return;
    const keep = !!highlightRef.current;
    if (target.kind === 'change') openChange(target.id, { keepHighlight: keep });
    else openContext(target.id, { keepHighlight: keep });
  };

  const contextReachable = (() => {
    if (!contextForDrawer || drawer?.type !== 'context') return [] as typeof bundle.changes;
    const entry = vm.entries.find((e) => e.rootNodeId === contextForDrawer.id && e.state !== 'hidden');
    if (!entry) return [] as typeof bundle.changes;
    const ids = new Set(entry.nodeIds);
    const tempExcl = new Set(vm.changeLists.tempExcluded);
    const cfgExcl = new Set(vm.changeLists.excluded);
    const out: typeof bundle.changes = [];
    const seen = new Set<string>();
    for (const n of vm.nodes) {
      if (!ids.has(n.id) || !n.changeId) continue;
      if (seen.has(n.changeId) || tempExcl.has(n.changeId) || cfgExcl.has(n.changeId)) continue;
      const c = bundle.changes.find((x) => x.id === n.changeId);
      if (c) {
        seen.add(c.id);
        out.push(c);
      }
    }
    return out;
  })();

  return (
    <>
      <TopBar
        bundle={bundle}
        vm={vm}
        configActive={drawer?.type === 'config'}
        onReset={resetAll}
        onToggleConfig={openConfig}
        onReanalyze={bridge && electronState?.repo ? () => setReanalyzeOpen(true) : undefined}
        onSwitchRepo={bridge ? () => void switchRepo() : undefined}
      />

      <div className="workspace">
        <Sidebar
          bundle={bundle}
          vm={vm}
          config={config}
          tab={tab}
          currentChangeId={activeChangeId}
          highlightRoot={highlightRoot}
          onTab={setTab}
          onOpenChange={(id) => openChange(id)}
          onEntryClick={handleEntryClick}
          onRevealChanges={revealChanges}
          onHideChanges={hideChanges}
          onExcludeChange={excludeChange}
          onRestoreChange={restoreChange}
        />

        <GraphCanvas
          vm={vm}
          layout={layout}
          selectedNodeId={selectedNodeId}
          highlightRoot={highlightRoot}
          busy={viewBusy}
          focusRequest={focusRequest}
          fitNonce={fitNonce}
          onNodeClick={handleNodeClick}
          onExpandBucket={expandBucket}
          onChipAction={handleChipAction}
          onCollapseEntries={collapseEntries}
          onViewMode={handleViewMode}
          onClearHighlight={() => setHighlightRoot(null)}
          onBackgroundClick={() => {
            if (drawerRef.current || highlightRef.current || selectedNodeId) {
              setDrawer(null);
              setSelectedNodeId(null);
              setHighlightRoot(null);
              setCfgDraft(null);
              setCfgEdit(null);
              setPreview(null);
              setPreviewError(null);
            }
          }}
          onShowIsolated={() => setTab('isolated')}
          onToggleConfig={openConfig}
        />

        <aside
          className={`drawer${drawerOpen ? ' open' : ''}`}
          id="drawer"
          aria-hidden={drawerOpen ? 'false' : 'true'}
          aria-label="详情面板"
        >
          {drawerOpen && drawer?.type === 'change' && changeForDrawer && (
            <ChangeDrawer
              change={changeForDrawer}
              bundle={bundle}
              vm={vm}
              config={config}
              diffTab={diffTab}
              navIndex={navIndex >= 0 ? navIndex : 0}
              navTotal={Math.max(1, navTargets.length)}
              onDiffTab={setDiffTab}
              onPrev={() => stepNode(-1)}
              onNext={() => stepNode(1)}
              onExclude={excludeChange}
              onClose={closeDrawer}
              onGotoRelation={gotoRelation}
            />
          )}
          {drawerOpen && drawer?.type === 'context' && contextForDrawer && (
            <ContextDrawer
              node={contextForDrawer}
              reachableChanges={contextReachable}
              navIndex={navIndex >= 0 ? navIndex : 0}
              navTotal={Math.max(1, navTargets.length)}
              onOpenChange={(id) => openChange(id, { keepHighlight: !!highlightRef.current })}
              onPrev={() => stepNode(-1)}
              onNext={() => stepNode(1)}
              onGotoRelation={gotoRelation}
              onClose={closeDrawer}
            />
          )}
          {drawerOpen && drawer?.type === 'config' && cfgDraft && (
            <ConfigDrawer
              draft={cfgDraft}
              edit={cfgEdit}
              preview={preview}
              previewError={previewError}
              configLabel={bundle.configPath || '项目配置（尚未保存）'}
              onChangeDraft={(next) => setCfgDraft(next)}
              onEdit={setCfgEdit}
              onClose={closeDrawer}
              onApply={applyConfig}
              onCopyYaml={(d) => void copyYaml(d)}
              onToast={showToast}
            />
          )}
        </aside>
      </div>

      {viewError && (
        <div className="error-banner" role="alert" style={{ position: 'fixed', left: '50%', top: 68, transform: 'translateX(-50%)', width: 'min(640px, calc(100vw - 32px))' }}>
          <span>视图更新失败：{viewError}。请检查本地服务是否仍在运行。</span>
        </div>
      )}

      {reanalyzeOpen && bridge && electronState?.repo && (
        <ReanalyzeDialog
          bridge={bridge}
          state={electronState}
          onClose={() => setReanalyzeOpen(false)}
          onDone={async () => {
            await loadReview();
            setReanalyzeOpen(false);
          }}
        />
      )}

      <div className={`toast${toastMsg ? ' show' : ''}`} id="toast" role="status" aria-live="polite">
        {toastMsg ?? ''}
      </div>
    </>
  );
}
