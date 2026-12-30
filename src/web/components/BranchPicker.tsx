import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { BranchOption } from '../../electron/types.js';
import { fuzzyFilter } from '../fuzzy.js';

interface BranchPickerProps {
  id?: string;
  value: string;
  options: BranchOption[];
  disabled?: boolean;
  invalid?: boolean;
  /** 启动页兼容属性：data-launch="base" / "changed" */
  launchKey?: string;
  /** 画布内弹窗等场景的可选标识：data-branch-picker="..." */
  pickerKey?: string;
  placeholder?: string;
  emptyText?: string;
  onChange: (value: string) => void;
}

const GROUP_LABEL: Record<BranchOption['kind'], string> = {
  local: '本地分支',
  head: '当前提交',
  remote: '远程分支',
};

const GROUP_ORDER: BranchOption['kind'][] = ['local', 'head', 'remote'];

/** 可模糊搜索的分支选择器：输入关键字按子串/子序列匹配分支名，点击或回车选择。 */
export function BranchPicker(props: BranchPickerProps) {
  const { value, options, disabled, invalid, launchKey, pickerKey, placeholder, emptyText, onChange } = props;
  const [open, setOpen] = useState(false);
  const [dropUp, setDropUp] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const updatePlacement = (): void => {
    const el = inputRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    const above = r.top;
    // 下方空间不足且上方更宽裕时向上展开，避免菜单被视口或容器裁切
    setDropUp(below < 220 && above > below);
  };

  const filteredGroups = useMemo(() => {
    const out: { kind: BranchOption['kind']; list: BranchOption[] }[] = [];
    for (const kind of GROUP_ORDER) {
      const list = fuzzyFilter(
        options.filter((b) => b.kind === kind),
        query,
      );
      if (list.length > 0) out.push({ kind, list });
    }
    return out;
  }, [options, query]);

  const flat = useMemo(() => filteredGroups.flatMap((g) => g.list), [filteredGroups]);

  useEffect(() => {
    if (!open) return;
    const onDown = (ev: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(ev.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    if (disabled) {
      setOpen(false);
      setQuery('');
    }
  }, [disabled]);

  useEffect(() => {
    if (!open) return;
    const onReposition = (): void => updatePlacement();
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open]);

  useEffect(() => {
    if (activeIndex >= flat.length) setActiveIndex(flat.length > 0 ? flat.length - 1 : 0);
  }, [activeIndex, flat.length]);

  const openMenu = (): void => {
    if (disabled) return;
    updatePlacement();
    setOpen(true);
    setQuery('');
    setActiveIndex(Math.max(0, options.findIndex((b) => b.name === value)));
  };

  const pick = (name: string): void => {
    onChange(name);
    setOpen(false);
    setQuery('');
    inputRef.current?.blur();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (disabled) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      setActiveIndex((i) => (flat.length ? (i + 1) % flat.length : 0));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) return;
      setActiveIndex((i) => (flat.length ? (i - 1 + flat.length) % flat.length : 0));
      return;
    }
    if (e.key === 'Enter') {
      if (!open) return;
      e.preventDefault();
      const hit = flat[activeIndex] ?? flat[0];
      if (hit) pick(hit.name);
      return;
    }
    if (e.key === 'Escape') {
      if (!open) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setQuery('');
      inputRef.current?.blur();
    }
  };

  const menuId = `${props.id ?? pickerKey ?? 'branch'}-menu`;
  let runningIndex = -1;

  return (
    <div className="branch-picker launch-select-wrap" ref={wrapRef}>
      <input
        ref={inputRef}
        id={props.id}
        className={`launch-input launch-select mono${invalid ? ' is-invalid' : ''}`}
        data-launch={launchKey}
        data-branch-picker={pickerKey}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={menuId}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={open ? query : value}
        placeholder={open ? '输入关键字模糊搜索分支…' : placeholder ?? (options.length ? '请选择分支…' : emptyText ?? '请先选择仓库')}
        onFocus={() => {
          if (!open) openMenu();
        }}
        onClick={() => {
          if (!open) openMenu();
        }}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
          setActiveIndex(0);
        }}
        onKeyDown={onKeyDown}
      />
      {open && !disabled && (
        <div className={`branch-menu${dropUp ? ' is-up' : ''}`} id={menuId} role="listbox" aria-label="分支列表">
          {flat.length === 0 ? (
            <div className="branch-menu-empty">没有匹配“{query}”的分支</div>
          ) : (
            filteredGroups.map((g) => (
              <div className="branch-group" key={g.kind}>
                <div className="branch-group-label">{GROUP_LABEL[g.kind]}</div>
                {g.list.map((b) => {
                  runningIndex++;
                  const idx = runningIndex;
                  const selected = b.name === value;
                  const active = idx === activeIndex;
                  const suffix = b.kind === 'head' ? '（当前提交 · 游离）' : b.current ? '（当前）' : '';
                  return (
                    <button
                      key={`${b.kind}:${b.name}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-branch-name={b.name}
                      className={`branch-opt${selected ? ' is-selected' : ''}${active ? ' is-active' : ''}`}
                      title={b.name}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pick(b.name)}
                    >
                      <span className="bo-name mono">{b.name}</span>
                      {suffix ? <span className="bo-suffix">{suffix}</span> : null}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
