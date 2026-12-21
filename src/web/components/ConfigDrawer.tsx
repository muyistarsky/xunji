import { useEffect, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { EffectiveConfig, PreviewResult, RuleGroup } from '../../core/types.js';
import { cloneConfig } from '../format.js';
import { validateGlob } from '../glob.js';

export type RuleKey = 'asUpstream' | 'asChanged';

export interface CfgEdit {
  key: RuleKey;
  index: number;
  value: string;
  error: string;
}

interface ConfigDrawerProps {
  draft: EffectiveConfig;
  edit: CfgEdit | null;
  preview: PreviewResult | null;
  previewError: string | null;
  configLabel: string;
  onChangeDraft: (next: EffectiveConfig) => void;
  onEdit: (edit: CfgEdit | null) => void;
  onClose: () => void;
  onApply: (next: EffectiveConfig) => void;
  onCopyYaml: (draft: EffectiveConfig) => void;
  onToast: (msg: string) => void;
}

function liveError(edit: CfgEdit, draft: EffectiveConfig): string {
  const v = String(edit.value ?? '').trim();
  if (!v) return '模式不能为空';
  const basic = validateGlob(v);
  if (basic) return basic;
  const list = draft.exclude[edit.key].patterns;
  if (list.some((p, i) => p === v && i !== edit.index)) return '该模式已存在于这个规则组';
  return '';
}

function effectText(
  key: RuleKey,
  rule: RuleGroup,
  preview: PreviewResult | null,
  previewError: string | null,
): string {
  if (!rule.enabled) {
    return key === 'asUpstream'
      ? '规则关闭：被排除的上游调用方也会作为普通入口显示'
      : '规则关闭：被排除的变更对象不会被隐藏';
  }
  if (!rule.patterns.length) {
    return key === 'asUpstream'
      ? '规则开启但没有模式：不排除任何上游调用方'
      : '规则开启但没有模式：不排除任何变更对象';
  }
  if (previewError) return `影响预估失败：${previewError}`;
  if (!preview) return '正在计算影响预估…';
  if (key === 'asUpstream') {
    if (preview.hiddenCallers > 0) {
      const names = preview.hiddenCallerSamples
        .slice(0, 2)
        .map((s) => s.display)
        .join('、');
      const more = preview.hiddenCallers > 2 ? ' 等' : '';
      return `按当前草稿：将隐藏 ${preview.hiddenCallers} 个上游调用方（${names}${more}）`;
    }
    return '按当前草稿：未匹配任何上游调用方';
  }
  if (preview.excludedChanges > 0) {
    const first = preview.excludedChangeSamples[0];
    const suffix = preview.excludedChanges > 1 ? ` 等 ${preview.excludedChanges} 个对象` : '';
    return `按当前草稿：将隐藏 ${preview.excludedChanges} 个变更对象：${first ? first.path : ''}${suffix}`;
  }
  return '按当前草稿：未匹配任何变更对象';
}

function IconEdit() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11.3 2.9l1.8 1.8M3 13l.5-3 7.6-7.6a1.2 1.2 0 0 1 1.7 0l.8.8a1.2 1.2 0 0 1 0 1.7L6 12.5 3 13z" />
    </svg>
  );
}

function IconTrash() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 4.5h10M6.2 4.5V3.2h3.6v1.3M4.6 4.5l.6 8.1h5.6l.6-8.1M6.7 7v3.6M9.3 7v3.6" />
    </svg>
  );
}

function IconCheck() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.6 8.2l3 3 5.8-6" />
    </svg>
  );
}

function IconPlus() {
  return (
    <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M6 2.2v7.6M2.2 6h7.6" />
    </svg>
  );
}

