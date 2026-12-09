import { useEffect, useState } from "react";
import { api } from "./api";
import ProductIcon from "./ProductIcon";

export type SkillChoice = { id: string; version: string; name: string };
type Entry = SkillChoice & { description: string; author: string };
type Page = { items: Entry[]; nextOffset: number | null };

export default function CodexSkillPicker({ selected, onSelect, onClose }: {
  selected: SkillChoice[]; onSelect: (skill: SkillChoice) => void; onClose: () => void;
}) {
  const [scope, setScope] = useState<"community" | "mine">("community");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [page, setPage] = useState<Page>({ items: [], nextOffset: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    if (!offset) setPage({ items: [], nextOffset: null });
    const load = window.setTimeout(() => {
      const params = new URLSearchParams({ scope, q: query.trim(), offset: String(offset) });
      void api<Page>(`/codex/skills/catalog?${params}`, { signal: controller.signal }).then((next) => {
        if (!controller.signal.aborted) setPage((current) => ({ ...next,
          items: offset ? [...current.items, ...next.items.filter((skill) =>
            !current.items.some((item) => item.id === skill.id && item.version === skill.version))] : next.items,
        }));
      }).catch((failure: Error) => {
        if (!controller.signal.aborted) setError(failure.message);
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    }, query ? 240 : 0);
    return () => { window.clearTimeout(load); controller.abort(); };
  }, [scope, query, offset, retry]);

  return <div id="cdx-skill-picker" className="cdx-reference-menu cdx-skill-picker" role="group" aria-label="选择 Skill"
    onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); onClose(); } }}>
    <header>
      <div className="cdx-reference-search">
        <ProductIcon name="search" size={15} />
        <input autoFocus aria-label="搜索 Skill" placeholder="搜索 Skill" maxLength={120} value={query}
          onChange={(event) => { setQuery(event.target.value); setOffset(0); }}
          onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} />
      </div>
      <button className="cdx-reference-close" type="button" aria-label="关闭 Skill 选择" onClick={onClose}><ProductIcon name="x" size={15} /></button>
    </header>
    <div className="cdx-skill-scopes" aria-label="技能来源" role="group">
      <button type="button" aria-pressed={scope === "community"} onClick={() => { setScope("community"); setOffset(0); }}>社区 Skill</button>
      <button type="button" aria-pressed={scope === "mine"} onClick={() => { setScope("mine"); setOffset(0); }}>我的 Skill</button>
    </div>
    <div className="cdx-skill-results" aria-busy={loading}>
      {page.items.map(({ id, version, name, description, author }) => {
        const chosen = selected.some((item) => item.id === id && item.version === version);
        return <button type="button" className="cdx-skill-choice" key={`${id}:${version}`} aria-pressed={chosen}
          disabled={selected.length >= 3 && !selected.some((item) => item.id === id)}
          onClick={() => onSelect({ id, version, name })}>
          <ProductIcon name="hammer" size={16} />
          <span><strong>{name}</strong>{description && <small title={description}>{description}</small>}</span>
          <small title={author}>{version}</small>
        </button>;
      })}
      {loading && <p className="cdx-reference-status" role="status">正在读取 Skill…</p>}
      {error && <div className="cdx-skill-retry"><p className="cdx-reference-status" role="alert">{error}</p>
        <button type="button" onClick={() => setRetry((value) => value + 1)}>重试</button></div>}
      {!loading && !error && !page.items.length && <p className="cdx-reference-status">
        {query.trim() ? "没有匹配的 Skill" : scope === "mine" ? "你还没有创建 Skill" : "暂无可用的社区 Skill"}</p>}
      {!loading && !error && page.nextOffset != null && <button type="button" className="cdx-skill-more"
        onClick={() => setOffset(page.nextOffset!)}>加载更多</button>}
    </div>
  </div>;
}
