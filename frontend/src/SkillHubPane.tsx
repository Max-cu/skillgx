import {
  ArrowDownToLine, ArrowLeft, Bot, Check, ClipboardCheck, Code2, FileText, FolderOpen, Heart, KeyRound,
  Layers3, MessageSquare, Package, Plus, RefreshCw, Search, Shapes, Upload, Workflow, X,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ApiError, getToken } from "./api";
import "./skillhub-pane.css";

type HubTab = "skills" | "agents" | "messages";
type Collection = "community" | "mine" | "favorites";
type Person = { name?: string; displayName?: string; display_name?: string; username?: string; department?: string; scope?: string };
type Entry = {
  id: string; name: string; description?: string; summary?: string; category?: string; version?: string;
  latestVersion?: string; latest_version?: string; tags?: string[]; author?: Person | string; owner_name?: string;
  favorite?: boolean; isFavorite?: boolean; favorited?: boolean; downloadCount?: number; favoriteCount?: number;
  install_count?: number; community_status?: string; config?: { persona?: string; tools?: string[]; skills?: { skillId: string; version?: string }[] };
};
type Note = { id: string; content: string; author?: string; createdAt?: string; created_at?: string; color?: string };
type Variant = { version: string; created_at?: string; downloads_count?: number };
type Archive = { files?: (string | { path?: string; name?: string; size?: number })[] };
type Page<T> = { items: T[]; total?: number; nextOffset?: number | null };
type Meta = { user?: Person | null; categories?: (string | { id?: string; key?: string; name?: string; label?: string })[] };
type Detail = { entry: Entry; variants: Variant[]; version: string; markdown: string; files: string[] };

const tabs = [
  { id: "skills", name: "技能库", icon: Package },
  { id: "agents", name: "智能体", icon: Bot },
  { id: "messages", name: "留言板", icon: MessageSquare },
] as const;
const categoryNames: Record<string, string> = {
  development: "开发", design: "设计", productivity: "效率", testing: "测试", documentation: "文档",
};
const categoryIcons = { development: Code2, design: Shapes, productivity: Workflow, testing: ClipboardCheck, documentation: FileText };
const pageSize = 18;
const personalKeyPattern = /^sg_[!-~]{12,224}$/;

async function hubFetch(key: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  headers.set("X-SkillHub-Key", key);
  const response = await fetch(`/api/v1/codex/skillhub${path}`, { ...init, headers, cache: "no-store" });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new ApiError(typeof error?.detail === "string" ? error.detail : "连接 SkillHub 失败，请稍后重试", response.status);
  }
  return response;
}

async function hubData<T>(key: string, path: string, init?: RequestInit): Promise<T> {
  const response = await hubFetch(key, path, init);
  return (await response.json() as { data: T }).data;
}

function rows<T>(value: Page<T> | T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : value?.items ?? [];
}

function personName(person: Person | string | null | undefined) {
  if (typeof person === "string") return person;
  return person?.displayName || person?.display_name || person?.name || person?.username || "";
}

function itemVersion(entry: Entry) {
  return entry.version || entry.latestVersion || entry.latest_version || "";
}

function readableDate(value?: string) {
  const date = value && new Date(value);
  return date && !Number.isNaN(date.valueOf()) ? date.toLocaleDateString("zh-CN") : "";
}