export function ConfigDrawer(props: ConfigDrawerProps) {
  const { draft, edit, preview, previewError, configLabel } = props;
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!edit) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    try {
      const len = el.value.length;
      el.setSelectionRange(len, len);
    } catch {
      /* ignore */
    }
    // 仅在开始编辑时聚焦一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edit?.key, edit?.index]);

  const saveEdit = (): boolean => {
    if (!edit) return true;
    const err = liveError(edit, draft);
    if (err) {
      props.onEdit({ ...edit, error: err });
      inputRef.current?.focus();
      return false;
    }
    const v = edit.value.trim();
    const next = cloneConfig(draft);
    const list = next.exclude[edit.key].patterns;
    if (edit.index === -1) {
      list.push(v);
      props.onToast(`已添加模式 ${v}（草稿，应用后生效）`);
    } else {
      const old = list[edit.index];
      list[edit.index] = v;
      props.onToast(`已修改模式 ${old} → ${v}（草稿，应用后生效）`);
    }
    props.onEdit(null);
    props.onChangeDraft(next);
    return true;
  };

  const cancelEdit = (): void => {
    if (!edit) return;
    props.onEdit(null);
  };

  const deleteRule = (key: RuleKey, index: number): void => {
    const list = draft.exclude[key].patterns;
    if (index < 0 || index >= list.length) return;
    const next = cloneConfig(draft);
    const [removed] = next.exclude[key].patterns.splice(index, 1);
    props.onEdit(null);
    props.onChangeDraft(next);
    props.onToast(`已删除模式 ${removed}（草稿，应用后生效）`);
  };

  const toggleRule = (key: RuleKey): void => {
    const next = cloneConfig(draft);
    next.exclude[key].enabled = !next.exclude[key].enabled;
    props.onChangeDraft(next);
  };

  const handleApply = (): void => {
    if (edit) {
      const err = liveError(edit, draft);
      if (err) {
        props.onEdit({ ...edit, error: err });
        inputRef.current?.focus();
        return;
      }
      const v = edit.value.trim();
      const next = cloneConfig(draft);
      const list = next.exclude[edit.key].patterns;
      if (edit.index === -1) list.push(v);
      else list[edit.index] = v;
      props.onEdit(null);
      props.onChangeDraft(next);
      props.onApply(next);
      return;
    }
    props.onApply(cloneConfig(draft));
  };

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveEdit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelEdit();
    }
  };

  const card = (key: RuleKey, title: string, desc: string) => {
    const rule = draft.exclude[key];
    const patterns = rule.patterns;
    const editingRow = edit && edit.key === key ? (
      <div className="rule-row is-editing" key="editing" data-rule-editing data-group={key}>
        <div className="rule-edit-main">
          <input
            ref={inputRef}
            className={`rule-input${edit.error ? ' invalid' : ''}`}
            data-rule-input
            type="text"
            spellCheck={false}
            autoComplete="off"
            value={edit.value}
            placeholder={key === 'asUpstream' ? 'src/test/** 或 **/*Test.java' : '**/generated/**'}
            aria-label={edit.index === -1 ? '添加排除模式' : '编辑排除模式'}
            aria-invalid={edit.error ? 'true' : 'false'}
            onChange={(e) => {
              const value = e.target.value;
              const nextEdit = { ...edit, value };
              props.onEdit({ ...nextEdit, error: liveError(nextEdit, draft) });
            }}
            onKeyDown={onInputKeyDown}
          />
          <div className="rule-err" data-rule-err role="alert">
            {edit.error}
          </div>
        </div>
        <span className="rule-actions">
          <button type="button" className="rule-act ok" data-action="save-rule" title="保存 (Enter)" aria-label="保存规则" onClick={() => saveEdit()}>
            <IconCheck />
          </button>
          <button type="button" className="rule-act" data-action="cancel-rule" title="取消 (Esc)" aria-label="取消编辑" onClick={cancelEdit}>
            ×
          </button>
        </span>
      </div>
    ) : null;

    const rows = patterns.map((p, idx) => {
      if (edit && edit.key === key && edit.index === idx) return editingRow;
      return (
        <div className="rule-row" data-rule-row data-group={key} data-index={idx} key={`${p}:${idx}`}>
          <code className="rule-pat">{p}</code>
          <span className="rule-actions">
            <button
              type="button"
              className="rule-act"
              data-action="edit-rule"
              data-group={key}
              data-index={idx}
              title={`编辑 ${p}`}
              aria-label={`编辑规则 ${p}`}
              onClick={() => props.onEdit({ key, index: idx, value: p, error: '' })}
            >
              <IconEdit />
            </button>
            <button
              type="button"
              className="rule-act danger"
              data-action="delete-rule"
              data-group={key}
              data-index={idx}
              title={`删除 ${p}`}
              aria-label={`删除规则 ${p}`}
              onClick={() => deleteRule(key, idx)}
            >
              <IconTrash />
            </button>
          </span>
        </div>
      );
    });

    const adding = edit && edit.key === key && edit.index === -1 ? editingRow : null;
    const editingExisting = !!(edit && edit.key === key && edit.index >= 0);
    const empty =
      patterns.length === 0 && !adding && !editingExisting ? (
        <div className="rule-empty">还没有模式；规则开启时不会排除任何对象。</div>
      ) : null;

    return (
      <div className="cfg-card">
        <div className="cfg-row">
          <div>
            <div className="cfg-name">
              {title}
              <code>{key}</code>
            </div>
            <div className="cfg-desc">{desc}</div>
          </div>
          <button
            type="button"
            className={`switch${rule.enabled ? ' on' : ''}`}
            role="switch"
            aria-checked={rule.enabled}
            aria-label={title}
            data-cfg-toggle={key}
            onClick={() => toggleRule(key)}
          >
            <span />
          </button>
        </div>
        <div className="rule-list" data-rule-list={key}>
          {rows}
          {adding}
          {empty}
        </div>
        <div className="cfg-rule-foot">
          <button
            type="button"
            className="rule-add"
            data-action="add-rule"
            data-group={key}
            title="添加一条路径模式（先进入草稿）"
            onClick={() => props.onEdit({ key, index: -1, value: '', error: '' })}
          >
            <IconPlus />
            添加规则
          </button>
          <span className="cfg-rule-count">{patterns.length} 条模式</span>
        </div>
        <div className={`cfg-effect${rule.enabled ? '' : ' off'}`}>
          {rule.enabled ? '● ' : '○ '}
          {effectText(key, rule, preview, previewError)}
        </div>
      </div>
    );
  };

  return (
    <>
      <div className="dr-head">
        <div className="dr-topline">
          <span className="pill ctx">
            <b>≡</b>排除规则
          </span>
          <span className="dr-file mono">{configLabel}</span>
          <button type="button" className="icon-close" data-action="close-drawer" aria-label="关闭配置" title="关闭 (Esc)" onClick={props.onClose}>
            ×
          </button>
        </div>
        <h2 className="cfg-title">只做路径排除，不做语义排除</h2>
        <p className="cfg-lead">
          两个开关相互独立：一个决定「谁算变更」，一个决定「谁算上游」。模式可以直接编辑、删除或新增，改动先进入草稿；点「保存并重新计算」会把规则保存到软件目录下的项目配置并立即重算视图，不会在被分析的仓库里写入配置文件。
        </p>
      </div>
      <div className="dr-scroll">
        {card(
          'asUpstream',
          '作为上游调用方时排除',
          '匹配的未变更方法不作为上游节点出现，反向遍历在它之前停止。Java 默认排除测试目录 **/test/**，可在此调整。',
        )}
        {card(
          'asChanged',
          '作为变更对象时排除',
          '匹配文件中的变更不进入种子集合，也不会触发反向遍历。Java 默认排除 **/test/**，可在此调整。',
        )}
        <div className="cfg-foot-note">
          匹配对象是仓库相对路径（POSIX 分隔符，大小写敏感的 glob）。改动先进入草稿；
          <strong>保存并重新计算</strong>会把配置写入 <code>{configLabel}</code>（软件数据目录，按仓库区分）并重算视图，
          下次打开该仓库时仍然生效；本次会话的临时排除 / 临时展开会重置。
        </div>
      </div>
      <div className="dr-foot">
        <button
          type="button"
          className="ghost-btn"
          data-action="copy-yaml"
          title="复制当前草稿的 YAML（便于备份或分享）"
          onClick={() => props.onCopyYaml(draft)}
        >
          复制 YAML
        </button>
        <span style={{ display: 'flex', gap: 6 }}>
          <button type="button" className="ghost-btn" data-action="close-drawer" onClick={props.onClose}>
            取消
          </button>
          <button type="button" className="primary-btn" data-action="apply-config" title="保存到软件目录下的项目配置并重新计算视图" onClick={handleApply}>
            保存并重新计算
          </button>
        </span>
      </div>
    </>
  );
}
