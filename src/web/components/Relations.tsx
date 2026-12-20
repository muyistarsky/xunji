import type { ReactNode } from 'react';
import type { ViewModelNode, ViewRelation } from '../../core/types.js';

interface RelationsProps {
  node: ViewModelNode;
  onGoto: (rel: ViewRelation) => void;
}

export function Relations({ node, onGoto }: RelationsProps) {
  const group = (title: string, sub: string, items: ViewRelation[], isCaller: boolean) => (
    <div className="rel-group" key={title}>
      <div className="rel-label">
        {title} <b>{items.length}</b>
        <span style={{ fontWeight: 500, opacity: 0.8 }}>{sub}</span>
      </div>
      {items.length > 0 ? (
        <div className="rel-list">
          {items.map((rel) => {
            const badges: ReactNode[] = [];
            if (rel.excluded) {
              badges.push(
                <span key="ex" className="mini-pill muted">
                  已排除
                </span>,
              );
            } else if (rel.temp) {
              badges.push(
                <span key="tmp" className="mini-pill acc">
                  临时展开
                </span>,
              );
            } else if (rel.entry) {
              badges.push(
                <span key="entry" className="mini-pill muted">
                  入口
                </span>,
              );
            }
            if (rel.state === 'added') {
              const suffix =
                rel.confidence === 'INFERRED'
                  ? ' · 推断'
                  : rel.confidence === 'AMBIGUOUS'
                    ? ' · 多候选'
                    : '';
              badges.push(
                <span key="add" className="mini-pill add">
                  边新增{suffix}
                </span>,
              );
            }
            if (rel.state === 'removed') {
              badges.push(
                <span key="del" className="mini-pill del">
                  边已删除
                </span>,
              );
            }
            if (rel.cycle.inBase || rel.cycle.inHead || rel.cycle.unionOnly) {
              badges.push(
                <span key="cyc" className="mini-pill cyc">
                  {rel.cycle.unionOnly ? '叠加环' : '环'}
                </span>,
              );
            }
            const name = rel.display;
            const title = name + (rel.excluded ? ' · 点击临时展开并高亮' : ' · 点击定位');
            return (
              <button
                key={`${rel.edgeId}|${rel.nodeId}`}
                type="button"
                className={`rel-row${rel.excluded ? ' is-hidden' : ''}`}
                data-goto={rel.nodeId}
                title={title}
                onClick={() => onGoto(rel)}
              >
                <span className="r-arrow" aria-hidden="true">
                  {isCaller ? '←' : '→'}
                </span>
                <span className="r-name">{name}</span>
                <span className="rel-badges">{badges}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="rel-empty">{isCaller ? '没有图内上游调用方。' : '没有图内下游被调用方。'}</div>
      )}
    </div>
  );

  return (
    <section className="rel-block" aria-label="调用关系">
      <div className="rel-head">
        <strong>调用关系</strong>
        <span>只列图内方法 · 可点击定位</span>
      </div>
      {group('上游调用方', '调用此方法', node.relations.upstream, true)}
      {group('下游被调用', '此方法调用', node.relations.downstream, false)}
    </section>
  );
}