function safeFilename(name: string) {
  return name.replace(/[\\/:*?"<>|]/g, "-").slice(0, 90) || "skill";
}

function filename(entry: Entry, version: string) {
  return `${safeFilename(entry.name)}${version ? `-${safeFilename(version)}` : ""}.zip`;
}

function SkillIcon({ category, size }: { category?: string; size: number }) {
  const Icon = categoryIcons[category as keyof typeof categoryIcons] || Package;
  return <Icon size={size} strokeWidth={1.65} aria-hidden="true" />;
}

function DetailSheet({ detail, kind, loading, error, busy, canWrite, onClose, onVersion, onFavorite, onDownload, onUse, onInstall }: {
  detail: Detail; kind: "skills" | "agents"; loading: boolean; error: string; busy: boolean; canWrite: boolean;
  onClose: () => void; onVersion: (version: string) => void; onFavorite: () => void;
  onDownload: () => void; onUse: () => void; onInstall?: () => void;
}) {
  const [view, setView] = useState<"readme" | "archive">("readme");
  const closeButton = useRef<HTMLButtonElement>(null);
  const { entry, version, variants, markdown, files } = detail;
  const favorite = entry.isFavorite ?? entry.favorited ?? entry.favorite;
  useEffect(() => {
    const previous = document.activeElement;
    closeButton.current?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus({ preventScroll: true }); };
  }, []);
  return <>
    <button className="skillhub-sheet-backdrop" type="button" aria-label="关闭详情" onClick={onClose} tabIndex={-1} />
    <aside className="skillhub-sheet" role="dialog" aria-modal="true" aria-label={entry.name}
      onKeyDown={(event) => {
        if (event.key === "Escape") { event.preventDefault(); onClose(); }
        if (event.key !== "Tab") return;
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, select:enabled, a[href]")];
        const edge = event.shiftKey ? controls[0] : controls.at(-1);
        if (document.activeElement === edge) {
          event.preventDefault();
          (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
        }
      }}>
      <header><div className="skillhub-record-icon">{kind === "skills" ? <SkillIcon category={entry.category} size={20} /> : <Bot size={20} />}</div>
        <div><h2>{entry.name}</h2><p>{[personName(entry.author) || entry.owner_name, categoryNames[entry.category ?? ""], version && `v${version}`].filter(Boolean).join(" · ")}</p></div>
        <button ref={closeButton} type="button" className="skillhub-icon-action" aria-label="关闭 SkillHub 详情" onClick={onClose}><X size={19} /></button>
      </header>
      <div className="skillhub-sheet-body">
        {entry.description && <p className="skillhub-detail-description">{entry.description}</p>}
        {kind === "skills" && <div className="skillhub-version-bar">
          <div role="group" aria-label="详情内容">
            <button type="button" aria-pressed={view === "readme"} onClick={() => setView("readme")}>使用说明</button>
            <button type="button" aria-pressed={view === "archive"} onClick={() => setView("archive")}>包内文件</button>
          </div>
          {variants.length > 0 && <select aria-label="版本" value={version} onChange={(event) => onVersion(event.target.value)}>
            {variants.map((variant) => <option key={variant.version} value={variant.version}>v{variant.version}</option>)}
          </select>}
        </div>}
        {error && <p className="skillhub-feedback" role="alert">{error}</p>}
        {loading ? <p className="skillhub-feedback" role="status">正在读取详情…</p> : kind === "skills" ? (
          view === "readme" ? <div className="skillhub-markdown">
            {markdown ? <Markdown remarkPlugins={[remarkGfm]} components={{ img: ({ alt }) => <span>{alt}</span> }}>
              {markdown.length > 120_000 ? markdown.slice(0, 120_000) + "\n\n…" : markdown}</Markdown>
              : <p className="skillhub-feedback">暂无使用说明。</p>}
          </div> : files.length ? <><ul className="skillhub-file-list">{files.slice(0, 250).map((path, index) =>
            <li key={`${path}-${index}`}><FileText size={14} aria-hidden="true" /><span>{path}</span></li>)}</ul>
            {files.length > 250 && <p className="skillhub-feedback">前 250 项 · 共 {files.length} 个文件</p>}</> :
            <p className="skillhub-feedback">此版本暂无文件清单。</p>
        ) : <div className="skillhub-agent-config">
          {entry.config?.persona && <section><h3>角色设定</h3><p>{entry.config.persona}</p></section>}
          {!!entry.config?.tools?.length && <section><h3>可用工具</h3><ul>{entry.config.tools.map((tool) => <li key={tool}><Code2 size={14} />{tool}</li>)}</ul></section>}
          {!!entry.config?.skills?.length && <section><h3>关联技能</h3><ul>{entry.config.skills.map((skill) =>
            <li key={skill.skillId}><Package size={14} />{skill.skillId}{skill.version && ` · v${skill.version}`}</li>)}</ul></section>}
        </div>}
      </div>
      <footer>
        {kind === "skills" && <>
          <button type="button" className="skillhub-outline" disabled={busy || !canWrite} aria-pressed={Boolean(favorite)} onClick={onFavorite}>
            <Heart size={16} fill={favorite ? "currentColor" : "none"} />{favorite ? "已收藏" : "收藏"}
          </button>
          <button type="button" className="skillhub-outline" disabled={busy || loading} onClick={onDownload}><ArrowDownToLine size={16} />下载</button>
          <button type="button" className="skillhub-primary" disabled={busy || loading} onClick={onUse}><Plus size={16} />添加到对话</button>
        </>}
        {kind === "agents" && onInstall && <button type="button" className="skillhub-primary" disabled={busy || loading || !canWrite} onClick={onInstall}>
          <Plus size={16} />安装到我的智能体
        </button>}
      </footer>
    </aside>
  </>;
}

export default function SkillHubPane({ userId, active, onAttach, onBack }: {
  userId: string; active: boolean; onAttach: (file: File) => void; onBack: () => void;
}) {
  const storageKey = `skillgx:skillhub:${userId}`;
  const [key, setKey] = useState(() => sessionStorage.getItem(storageKey) ?? "");
  const [keyInput, setKeyInput] = useState("");
  const [meta, setMeta] = useState<Meta | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [tab, setTab] = useState<HubTab>("skills");
  const [collection, setCollection] = useState<Collection>("community");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [department, setDepartment] = useState("");
  const [departments, setDepartments] = useState<string[]>([]);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState<number | undefined>();
  const [hasMore, setHasMore] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [selected, setSelected] = useState<Entry | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [version, setVersion] = useState("");
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRequest = useRef(false);
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState("");
  const upload = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => { setQuery(search.trim()); setOffset(0); }, 240);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!active || !key) return;
    const controller = new AbortController();
    setConnecting(true);
    setConnectionError("");
    void hubData<Meta>(key, "/meta", { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) {
        setMeta(result ?? {});
        sessionStorage.setItem(storageKey, key);
      }
    }).catch((reason: Error) => {
      if (!controller.signal.aborted) {
        setConnectionError(reason.message);
        setConnecting(false);
        setMeta(null);
        sessionStorage.removeItem(storageKey);
        setKey("");
      }
    }).finally(() => { if (!controller.signal.aborted) setConnecting(false); });
    void hubData<string[] | { items: string[] }>(key, "/departments", { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setDepartments(rows(result)); }).catch(() => {});
    return () => controller.abort();
  }, [active, key, storageKey]);

  useEffect(() => {
    if (!active || !key || !meta) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ offset: String(offset), limit: String(pageSize) });
    if (tab !== "messages") {
      params.set("scope", collection === "favorites" ? "all" : collection);
      if (query) params.set("q", query);
      if (department && collection === "community") params.set("department", department);
      if (tab === "skills" && category) params.set("category", category);
      if (tab === "skills" && collection === "favorites") params.set("favorites", "true");
    }
    setLoading(true);
    setListError("");
    void hubData<Page<Entry | Note> | (Entry | Note)[]>(key, `/${tab}?${params}`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        const items = rows(result);
        if (tab === "messages") setNotes(items as Note[]);
        else setEntries(items as Entry[]);
        const page = Array.isArray(result) ? null : result;
        setTotal(page?.total);
        setHasMore(page?.nextOffset != null || (page?.total != null ? offset + items.length < page.total : items.length === pageSize));
      }).catch((reason: Error) => {
        if (!controller.signal.aborted) setListError(reason.message);
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [active, key, meta, tab, collection, query, category, department, offset, refresh]);

  useEffect(() => {
    if (!active || !selected || tab === "messages") return;
    const controller = new AbortController();
    const base = `/${tab}/${encodeURIComponent(selected.id)}`;
    const suffix = version ? `?version=${encodeURIComponent(version)}` : "";
    setDetailLoading(true);
    setDetailError("");
    const request = { signal: controller.signal };
    void Promise.all([
      hubData<Entry>(key, base + suffix, request),
      tab === "skills" ? hubData<string>(key, base + "/file" + suffix, request) : Promise.resolve(""),
      tab === "skills" ? hubData<Variant[] | Page<Variant>>(key, base + "/versions", request) : Promise.resolve([]),
      tab === "skills" ? hubData<Archive>(key, base + "/package" + suffix, request).catch(() => null) : Promise.resolve(null),
    ]).then(([entry, markdown, versions, manifest]) => {
      if (controller.signal.aborted) return;
      setDetail({ entry: { ...selected, ...entry }, version: version || itemVersion(entry) || rows(versions)[0]?.version || "",
        variants: rows(versions), markdown: typeof markdown === "string" ? markdown : "",
        files: (manifest?.files ?? []).map((file) => typeof file === "string" ? file : file.path || file.name || "").filter(Boolean) });
    }).catch((reason: Error) => {
      if (!controller.signal.aborted) setDetailError(reason.message);
    }).finally(() => { if (!controller.signal.aborted) setDetailLoading(false); });
    return () => controller.abort();
  }, [active, key, selected, tab, version]);

  function connect(event: FormEvent) {
    event.preventDefault();
    const value = keyInput.trim();
    if (!personalKeyPattern.test(value)) { setConnectionError("请输入以 sg_ 开头的 SkillHub 个人密钥。"); return; }
    setKey(value);
    setKeyInput("");
  }

  function disconnect() {
    sessionStorage.removeItem(storageKey);
    setKey("");
    setKeyInput("");
    setMeta(null);
    setSelected(null);
    setDetail(null);
    setEntries([]);
    setNotes([]);
    setFeedback("");
    setConnecting(false);
  }

  function switchTab(next: HubTab) {
    setTab(next);
    setCollection("community");
    setSelected(null);
    setDetail(null);
    setSearch("");
    setQuery("");
    setCategory("");
    setDepartment("");
    setOffset(0);
    setEntries([]);
    setNotes([]);
    setFeedback("");
    setWriting(false);
  }

  function showEntry(entry: Entry) {
    setSelected(entry);
    setVersion("");
    setDetail({ entry, variants: [], version: itemVersion(entry), markdown: "", files: [] });
  }

  async function action(operation: () => Promise<void>, inline = false) {
    if (busyRequest.current) return;
    busyRequest.current = true;
    setBusy(true);
    if (inline) setDetailError("");
    else setFeedback("");
    try { await operation(); }
    catch (reason) { (inline ? setDetailError : setFeedback)((reason as Error).message); }
    finally { busyRequest.current = false; setBusy(false); }
  }

  function refreshList() { setRefresh((value) => value + 1); }

  async function download(use: boolean) {
    if (!detail) return;
    const { entry, version: current } = detail;
    const route = `/skills/${encodeURIComponent(entry.id)}/download${current ? `?version=${encodeURIComponent(current)}` : ""}`;
    const archive = await (await hubFetch(key, route)).blob();
    const name = filename(entry, current);
    if (use) {
      if (archive.size > 20 * 1024 * 1024) throw new Error("此技能包超过 Codex 的 20 MiB 附件上限，可直接下载。");
      onAttach(new File([archive], name, { type: "application/zip" }));
      return;
    }
    const url = URL.createObjectURL(archive);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    refreshList();
  }

  const categories = (Array.isArray(meta?.categories) ? meta.categories : Object.keys(categoryNames)).map((category) => ({
    value: typeof category === "string" ? category : category.id || category.key || "",
    label: typeof category === "string" ? categoryNames[category] || category : category.label || category.name || category.id || "",
  })).filter(({ value }) => value);
  const connectionName = personName(meta?.user);
  const canWrite = meta?.user?.scope !== "read";
  const panelName = tabs.find(({ id }) => id === tab)?.name;

  return <section className="skillhub-pane" aria-label="SkillHub">
    <div className="skillhub-content" inert={Boolean(selected && detail)}>
      <header className="skillhub-header">
        <button className="skillhub-back" type="button" onClick={onBack}><ArrowLeft size={15} />返回对话</button>
        <div className="skillhub-heading"><div><h1>SkillHub</h1><p>浏览公司共享技能和智能体，将技能包加入 Codex 对话。</p></div>
          {meta && <div className="skillhub-connection"><span><Check size={14} />{connectionName || "已连接"}{!canWrite && " · 只读"}</span>
            <button type="button" className="skillhub-text-action" onClick={disconnect}>更换密钥</button></div>}
        </div>
      </header>
      {!meta ? <div className="skillhub-connect">
        <div className="skillhub-record-icon"><KeyRound size={21} /></div>
        <h2>连接你的 SkillHub</h2>
        <p>使用个人密钥查看你的技能、收藏和公司共享内容。密钥仅保存在当前浏览器标签页。</p>
        <form onSubmit={connect}>
          <label htmlFor="skillhub-key">SkillHub API 密钥</label>
          <input id="skillhub-key" type="password" autoComplete="off" spellCheck={false} placeholder="sg_…" value={keyInput}
            onChange={(event) => setKeyInput(event.target.value)} required />
          {connectionError && <p className="skillhub-feedback" role="alert">{connectionError}</p>}
          <div><button className="skillhub-primary" type="submit" disabled={connecting}>{connecting ? "正在连接…" : "连接 SkillHub"}</button>
            <a href="http://10.2.14.138:3356/" target="_blank" rel="noreferrer">获取个人密钥</a></div>
        </form>
      </div> : <>
        <nav className="skillhub-nav" aria-label="SkillHub 功能">
          {tabs.map(({ id, name, icon: Icon }) => <button key={id} type="button" aria-current={tab === id ? "page" : undefined}
            onClick={() => switchTab(id)}><Icon size={17} strokeWidth={1.65} />{name}</button>)}
        </nav>
        <div className="skillhub-listbar">
          {tab !== "messages" ? <div className="skillhub-segments" role="group" aria-label="内容范围">
            {(["community", "mine", ...(tab === "skills" ? ["favorites"] : [])] as Collection[]).map((scope) =>
              <button type="button" key={scope} aria-pressed={scope === collection} onClick={() => {
                setCollection(scope); setDepartment(""); setOffset(0); setSelected(null); setDetail(null);
              }}>
                {scope === "community" ? "发现" : scope === "mine" ? "我的" : "收藏"}
              </button>)}
          </div> : <span className="skillhub-note-label">公司共享留言</span>}
          {tab === "skills" && collection === "mine" && <>
            <input hidden ref={upload} type="file" accept=".zip,application/zip" onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              void action(async () => {
                if (!/\.zip$/i.test(file.name) || file.size > 50 * 1024 * 1024) throw new Error("请选择不超过 50 MiB 的 ZIP 技能包。");
                const body = new FormData();
                body.append("file", file);
                await hubData(key, "/skills", { method: "POST", body });
                setOffset(0); refreshList(); setFeedback("已上传到我的技能。");
              });
            }} />
            <button className="skillhub-primary" type="button" disabled={busy || !canWrite} onClick={() => upload.current?.click()}><Upload size={16} />上传技能</button>
          </>}
          {tab === "messages" && <button className="skillhub-primary" type="button" disabled={!canWrite} onClick={() => setWriting(!writing)}><Plus size={16} />写留言</button>}
        </div>
        {tab !== "messages" && <div className="skillhub-filters">
          <label><Search size={17} strokeWidth={1.65} /><input type="search" maxLength={200} aria-label={`搜索${panelName}`} placeholder={`搜索${panelName}`} value={search} onChange={(event) => setSearch(event.target.value)} /></label>
          {tab === "skills" && <select aria-label="技能分类" value={category} onChange={(event) => { setCategory(event.target.value); setOffset(0); }}>
            <option value="">全部分类</option>{categories.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
          </select>}
          {collection === "community" && departments.length > 0 && <select aria-label="部门" value={department} onChange={(event) => { setDepartment(event.target.value); setOffset(0); }}>
            <option value="">全部部门</option>{departments.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>}
        </div>}
        {tab === "messages" && writing && <form className="skillhub-note-form" onSubmit={(event) => {
          event.preventDefault();
          void action(async () => {
            await hubData(key, "/messages", { method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ content: note.trim(), author: (connectionName || "同事").slice(0, 24) }) });
            setWriting(false); setNote(""); setOffset(0); refreshList(); setFeedback("留言已发布。");
          });
        }}>
          <textarea aria-label="留言内容" placeholder="写给公司同事的留言" maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} />
          <button type="submit" className="skillhub-primary" disabled={busy || !note.trim()}>发布留言</button>
        </form>}
        {feedback && <p className="skillhub-feedback" role="status">{feedback}</p>}
        {listError ? <div className="skillhub-empty"><p role="alert">{listError}</p><button type="button" className="skillhub-outline" onClick={refreshList}><RefreshCw size={15} />重试</button></div>
          : loading ? <div className="skillhub-empty" role="status">正在加载{panelName}…</div>
          : tab === "messages" ? notes.length ? <div className="skillhub-grid">{notes.map((item) =>
            <article className="skillhub-note" key={item.id}><p>{item.content}</p><footer>{item.author || "匿名访客"}<time>{readableDate(item.createdAt || item.created_at)}</time></footer></article>
          )}</div> : <div className="skillhub-empty">暂无留言。</div>
          : entries.length ? <div className="skillhub-grid">{entries.map((entry) =>
            <button type="button" className="skillhub-record" key={entry.id} onClick={() => showEntry(entry)}>
              <span className="skillhub-record-top"><span className="skillhub-record-icon">{tab === "skills" ? <SkillIcon category={entry.category} size={18} /> : <Bot size={18} />}</span>
                {tab === "skills" && entry.category && <span>{categoryNames[entry.category] || entry.category}</span>}</span>
              <strong>{entry.name}</strong>
              <span className="skillhub-description">{entry.summary || entry.description || "暂无说明"}</span>
              <span className="skillhub-record-meta"><span>{personName(entry.author) || entry.owner_name}</span>
                {typeof entry.downloadCount === "number" && <span title="下载次数"><ArrowDownToLine size={13} />{entry.downloadCount}</span>}
                {typeof entry.favoriteCount === "number" && <span title="收藏次数"><Heart size={13} />{entry.favoriteCount}</span>}
                {typeof entry.install_count === "number" && <span title="安装次数"><Layers3 size={13} />{entry.install_count}</span>}
              </span>
            </button>
          )}</div> : <div className="skillhub-empty"><FolderOpen size={23} strokeWidth={1.5} /><p>{query || category || department ? "没有符合条件的内容。" : "这里暂时没有内容。"}</p></div>}
        {!loading && !listError && (offset > 0 || hasMore) && <div className="skillhub-pagination">
          {total != null && <span>共 {total} 项</span>}
          <button type="button" className="skillhub-outline" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - pageSize))}>上一页</button>
          <button type="button" className="skillhub-outline" disabled={!hasMore} onClick={() => setOffset(offset + pageSize)}>下一页</button>
        </div>}
      </>}
    </div>
    {selected && detail && tab !== "messages" && <DetailSheet key={selected.id} detail={detail} kind={tab} loading={detailLoading} busy={busy} canWrite={canWrite}
      error={detailError} onClose={() => { setSelected(null); setDetail(null); setDetailError(""); }}
      onVersion={setVersion} onFavorite={() => void action(async () => {
        const current = detail.entry.isFavorite ?? detail.entry.favorited ?? detail.entry.favorite;
        await hubData(key, `/skills/${encodeURIComponent(selected.id)}/favorite`, { method: current ? "DELETE" : "PUT" });
        setDetail({ ...detail, entry: { ...detail.entry, isFavorite: !current } });
        refreshList();
      }, true)} onDownload={() => void action(() => download(false), true)} onUse={() => void action(() => download(true), true)}
      onInstall={tab === "agents" && collection === "community" ? () => void action(async () => {
        await hubData(key, `/agents/${encodeURIComponent(selected.id)}/install`, { method: "POST" });
        setSelected(null); setDetail(null); setCollection("mine"); setOffset(0); refreshList(); setFeedback("已安装到我的智能体。");
      }, true) : undefined} />}
  </section>;
}
