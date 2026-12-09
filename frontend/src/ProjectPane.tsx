import { ArrowDownToLine, ArrowLeft, Pencil, Plus, Search, UserMinus, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "./api";
import { fileSize } from "./CodexWorkspaceControls";
import ProductIcon from "./ProductIcon";
import ProjectChat from "./ProjectChat";
import ProjectPlan from "./ProjectPlan";
import { ProjectFileIcon } from "./ProjectFileIcons";
import { ProjectImagePreview, useProjectFileOpen } from "./ProjectFilePreview";
import "./project-pane.css";
import "./project-chat.css";
import "./project-plan.css";

type Status = "wait" | "doing" | "done" | "pause";
type Tab = "people" | "chat" | "output" | "plan";
type Summary = { id: string; name: string; description: string; status: Status; owner: string; updatedAt: number; progress: number;
  memberCount: number; phaseCount: number; outputCount: number; unreadChat: number; unreadMentions: number };
type Member = { id: string; name: string; username?: string | null; role: "owner" | "member" };
type DirectoryMember = { username: string; name: string; department: string; inProject: boolean };
type DirectoryPage = { items: DirectoryMember[]; offset: number; limit: number; total: number };
type Note = { target: string; user: string; author: string; text: string };
type ProjectFile = { id: string; name: string; size: number; target: string; author: string; uploader: string };
type Project = Summary & { members: Member[]; notes: Note[]; files: ProjectFile[] };
type Save = (suffix: string, method: string, body?: object | FormData) => Promise<boolean>;

const statuses = [
  { id: "doing", title: "进行中", icon: "circle-play" }, { id: "wait", title: "待开始", icon: "clock" },
  { id: "done", title: "已完成", icon: "circle-check" }, { id: "pause", title: "已暂停", icon: "circle-pause" },
] as const;
const tabs = [
  { id: "people", title: "参与人员" },
  { id: "output", title: "产物" },
  { id: "plan", title: "计划" },
  { id: "chat", title: "项目对话" },
] as const;
const projectPath = "/codex/projects";
const projectTabIcons = { people: "users", chat: "messages-square", output: "package-2", plan: "list-checks" } as const;

function StatusLabel({ status }: { status: Status }) {
  const item = statuses.find(({ id }) => id === status)!;
  return <span className="prj-status" data-status={status}><ProductIcon name={item.icon} size={15} />{item.title}</span>;
}

function ActionIcon({ tab }: { tab: Tab }) {
  return <ProductIcon name={projectTabIcons[tab]} size={19} />;
}

function ProjectFields({ project, busy, onSubmit, onCancel }: {
  project: Summary; busy: boolean; onSubmit: (data: { name: string; description: string }) => void; onCancel: () => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name")).trim();
    if (name) onSubmit({ name, description: String(data.get("description")).trim() });
  }
  return <form className="prj-editor" onSubmit={submit}>
    <label>项目名称<input name="name" required maxLength={100} autoFocus defaultValue={project.name} /></label>
    <label>项目说明<textarea name="description" rows={2} maxLength={2000} defaultValue={project.description} /></label>
    <div className="prj-actions"><button type="button" onClick={onCancel} disabled={busy}>取消</button>
      <button className="prj-primary" disabled={busy}>保存</button></div>
  </form>;
}

function ProjectCreateCard({ busy, onSubmit, onCancel }: {
  busy: boolean; onSubmit: (data: { name: string; members: { username: string }[] }) => void; onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [people, setPeople] = useState<DirectoryMember[]>([]);

  return <article className="prj-card prj-create-card" aria-label="新建项目">
    <form className="prj-card-core prj-create-form" onSubmit={(event) => {
      event.preventDefault();
      if (name.trim() && !busy) onSubmit({ name: name.trim(), members: people.map(({ username }) => ({ username })) });
    }} onKeyDown={(event) => { if (event.key === "Escape" && !busy) onCancel(); }}>
      <h2>新建项目</h2>
      <input className="prj-create-name" name="name" aria-label="项目名称" placeholder="项目名称" required
        maxLength={100} autoFocus value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
      <fieldset>
        <legend>参与人员</legend>
        {!!people.length && <ul className="prj-invitees" aria-label="已选参与人员">
          {people.map((person) => <li key={person.username}>
            <span title={person.department || person.username}>{person.name}</span>
            <button type="button" aria-label={`移除 ${person.name}`} disabled={busy}
              onClick={() => setPeople((current) => current.filter(({ username }) => username !== person.username))}><X size={13} /></button>
          </li>)}
        </ul>}
        <PeopleDirectory path={`${projectPath}/directory`} busy={busy} closeOnBlur
          chosen={people} onPick={async (person) => { setPeople((current) => [...current, person]); return true; }} />
      </fieldset>
      <div className="prj-actions">
        <button type="button" className="prj-create-cancel" disabled={busy} onClick={onCancel}>取消</button>
        <button type="submit" className="prj-primary" disabled={busy || !name.trim()}>{busy ? "创建中…" : "创建项目"}</button>
      </div>
    </form>
  </article>;
}

export default function ProjectPane({ userId, active, onBack }: { userId: string; active: boolean; onBack: () => void }) {
  const [items, setItems] = useState<Summary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [project, setProject] = useState<Project | null>(null);
  const [tab, setTab] = useState<Tab>("chat");
  const [filter, setFilter] = useState<Status>("doing");
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const createButton = useRef<HTMLButtonElement>(null);
  const revision = useRef(0);
  const selection = useRef<string | null>(null);
  selection.current = selected;

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let reading = false;
    async function refresh() {
      if (document.hidden || reading || pending.current) return;
      reading = true;
      const version = revision.current;
      try {
        if (selected) {
          const result = await api<Project>(`${projectPath}/${selected}`, { signal: controller.signal });
          if (!controller.signal.aborted && revision.current === version) setProject(result);
        } else {
          const result = await api<Summary[]>(projectPath, { signal: controller.signal });
          if (!controller.signal.aborted && revision.current === version) setItems(result);
        }
      } catch (reason) {
        if (!controller.signal.aborted && revision.current === version) {
          if (reason instanceof ApiError && (reason.status === 403 || reason.status === 404)) setProject(null);
          setError((reason as Error).message);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
        reading = false;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 25_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [active, selected]);

  async function save(path: string, method: string, body?: object | FormData) {
    if (pending.current) return false;
    pending.current = true;
    ++revision.current;
    setBusy(true);
    setError("");
    const id = selection.current;
    try {
      const result = await api<Project>(path, {
        method,
        body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
      });
      setItems((entries) => [result, ...entries.filter((entry) => entry.id !== result.id)]);
      if (selection.current === id) {
        setProject(result);
        if (!id) {
          selection.current = result.id;
          setSelected(result.id);
          setFilter(result.status);
          setCreating(false);
          setTab("chat");
        }
      }
      return true;
    } catch (reason) {
      setError((reason as Error).message);
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function open(id: string | null, section: Tab = "chat") {
    ++revision.current;
    selection.current = id;
    setSelected(id);
    setProject(null);
    setTab(section);
    setCreating(false);
    setError("");
    setLoading(true);
  }

  const query = search.trim().toLocaleLowerCase();
  const shown = items.filter((item) => item.status === filter && item.name.toLocaleLowerCase().includes(query));
  return <section className="prj-pane" aria-label="项目协同" data-view={selected ? "detail" : "board"}>
    <div className="prj-content">
      {error && <p className="prj-error" role="alert">{error}</p>}
      {selected ? <>
        <button className="prj-back" type="button" aria-label="返回所有项目" title="返回所有项目" onClick={() => open(null)}><ArrowLeft size={16} />所有项目</button>
        {project?.id === selected ? <ProjectDetail key={project.id} project={project} userId={userId} active={active}
          tab={tab} setTab={setTab} busy={busy} save={(suffix, method, body) => save(`${projectPath}/${selected}${suffix}`, method, body)}
          onFilesAdded={(files) => {
            if (selection.current !== selected) return;
            ++revision.current;
            setProject((current) => current?.id === selected ? {
              ...current, files: [...current.files.filter((file) => !files.some((added) => added.id === file.id)), ...files],
            } : current);
          }}
          onError={setError} /> : loading && <p className="prj-empty" role="status">正在加载项目…</p>}
      </> : <>
        <h1 className="prj-sr-only">项目协同</h1>
        <header className="prj-board-top">
          <button className="prj-back prj-board-back" type="button" aria-label="返回对话" title="返回对话" onClick={onBack}><ArrowLeft size={17} /></button>
          <nav className="prj-filters" aria-label="按状态筛选项目">
            {statuses.map(({ id, title }) => <button type="button" key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>{title}</button>)}
          </nav>
          <div className="prj-board-tools">
            <button type="button" className="prj-icon" aria-label="搜索项目" title="搜索项目" aria-expanded={searchOpen}
              onClick={() => { setSearchOpen(!searchOpen); if (searchOpen) setSearch(""); }}><Search size={18} /></button>
            <button ref={createButton} type="button" className="prj-icon" aria-label="新建项目" title="新建项目"
              disabled={busy} aria-expanded={creating}
              onClick={() => { setCreating(!creating); setError(""); }}><Plus size={20} /></button>
          </div>
        </header>
        {searchOpen && <div className="prj-search"><input autoFocus type="search" aria-label="搜索项目名称" placeholder="搜索项目"
          value={search} onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => {
            if (event.key === "Escape") { setSearch(""); setSearchOpen(false); }
          }} /></div>}
        <div className="prj-grid">
          {creating && <ProjectCreateCard busy={busy} onCancel={() => { setCreating(false); setError(""); createButton.current?.focus(); }}
            onSubmit={(data) => void save(projectPath, "POST", data)} />}
          {shown.map((item) => <article className="prj-card" key={item.id}>
            <div className="prj-card-core">
            <h2><button className="prj-card-name" type="button" title={item.name} onClick={() => open(item.id)}>
              {item.name}
            </button></h2>
            <StatusLabel status={item.status} />
            <div className="prj-card-links">{tabs.map(({ id, title }) =>
              <button type="button" key={id} onClick={() => open(item.id, id)} aria-label={`${item.name} · ${title}`}>
                <ActionIcon tab={id} /><span>{title}</span>
                {id === "chat" && (item.unreadMentions > 0
                  ? <small className="prj-chat-unread" aria-label={`${item.unreadMentions} 条消息提及你`}>@你</small>
                  : item.unreadChat > 0 && <i className="prj-unread" aria-label={`${item.unreadChat} 条未读消息`} />)}
              </button>)}</div>
            </div>
          </article>)}
        </div>
        {!creating && !shown.length && <div className="prj-empty prj-board-empty">
          {loading ? "正在读取项目…" : error ? "" : items.length ? "没有匹配的项目" : <><ProductIcon name="messages-square" size={28} /><strong>还没有协同项目</strong>
            <span>新建一个项目，或请项目负责人添加你的公司账号。</span></>}
        </div>}
      </>}
    </div>
  </section>;
}

function ProjectDetail({ project, userId, active, tab, setTab, busy, save, onError, onFilesAdded }: {
  project: Project; userId: string; active: boolean; tab: Tab; setTab: (tab: Tab) => void;
  busy: boolean; save: Save; onError: (text: string) => void; onFilesAdded: (files: ProjectFile[]) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [planFocus, setPlanFocus] = useState<string | null>(null);
  const { openFile, preview, closePreview } = useProjectFileOpen(onError);
  const owner = project.owner === userId;

  function files(target: string) {
    return <ProjectFiles entries={project.files.filter((file) => file.target === target)} busy={busy}
      canRemove={(file) => owner || file.uploader === userId}
      download={(file, view = false) => void openFile(`${projectPath}/${project.id}/files/${file.id}`, file.name, view)}
      upload={(selected) => {
        const data = new FormData();
        selected.forEach((file) => data.append("files", file));
        void save(`/files?target=${encodeURIComponent(target)}`, "POST", data);
      }}
      remove={(id) => { if (window.confirm("删除该项目文件？")) void save(`/files/${id}`, "DELETE"); }} />;
  }

  function notes(target: string) {
    return <ProjectNotes key={target} notes={project.notes.filter((note) => note.target === target)}
      userId={userId} busy={busy} save={(text) => save(`/note/${encodeURIComponent(target)}`, "PUT", { text })} />;
  }

  return <article className="prj-detail" data-chat={tab === "chat"} data-plan={tab === "plan"}
    data-workspace={tab === "chat" || tab === "plan"}>
    <div className="prj-detail-core">
    <header className="prj-detail-heading"><div className="prj-detail-name">
      <h1 title={project.name}>{project.name}{owner && <button className="prj-icon" type="button" aria-label="编辑项目" onClick={() => setEditing(!editing)}><Pencil size={17} /></button>}</h1>
      <div className="prj-detail-status">
        {owner ? <select aria-label="项目状态" disabled={busy} value={project.status}
          onChange={(event) => void save("", "PATCH", { status: event.target.value })}>
          {statuses.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
        </select> : <StatusLabel status={project.status} />}
      </div>
      {project.description && <p>{project.description}</p>}
    </div><nav className="prj-tabs" aria-label="项目内容">{tabs.map(({ id, title }) => <button key={id} type="button"
      aria-current={id === tab ? "page" : undefined} onClick={() => { if (id !== "plan") setPlanFocus(null); setTab(id); }}><ActionIcon tab={id} />{title}
      {id === "chat" && tab !== "chat" && (project.unreadMentions > 0
        ? <small className="prj-chat-unread" aria-label={`${project.unreadMentions} 条消息提及你`}>@你</small>
        : project.unreadChat > 0 && <i className="prj-unread" aria-label={`${project.unreadChat} 条未读消息`} />)}
    </button>)}</nav></header>
    {editing && <ProjectFields project={project} busy={busy} onCancel={() => setEditing(false)} onSubmit={(data) => {
      void save("", "PATCH", data).then((ok) => { if (ok) setEditing(false); });
    }} />}
    <section className="prj-detail-body">
    {tab === "chat" && active && <ProjectChat projectId={project.id} projectFiles={project.files} members={project.members}
      userId={userId} onOpenPlan={(item) => { setPlanFocus(item); setTab("plan"); }} />}
    {tab === "plan" && active && <ProjectPlan projectId={project.id} members={project.members} files={project.files}
      focus={planFocus} onCloseFocus={() => setPlanFocus(null)} onFilesAdded={onFilesAdded}
      openFile={(file) => void openFile(`${projectPath}/${project.id}/files/${file.id}`, file.name)} />}
    {tab === "people" && <Members projectId={project.id} members={project.members} owner={owner} busy={busy} save={save} />}
    {tab === "output" && <div className="prj-output">{files("output")}{notes("output")}</div>}
    </section>
    </div>
    {preview && <ProjectImagePreview preview={preview} onClose={closePreview} />}
  </article>;
}

function PeopleDirectory({ path, busy, chosen = [], closeOnBlur = false, onPick }: {
  path: string; busy: boolean; chosen?: DirectoryMember[]; closeOnBlur?: boolean;
  onPick: (person: DirectoryMember) => Promise<boolean>;
}) {
  const [query, setQuery] = useState("");
  const [focused, setFocused] = useState(!closeOnBlur);
  const [page, setPage] = useState<DirectoryPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [message, setMessage] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const keyword = query.trim();
  useEffect(() => {
    if (!keyword || !focused) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: keyword, offset: String(offset) });
        const next = await api<DirectoryPage>(`${path}?${params}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setPage(next);
        setMessage(next.items.length ? "" : "没有找到匹配的同事。");
      } catch (error) {
        if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "公司通讯录暂不可用");
      }
    }, 250);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [path, query, focused, offset]);

  function search(value: string, next = 0) {
    setQuery(value);
    setOffset(next);
    setPage(null);
    setMessage(value.trim() ? "搜索中…" : "");
  }

  return <div className="prj-people-search" onFocus={() => setFocused(true)} onBlur={(event) => {
    if (closeOnBlur && !event.currentTarget.contains(event.relatedTarget)) setFocused(false);
  }} onKeyDown={(event) => {
    if (closeOnBlur && event.key === "Escape" && keyword) {
      event.stopPropagation();
      search("");
      input.current?.focus();
    }
  }}>
    <input ref={input} aria-label="输入姓名" placeholder="输入姓名" autoFocus={!closeOnBlur} maxLength={100}
      value={query} disabled={busy} onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
      onChange={(event) => search(event.target.value)} />
    {focused && keyword && <div className="prj-people-hits">
      <div className="prj-people-options" key={offset}>
        {message && <p role="status" className="prj-people-hint">{message}</p>}
        {page?.items.map((person) => {
          const picked = chosen.some(({ username }) => username === person.username);
          return <button key={person.username} type="button" className="prj-people-hit"
            disabled={busy || person.inProject || picked} onClick={async () => {
              if (await onPick(person) && closeOnBlur) {
                search("");
                input.current?.focus();
              }
            }}>
            <span className="prj-people-hit-copy"><strong>{person.name}</strong>
              <small>{[person.department || "部门未登记", person.username !== person.name && person.username].filter(Boolean).join(" · ")}</small>
            </span>
            {(person.inProject || picked) && <small>{picked ? "已选择" : "已加入"}</small>}
          </button>;
        })}
      </div>
      {page && page.total > 0 && <div className="prj-people-pages">
        <span>共 {page.total} 人</span>
        {page.total > page.limit && <div>
          <button type="button" disabled={busy || offset === 0} onClick={() => {
            input.current?.focus();
            search(query, Math.max(0, offset - page.limit));
          }}>上一页</button>
          <button type="button" disabled={busy || offset + page.limit >= page.total} onClick={() => {
            input.current?.focus();
            search(query, offset + page.limit);
          }}>下一页</button>
        </div>}
      </div>}
    </div>}
  </div>;
}

function Members({ projectId, members, owner, busy, save }: { projectId: string; members: Member[]; owner: boolean; busy: boolean; save: Save }) {
  const [open, setOpen] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const addArea = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !addArea.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  function closeSearch() {
    setOpen(false);
    addButton.current?.focus();
  }

  return <section className="prj-members" aria-label="参与人员">
    <header className="prj-section-header">
      <h2>参与人员 <small>{members.length} 人</small></h2>
      {owner && <div ref={addArea} className="prj-member-add" onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }} onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          closeSearch();
        }
      }}>
        <button ref={addButton} type="button" className="prj-section-action"
          aria-expanded={open} disabled={busy} onClick={() => setOpen((current) => !current)}>
          <ProductIcon name="plus" size={16} />添加成员
        </button>
        {open && <div className="prj-member-popover"><PeopleDirectory path={`${projectPath}/${projectId}/directory`} busy={busy} onPick={async (person) => {
          const added = await save("/members", "POST", { username: person.username });
          if (added) closeSearch();
          return added;
        }} /></div>}
      </div>}
    </header>
    <ul className="prj-list">{members.map((person) => <li key={person.id} className="prj-row">
      <span className="prj-avatar" aria-hidden="true">{Array.from(person.name)[0]?.toUpperCase()}</span>
      <div className="prj-row-copy"><strong>{person.name}</strong>
        {person.username && person.username !== person.name && <small>{person.username}</small>}
      </div>
      {person.role === "owner" ? <span className="prj-owner-label">项目负责人</span>
        : owner && <button className="prj-icon prj-row-action" type="button" title="移除成员" aria-label={`移除成员 ${person.name}`}
          disabled={busy} onClick={() => { if (window.confirm(`从项目移除 ${person.name}？`)) void save(`/members/${person.id}`, "DELETE"); }}>
          <UserMinus size={16} /></button>}
    </li>)}</ul>
  </section>;
}

function ProjectNotes({ notes, userId, busy, save }: {
  notes: Note[]; userId: string; busy: boolean; save: (text: string) => Promise<boolean>;
}) {
  const existing = notes.find((note) => note.user === userId)?.text ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? existing;
  return <section className="prj-output-notes" aria-label="记录">
    <header className="prj-section-header"><h2>记录</h2></header>
    <form className="prj-note-form" onSubmit={(event) => { event.preventDefault(); void save(value).then((ok) => { if (ok) setDraft(null); }); }}>
      <textarea aria-label="我的记录" placeholder="写下你的记录" rows={3} maxLength={4000} value={value} onChange={(event) => setDraft(event.target.value)} />
      <button className="prj-primary" disabled={busy || value.trim() === existing}>保存记录</button>
    </form>
    {notes.filter((note) => note.user !== userId).map((note) => <article className="prj-note" key={note.user}><strong>{note.author}</strong><p>{note.text}</p></article>)}
  </section>;
}

function ProjectFiles({ entries, busy, upload, remove, download, canRemove }: {
  entries: ProjectFile[]; busy: boolean; upload?: (files: File[]) => void; remove: (id: string) => void;
  download: (file: ProjectFile, view?: boolean) => void; canRemove: (file: ProjectFile) => boolean;
}) {
  return <section className="prj-output-files" aria-label="产物文件">
    <header className="prj-section-header"><h2>文件 <small>{entries.length} 个</small></h2>
      {upload && <label className="prj-upload prj-section-action"><ProductIcon name="upload" size={16} />上传文件<input
      aria-label="上传文件" type="file" multiple disabled={busy} onChange={(event) => {
        const files = Array.from(event.target.files ?? []);
        if (files.length) upload(files);
        event.target.value = "";
      }} /></label>}
    </header>
    {entries.length ? <ul className="prj-list">{entries.map((file) => <li className="prj-row prj-file" key={file.id}>
      <button className="prj-file-name" type="button" title={file.name} onClick={() => download(file, true)}>
        <span className="prj-file-mark"><ProjectFileIcon name={file.name} /></span>
        <span className="prj-row-copy"><strong>{file.name}</strong><small>{fileSize(file.size)} · {file.author}</small></span>
      </button>
      <button className="prj-icon prj-row-action" type="button" title="下载" aria-label={`下载 ${file.name}`} onClick={() => download(file)}><ArrowDownToLine size={16} /></button>
      {canRemove(file) && <button className="prj-icon prj-row-action" type="button" title="删除" aria-label={`删除 ${file.name}`} disabled={busy} onClick={() => remove(file.id)}>
        <ProductIcon name="x" size={15} /></button>}
    </li>)}</ul> : <div className="prj-files-empty"><ProductIcon name="package-2" size={21} /><span>还没有文件</span></div>}
  </section>;
}
