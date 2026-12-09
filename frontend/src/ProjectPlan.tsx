import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { api, ApiError } from "./api";
import ProductIcon from "./ProductIcon";
import { ProjectFileIcon } from "./ProjectFileIcons";

const statuses = [
  { id: "wait", label: "待开始", icon: "circle-dashed" }, { id: "doing", label: "进行中", icon: "circle-play" },
  { id: "pause", label: "已暂停", icon: "circle-pause" }, { id: "done", label: "已完成", icon: "circle-check" },
] as const;
const priorities = [
  { id: "urgent", label: "紧急" }, { id: "high", label: "高" },
  { id: "medium", label: "中" }, { id: "low", label: "低" },
] as const;
type Status = (typeof statuses)[number]["id"];
type Priority = (typeof priorities)[number]["id"];
type Person = { id: string; name: string };
export type PlanFile = { id: string; name: string; target: string; size: number; author: string; uploader: string };
type PlanItem = {
  id: string; title: string; description: string; status: Status; priority: Priority | null; assignees: string[]; parentId: string | null;
  start: string | null; due: string | null; tags: string[]; files: string[]; updatedAt: number; revision: number;
  canEdit: boolean; canMove: boolean; createdAt: number; createdByBot: boolean;
};
type QuickFields = Pick<PlanItem, "title" | "description" | "status" | "assignees" | "priority" | "start" | "due" | "tags" | "files">;
type PlanComment = { id: string; author: string; byBot: boolean; text: string; createdAt: number };
type PlanDetail = PlanItem & {
  creatorName: string;
  children: Pick<PlanItem, "id" | "title" | "status">[];
  comments: PlanComment[];
  activity: { revision: number; author: string; byBot: boolean; changes: Record<string, [unknown, unknown]>; createdAt: number }[];
};
const day = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeZone: "Asia/Shanghai" });

function State({ status }: { status: Status }) {
  const state = statuses.find(({ id }) => id === status)!;
  return <span className="prj-plan-state" data-status={status}><ProductIcon name={state.icon} size={15} />{state.label}</span>;
}

function PriorityLabel({ priority }: { priority: PlanItem["priority"] }) {
  const entry = priorities.find(({ id }) => id === priority);
  return entry ? <span className="prj-plan-priority" data-priority={entry.id}>{entry.label}</span> : null;
}

const statusChoices = statuses.map(({ id, label }) => ({ value: id, label, display: <State status={id} /> }));
const priorityChoices = priorities.map(({ id, label }) => ({ value: id, label, display: <PriorityLabel priority={id} /> }));
const editablePriorities = [{ value: "" as const, label: "空" }, ...priorityChoices];
const deadlineChoices = [
  { value: "", label: "所有截止日期" }, { value: "week", label: "未来 7 天" },
  { value: "overdue", label: "已逾期" }, { value: "none", label: "无截止日期" },
];

let nextPlanPopup = 0;

function usePlanPopup(open: boolean, trigger: RefObject<HTMLButtonElement | null>, panel: RefObject<HTMLDivElement | null>, initialFocus?: string) {
  useLayoutEffect(() => {
    const popup = panel.current;
    const button = trigger.current;
    if (!open || !popup || !button) return;
    function position() {
      if (!popup || !button) return;
      const anchor = button.getBoundingClientRect();
      const { width, height } = popup.getBoundingClientRect();
      const below = anchor.bottom + 5;
      const top = below + height <= window.innerHeight - 8 ? below : anchor.top - height - 5;
      popup.style.top = `${Math.max(8, top)}px`;
      popup.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8))}px`;
    }
    popup.showPopover();
    position();
    if (initialFocus) popup.querySelector<HTMLElement>(initialFocus)?.focus({ preventScroll: true });
    const resize = new ResizeObserver(position);
    resize.observe(popup);
    document.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    return () => { resize.disconnect(); document.removeEventListener("scroll", position, true); window.removeEventListener("resize", position); };
  }, [open, trigger, panel, initialFocus]);
}

function PlanSelect<Value extends string>({ label, value, options, className, disabled, display, onChange }: {
  label: string; value: Value; options: readonly { value: Value; label: string; display?: ReactNode }[];
  className: string; disabled?: boolean; display?: ReactNode; onChange: (value: Value) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [id] = useState(() => `prj-plan-select-${++nextPlanPopup}`);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const current = options.find((option) => option.value === value);
  usePlanPopup(open, trigger, panel);
  useLayoutEffect(() => {
    panel.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  function show() {
    setActive(Math.max(0, options.findIndex((option) => option.value === value)));
    setOpen(true);
  }

  function close() {
    panel.current?.hidePopover();
    setOpen(false);
  }

  function choose(option: Value) {
    close();
    if (option !== value) onChange(option);
  }

  return <>
    <button type="button" ref={trigger} className={className} disabled={disabled} role="combobox" aria-label={label}
      aria-expanded={open} aria-controls={open ? id : undefined} aria-activedescendant={open ? `${id}-${active}` : undefined}
      data-editable={className === "prj-plan-choice" || undefined} popoverTarget={open ? id : undefined}
      onClick={(event) => { event.preventDefault(); if (open) close(); else show(); }}
      onBlur={close} onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          if (!open) show();
          else setActive((index) => Math.max(0, Math.min(options.length - 1, index + (event.key === "ArrowDown" ? 1 : -1))));
        } else if (open && (event.key === "Home" || event.key === "End")) {
          event.preventDefault();
          setActive(event.key === "Home" ? 0 : options.length - 1);
        } else if (open && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          choose(options[active].value);
        } else if (open && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}>
      {display === undefined ? current?.display ?? <span className="prj-plan-choice-text">{current?.label}</span> : display}
      <ProductIcon name="chevron-down" size={12} />
    </button>
    {open && <div id={id} ref={panel} popover="auto" className="prj-plan-popup prj-plan-select-menu" role="listbox" aria-label={label}
      onToggle={(event) => { if (event.newState === "closed") setOpen(false); }}>
      {options.map((option, index) => <div key={option.value} id={`${id}-${index}`} className="prj-plan-select-option" role="option"
        aria-selected={option.value === value} data-active={index === active} onPointerDown={(event) => event.preventDefault()}
        onClick={() => choose(option.value)}>
        {option.display ?? <span>{option.label}</span>}{option.value === value && <ProductIcon name="circle-check" size={14} />}
      </div>)}
    </div>}
  </>;
}

function Assignees({ names, empty = "未分派" }: { names: string[]; empty?: string }) {
  return names.length ? <span className="prj-plan-assignees" title={names.join("、")}>
    {names.map((name, index) => <span className="prj-plan-assignee" key={index}><span aria-hidden="true">{Array.from(name)[0]}</span>{name}</span>)}
  </span> : <span className="prj-plan-muted">{empty}</span>;
}

function AssigneePicker({ ids, members, label, empty, compact, disabled, onChange }: {
  ids: string[]; members: Person[]; label: string; empty?: string; compact?: boolean; disabled?: boolean;
  onChange: (ids: string[]) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [id] = useState(() => `prj-plan-assignees-${++nextPlanPopup}`);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState(ids);
  const [query, setQuery] = useState("");
  const former = ids.filter((id) => !members.some((member) => member.id === id));
  const options = [...members, ...former.map((id) => ({ id, name: "已退出项目" }))]
    .filter(({ name }) => name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));

  usePlanPopup(expanded, trigger, panel, "input");

  return <>
    <button ref={trigger} type="button" className={compact ? "prj-plan-cell-button prj-plan-people-trigger" : "prj-plan-people-trigger"}
      data-editable={compact || undefined} disabled={disabled} aria-label={label} aria-expanded={expanded} aria-controls={expanded ? id : undefined}
      popoverTarget={expanded ? id : undefined} onClick={(event) => {
        event.preventDefault();
        if (expanded) { panel.current?.hidePopover(); return; }
        setDraft(ids); setQuery(""); setExpanded(true);
      }}><Assignees names={ids.map((id) => members.find((member) => id === member.id)?.name ?? "已退出项目")} empty={empty} />
      <ProductIcon name="chevron-down" size={12} /></button>
    {expanded && <div ref={panel} id={id} popover="auto" className="prj-plan-popup prj-plan-people-menu" aria-label="选择处理人"
      onToggle={(event) => { if (event.newState === "closed") setExpanded(false); }}>
      <input type="search" aria-label="搜索项目成员" placeholder="搜索项目成员" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="prj-plan-people-options">
        {options.map(({ id, name }) => <label key={id}>
          <input type="checkbox" checked={draft.includes(id)} disabled={former.includes(id) && !draft.includes(id)}
            onChange={(event) => setDraft(event.target.checked ? [...draft, id] : draft.filter((member) => member !== id))} />
          <Assignees names={[name]} />
        </label>)}
        {!options.length && <span className="prj-plan-muted">没有匹配的项目成员</span>}
      </div>
      <footer><span>{draft.length ? `已选 ${draft.length} 人` : "未分派"}</span>
        <button type="button" className="prj-primary" onClick={() => { onChange(draft); panel.current?.hidePopover(); trigger.current?.focus({ preventScroll: true }); }}>确定</button></footer>
    </div>}
  </>;
}

function parseTags(value: string) {
  return value.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
}

function PlanTagsEditor({ tags, compact, disabled, onChange }: {
  tags: string[]; compact?: boolean; disabled?: boolean; onChange: (tags: string[]) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [id] = useState(() => "prj-plan-tags-" + ++nextPlanPopup);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  usePlanPopup(open, trigger, panel, "textarea");

  function save() {
    const next = [...new Set(parseTags(draft))];
    if (next.length > 8 || next.some((tag) => tag.length > 30)) {
      setError("最多添加 8 个标签，每个标签最多 30 字");
      return;
    }
    panel.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
    onChange(next);
  }

  const content = compact ? (tags.length ? "标签 " + tags.length : "标签")
    : tags.length ? <span className="prj-plan-tags">{tags.map((tag) => <span key={tag}>{tag}</span>)}</span>
      : <span className="prj-plan-muted">未设置</span>;
  return <>
    <button ref={trigger} type="button" className="prj-plan-tag-trigger" aria-label="编辑标签" disabled={disabled}
      aria-expanded={open} aria-controls={open ? id : undefined} popoverTarget={open ? id : undefined}
      onClick={(event) => {
        event.preventDefault();
        if (open) { panel.current?.hidePopover(); return; }
        setDraft(tags.join("，")); setError(""); setOpen(true);
      }}>{content}</button>
    {open && <div ref={panel} id={id} popover="auto" className="prj-plan-popup prj-plan-tag-menu" role="group" aria-label="标签"
      onToggle={(event) => { if (event.newState === "closed") setOpen(false); }}>
      <label>标签<textarea rows={3} maxLength={248} placeholder="多个标签用逗号分隔" value={draft}
        onChange={(event) => { setDraft(event.target.value); setError(""); }} /></label>
      {error && <p className="prj-plan-error" role="alert">{error}</p>}
      <footer><button type="button" className="prj-primary" onClick={save}>确定</button></footer>
    </div>}
  </>;
}

const titleColumn = { id: "title", label: "标题" } as const;
const optionalColumns = [
  { id: "status", label: "状态" }, { id: "assignee", label: "处理人" },
  { id: "priority", label: "优先级" }, { id: "tags", label: "标签" },
  { id: "files", label: "附件" }, { id: "start", label: "开始日期" }, { id: "due", label: "截止日期" },
] as const;
type Column = typeof titleColumn | (typeof optionalColumns)[number];
type OptionalColumn = (typeof optionalColumns)[number]["id"];
const defaultColumns: OptionalColumn[] = ["status", "assignee", "priority", "tags"];
type PlanView = { columns: OptionalColumn[] };
type CellKey = Column["id"];
type TextCell = Extract<CellKey, "title" | "tags" | "start" | "due">;
type MenuTarget = { id: string; field: CellKey | null; x: number; y: number; anchor: HTMLElement };

function cellText(item: PlanItem, field: CellKey, assigneeName?: string, files?: Map<string, PlanFile>) {
  switch (field) {
    case "status": return statuses.find(({ id }) => id === item.status)?.label ?? "";
    case "assignee": return assigneeName ?? "";
    case "priority": return priorities.find(({ id }) => id === item.priority)?.label ?? "";
    case "tags": return item.tags.join("，");
    case "files": return item.files.flatMap((id) => files?.get(id)?.name ?? []).join("，");
    default: return item[field] ?? "";
  }
}

function PlanRow({ item, number, members, assigneeNames, columns, files, openAttachments, openDetail, selected, editOnOpen, menuTarget, openMenu, save, report }: {
  item: PlanItem; number: number; members: Person[]; assigneeNames: string[];
  columns: Column[]; files: Map<string, PlanFile>; openAttachments: () => void; openDetail: () => void;
  selected: boolean; editOnOpen: boolean; menuTarget: MenuTarget | null; openMenu: (target: MenuTarget) => void;
  save: (item: PlanItem, fields: Partial<QuickFields>) => Promise<PlanItem | null>; report: (message: string) => void;
}) {
  const initialField = editOnOpen && item.canEdit ? "title" : null;
  const [editor, setEditor] = useState<{ field: TextCell; snapshot: PlanItem } | null>(initialField ? { field: initialField, snapshot: item } : null);
  const [busy, setBusy] = useState(false);
  const saves = useRef<Promise<PlanItem | null> | null>(null);
  const lastSaved = useRef<PlanItem | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const row = useRef<HTMLTableRowElement>(null);
  const cancelled = useRef(false);
  const restoreCell = useRef<TextCell | null>(null);
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(0);

  useLayoutEffect(() => {
    if (editor) input.current?.focus({ preventScroll: true });
    else if (restoreCell.current) row.current?.querySelector<HTMLElement>(`[data-field="${restoreCell.current}"] button`)?.focus({ preventScroll: true });
    restoreCell.current = null;
  }, [editor]);
  useEffect(() => () => { if (press.current) window.clearTimeout(press.current.timer); }, []);

  function stopPress() {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  }

  async function apply(snapshot: PlanItem, changes: Partial<QuickFields>) {
    setBusy(true);
    const preceding = saves.current;
    const operation = (async () => {
      if (preceding && !await preceding) return null;
      const latest = lastSaved.current;
      const base = latest && latest.revision > snapshot.revision ? latest : snapshot;
      if (!Object.keys(changes).some((key) => JSON.stringify(changes[key as keyof QuickFields]) !== JSON.stringify(base[key as keyof QuickFields]))) return base;
      const result = await save(base, changes);
      if (result) lastSaved.current = result;
      return result;
    })();
    saves.current = operation;
    await operation;
    if (saves.current === operation) { saves.current = null; setBusy(false); }
  }

  function begin(field: TextCell) {
    cancelled.current = false;
    setEditor({ field, snapshot: item });
  }

  function finish(value: string, restoreFocus = false) {
    if (!editor || cancelled.current) return;
    const { field, snapshot } = editor;
    cancelled.current = true;
    if (restoreFocus) restoreCell.current = field;
    setEditor(null);
    const clean = value.trim();
    if (field === "title" && !clean) { report("请输入待办标题"); return; }
    const tags = field === "tags" ? parseTags(clean) : [];
    if (tags.length > 8 || tags.some((tag) => tag.length > 30)) { report("最多添加 8 个标签，每个标签最多 30 字"); return; }
    if (field === "tags") void apply(snapshot, { tags });
    else if (field === "title") void apply(snapshot, { title: clean });
    else void apply(snapshot, { [field]: clean || null });
  }

  useEffect(() => {
    if (!editor) return;
    function outside(event: PointerEvent) {
      const current = input.current;
      if (current && event.target instanceof Node && !current.contains(event.target)) finish(current.value);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [editor]);

  function showMenu(field: CellKey | null, x: number, y: number, anchor: HTMLElement) {
    stopPress();
    openMenu({ id: item.id, field, x, y, anchor: anchor.querySelector<HTMLElement>("button,select,input") ?? anchor });
  }

  function contextProps(field: CellKey | null) {
    return {
      onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
        event.preventDefault();
        showMenu(field, event.clientX, event.clientY, event.currentTarget);
      },
      onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        const bounds = event.currentTarget.getBoundingClientRect();
        showMenu(field, bounds.left + 10, bounds.bottom, event.currentTarget);
      },
      onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
        if (event.pointerType !== "touch") return;
        stopPress();
        const { clientX: x, clientY: y, currentTarget: anchor } = event;
        press.current = { x, y, timer: window.setTimeout(() => {
          suppressClick.current = Date.now() + 750;
          showMenu(field, x, y, anchor);
        }, 525) };
      },
      onPointerMove: (event: React.PointerEvent<HTMLElement>) => {
        if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) stopPress();
      },
      onPointerLeave: stopPress, onPointerUp: stopPress, onPointerCancel: stopPress,
      onClickCapture: (event: React.MouseEvent<HTMLElement>) => {
        if (Date.now() < suppressClick.current) { event.preventDefault(); event.stopPropagation(); }
      },
    };
  }

  function cellContent(field: CellKey, label: string) {
    const text = cellText(item, field, assigneeNames.join("、"), files);
    if (field === "files") {
      const count = item.files.filter((id) => files.has(id)).length;
      return (count || item.canEdit) ? <button type="button" className="prj-plan-cell-button prj-plan-attachment-cell" data-editable="true"
        title={text || undefined} aria-label={`${item.title} · 附件`} onClick={openAttachments}>
        {count ? <><ProductIcon name="paperclip" size={14} />{count} 个附件</> : <span className="prj-plan-empty-attachment"><ProductIcon name="paperclip" size={14} /></span>}
      </button> : null;
    }
    if (field === "assignee") return item.canEdit
      ? <AssigneePicker ids={item.assignees} members={members} label={`${item.title} · ${label}`} compact onChange={(assignees) => void apply(item, { assignees })} />
      : <span className="prj-plan-cell-static"><Assignees names={assigneeNames} /></span>;

    if (field === "status" || field === "priority") {
      const display = field === "status" ? <State status={item.status} /> : <PriorityLabel priority={item.priority} />;
      const editable = field === "status" ? item.canMove : item.canEdit;
      if (!editable) return display;
      return field === "status" ? <PlanSelect label={`${item.title} · ${label}`} value={item.status} className="prj-plan-choice"
        options={statusChoices} onChange={(status) => void apply(item, { status })} />
        : <PlanSelect label={`${item.title} · ${label}`} value={item.priority ?? ""} className="prj-plan-choice"
          display={display} options={editablePriorities} onChange={(value) => void apply(item, { priority: value || null })} />;
    }

    if (editor?.field === field) return <input ref={input} className="prj-plan-cell-input" aria-label={label} name={field}
      type={field === "due" || field === "start" ? "date" : "text"} maxLength={field === "title" ? 160 : field === "tags" ? 248 : undefined}
      defaultValue={cellText(editor.snapshot, field)} onBlur={(event) => finish(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          cancelled.current = true;
          restoreCell.current = field;
          setEditor(null);
        } else if (event.key === "Enter") {
          event.preventDefault();
          finish(event.currentTarget.value, true);
        }
      }} />;
    const content = field === "tags" ? <span className="prj-plan-tags">{item.tags.map((tag) => <span key={tag}>{tag}</span>)}</span> : text;
    return item.canEdit ? <button type="button" className="prj-plan-cell-button" data-editable="true" title={text || undefined}
      aria-label={`${item.title} · ${label}`} onClick={() => begin(field)}>{content}</button>
      : field === "title" ? <button type="button" className="prj-plan-cell-button" title={text} onClick={openDetail}>{content}</button>
      : <span className="prj-plan-cell-static" title={text || undefined}>{content}</span>;
  }

  return <tr ref={row} id={`prj-plan-item-${item.id}`} tabIndex={-1} data-selected={selected || menuTarget?.id === item.id} aria-busy={busy}>
    <td className="prj-plan-row-index" {...contextProps(null)}>
      <button type="button" aria-label={`${item.title}的操作`} title="待办操作" onClick={(event) => {
        const bounds = event.currentTarget.getBoundingClientRect();
        showMenu(null, bounds.left, bounds.bottom, event.currentTarget);
      }}>{number}</button>
    </td>
    {columns.map(({ id, label }) => {
      const Cell = id === "title" ? "th" : "td";
      return <Cell key={id} scope={id === "title" ? "row" : undefined} data-field={id} data-editing={editor?.field === id}
        data-menu-target={menuTarget?.id === item.id && menuTarget.field === id ? true : undefined} {...contextProps(id)}>
        {cellContent(id, label)}
        {id === "title" && <button type="button" className="prj-plan-detail-trigger" title="查看详情" aria-label={`${item.title} · 查看详情`}
          onPointerDown={(event) => event.preventDefault()} onClick={() => {
            if (editor?.field === "title" && input.current) finish(input.current.value);
            openDetail();
          }}><ProductIcon name="expand" size={13} /></button>}
      </Cell>;
    })}
    <td aria-hidden="true" className="prj-plan-column-spacer" />
  </tr>;
}

async function copyPlanText(text: string) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return; } catch { /* Fall back on HTTP deployments. */ }
  }
  const copy = document.createElement("textarea");
  copy.value = text;
  copy.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.append(copy);
  try {
    copy.focus({ preventScroll: true });
    copy.select();
    if (!document.execCommand("copy")) throw new Error("复制失败，请重试");
  } finally { copy.remove(); }
}

function PlanContextMenu({ target, item, copyText, close, duplicate, archive }: {
  target: MenuTarget; item: PlanItem; copyText: string; close: (restore?: boolean) => void;
  duplicate: () => Promise<void>; archive: () => Promise<boolean>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    if (typeof menu.showPopover === "function" && !menu.matches(":popover-open")) menu.showPopover();
    const bounds = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(target.x, window.innerWidth - bounds.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(target.y, window.innerHeight - bounds.height - 8))}px`;
    menu.querySelector("button")?.focus({ preventScroll: true });
  }, [target, confirm]);

  useEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !ref.current?.contains(event.target)) close(false);
    }
    function scroll(event: Event) {
      if (!(event.target instanceof Node) || !ref.current?.contains(event.target)) close(false);
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", scroll);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", scroll);
    };
  }, [close]);

  return <div ref={ref} popover="manual" className="prj-plan-context" role="menu" aria-label={`${item.title}的操作`} onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    }
    if (event.key === "Tab") close(false);
  }}>
    {confirm ? <>
      <p>{item.title}</p>
      <button type="button" role="menuitem" className="prj-plan-remove" disabled={busy} onClick={() => {
        setBusy(true);
        void archive().then((removed) => { if (removed) close(false); else { setBusy(false); close(); } });
      }}>确认移除</button>
      <button type="button" role="menuitem" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
    </> : <>
      <button type="button" role="menuitem" onClick={() => void copyPlanText(copyText).then(() => close()).catch((reason: Error) => setError(reason.message))}>
        {target.field ? "复制单元格" : "复制本行"}
      </button>
      <button type="button" role="menuitem" disabled={busy} onClick={() => {
        setBusy(true);
        void duplicate().then(() => close()).catch((reason: Error) => { setBusy(false); setError(reason.message); });
      }}>创建副本</button>
      {item.canEdit && <button type="button" role="menuitem" className="prj-plan-remove" disabled={busy} onClick={() => setConfirm(true)}>移除待办</button>}
    </>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function PlanColumnsMenu({ anchor, columns, saving, error, close, toggle }: {
  anchor: HTMLButtonElement; columns: OptionalColumn[]; saving: boolean; error: string;
  close: () => void; toggle: (id: OptionalColumn) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = menu.current;
    if (!panel) return;
    panel.showPopover?.();
    function position() {
      if (!panel) return;
      const box = anchor.getBoundingClientRect();
      const panelBox = panel.getBoundingClientRect();
      panel.style.left = `${Math.max(8, Math.min(box.right - panelBox.width, window.innerWidth - panelBox.width - 8))}px`;
      panel.style.top = `${Math.max(8, Math.min(box.bottom + 6, window.innerHeight - panelBox.height - 8))}px`;
    }
    position();
    panel.querySelector<HTMLElement>('[aria-pressed]')?.focus({ preventScroll: true });
    document.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    return () => {
      document.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
    };
  }, [anchor]);
  useEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target) && !anchor.contains(event.target)) close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") { event.preventDefault(); close(); anchor.focus({ preventScroll: true }); }
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [anchor, close]);
  return <div className="prj-plan-popup prj-plan-column-menu" id="prj-plan-column-menu" ref={menu} popover="manual" role="group" aria-label="字段显示" aria-busy={saving}>
    <header><strong>字段显示</strong><button type="button" aria-label="关闭字段显示" title="关闭" onClick={() => { close(); anchor.focus({ preventScroll: true }); }}><ProductIcon name="x" size={15} /></button></header>
    {optionalColumns.map(({ id, label }) => {
      const visible = columns.includes(id);
      return <button key={id} type="button" className="prj-plan-column-option" aria-pressed={visible} aria-disabled={saving}
        onClick={() => toggle(id)}><span>{label}</span><ProductIcon name={visible ? "eye" : "eye-off"} size={15} /></button>;
    })}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export default function ProjectPlan({ projectId, members, files, focus, onCloseFocus, openFile, onFilesAdded }: {
  projectId: string; members: Person[]; files: PlanFile[]; focus: string | null;
  onCloseFocus: () => void; openFile: (file: PlanFile) => void; onFilesAdded: (files: PlanFile[]) => void;
}) {
  const path = `/codex/projects/${projectId}/plan`;
  const [items, setItems] = useState<PlanItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [view, setView] = useState<"table" | "board">("table");
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [assignee, setAssignee] = useState("");
  const [priority, setPriority] = useState("");
  const [deadline, setDeadline] = useState("");
  const [creating, setCreating] = useState<Status | null>(null);
  const [subtaskParent, setSubtaskParent] = useState<PlanItem | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState<string | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [menuTarget, setMenuTarget] = useState<MenuTarget | null>(null);
  const [shownColumns, setShownColumns] = useState<OptionalColumn[]>(defaultColumns);
  const [loadingColumns, setLoadingColumns] = useState(true);
  const [columnAnchor, setColumnAnchor] = useState<HTMLButtonElement | null>(null);
  const [savingColumns, setSavingColumns] = useState(false);
  const [columnError, setColumnError] = useState("");
  const [attachmentItem, setAttachmentItem] = useState<PlanItem | null>(null);
  const [error, setError] = useState("");
  const version = useRef(0);
  const dragged = useRef<PlanItem | null>(null);
  const [dropStatus, setDropStatus] = useState<Status | null>(null);
  const filterRoot = useRef<HTMLDivElement>(null);
  const filterTrigger = useRef<HTMLButtonElement>(null);
  const searchRoot = useRef<HTMLDivElement>(null);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (searchOpen) searchInput.current?.focus({ preventScroll: true });
  }, [searchOpen]);

  useEffect(() => {
    const controller = new AbortController();
    void api<PlanView>(`${path}/view`, { signal: controller.signal }).then(({ columns }) => {
      if (!controller.signal.aborted) setShownColumns(columns);
    }).catch((reason: Error) => { if (!controller.signal.aborted) setColumnError(reason.message); })
      .finally(() => { if (!controller.signal.aborted) setLoadingColumns(false); });
    return () => controller.abort();
  }, [path]);

  useLayoutEffect(() => {
    if (!loaded || !focus) return;
    const row = document.getElementById(`prj-plan-item-${focus}`);
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
    row?.focus({ preventScroll: true });
  }, [focus, loaded]);

  useLayoutEffect(() => {
    if (editTarget && view === "table") document.getElementById(`prj-plan-item-${editTarget}`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [editTarget, view]);

  useEffect(() => {
    if (!filterOpen) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !filterRoot.current?.contains(event.target)) setFilterOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setFilterOpen(false);
      if (filterRoot.current?.contains(document.activeElement)) filterTrigger.current?.focus();
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [filterOpen]);

  useEffect(() => {
    if (!searchOpen || query) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !searchRoot.current?.contains(event.target)) setSearchOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [searchOpen, query]);

  function closeSearch() {
    setSearchOpen(false);
    setQuery("");
    searchTrigger.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    const controller = new AbortController();
    let reading = false;
    async function refresh() {
      if (document.hidden || reading) return;
      reading = true;
      const snapshot = version.current;
      try {
        const result = await api<PlanItem[]>(path, { signal: controller.signal });
        if (!controller.signal.aborted && snapshot === version.current) {
          setItems((current) => {
            const next = new Map(result.map((entry) => [entry.id, entry]));
            const previous = current.flatMap(({ id }) => {
              const entry = next.get(id);
              next.delete(id);
              return entry ? [entry] : [];
            });
            return [...next.values(), ...previous];
          });
          setLoaded(true);
        }
      } catch (reason) {
        if (!controller.signal.aborted && snapshot === version.current) {
          if (reason instanceof ApiError && [403, 404].includes(reason.status)) setItems([]);
          setError((reason as Error).message);
        }
      } finally { reading = false; }
    }
    void refresh();
    const interval = window.setInterval(refresh, 8000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [path]);

  function saved(item: PlanItem) {
    ++version.current;
    setItems((current) => current.some(({ id }) => id === item.id) ? current.map((entry) => entry.id === item.id ? item : entry) : [item, ...current]);
    setError("");
  }

  async function patchItem(item: PlanItem, fields: Partial<QuickFields>) {
    try {
      const result = await api<PlanItem>(`${path}/${item.id}`, { method: "PATCH", body: JSON.stringify({ ...fields, revision: item.revision }) });
      saved(result);
      return result;
    } catch (reason) {
      setError((reason as Error).message);
      return null;
    }
  }

  async function saveColumns(id: OptionalColumn) {
    if (savingColumns) return;
    const columns = shownColumns.includes(id) ? shownColumns.filter((entry) => entry !== id) : [...shownColumns, id];
    setSavingColumns(true);
    setColumnError("");
    try {
      const savedView = await api<PlanView>(`${path}/view`, { method: "PUT", body: JSON.stringify({ columns }) });
      setShownColumns(savedView.columns);
    } catch (reason) { setColumnError((reason as Error).message); }
    finally { setSavingColumns(false); }
  }

  async function saveAttachments(item: PlanItem, existing: string[], uploads: File[]) {
    if (!uploads.length) {
      const next = await patchItem(item, { files: existing });
      if (!next) throw new Error("附件关联保存失败，请刷新待办后重试");
      return;
    }
    const form = new FormData();
    form.append("revision", String(item.revision));
    existing.forEach((id) => form.append("existing", id));
    uploads.forEach((file) => form.append("files", file));
    const result = await api<{ item: PlanItem; files: PlanFile[] }>(`${path}/${item.id}/attachments`, { method: "POST", body: form });
    onFilesAdded(result.files);
    saved(result.item);
  }

  async function duplicate(item: PlanItem) {
    const outputs = new Set(files.filter((file) => file.target === "output").map(({ id }) => id));
    saved(await api<PlanItem>(path, { method: "POST", body: JSON.stringify({
      title: `${Array.from(item.title).slice(0, 155).join("")}（副本）`, description: item.description,
      start: item.start, due: item.due, tags: item.tags, priority: item.priority, files: item.files.filter((id) => outputs.has(id)),
    }) }));
  }

  function closeMenu(restore = true) {
    if (restore && menuTarget?.anchor.isConnected) menuTarget.anchor.focus({ preventScroll: true });
    setMenuTarget(null);
  }

  async function archive(item: PlanItem) {
    try {
      await api(`${path}/${item.id}?revision=${item.revision}`, { method: "DELETE" });
      ++version.current;
      setItems((current) => current.filter(({ id }) => id !== item.id));
      if (item.id === focus) onCloseFocus();
      setError("");
      return true;
    } catch (reason) {
      setError((reason as Error).message);
      return false;
    }
  }

  const names = new Map(members.map((member) => [member.id, member.name]));
  const keyword = query.trim().toLocaleLowerCase();
  const today = day.format(new Date());
  const week = day.format(new Date(Date.now() + 7 * 86_400_000));
  function matchesDeadline(item: PlanItem) {
    if (!deadline) return true;
    if (deadline === "none") return !item.due;
    if (!item.due || item.status === "done") return false;
    return deadline === "overdue" ? item.due < today : item.due >= today && item.due <= week;
  }
  const show = items.filter((item) => (!assignee || (assignee === "unassigned" ? !item.assignees.some((id) => names.has(id)) : item.assignees.includes(assignee)))
    && (!priority || (priority === "unset" ? !item.priority : item.priority === priority)) && matchesDeadline(item)
    && (!keyword || [item.title, ...item.tags, ...item.assignees.map((id) => names.get(id) ?? "")].join(" ").toLocaleLowerCase().includes(keyword)));
  const assigneeNames = (item: PlanItem) => item.assignees.map((id) => names.get(id) ?? "已退出项目");
  const detailIndex = items.findIndex(({ id }) => id === detailId);
  const detailItem = items[detailIndex];
  const compactWidths = { status: 91, priority: 66 };
  const tags = (item: PlanItem) => <span className="prj-plan-tags">{item.tags.map((tag) => <span key={tag}>{tag}</span>)}</span>;

  const filterCount = [assignee, priority, deadline].filter(Boolean).length;
  const menuItem = menuTarget && show.find((item) => item.id === menuTarget.id);
  const columns: Column[] = [titleColumn, ...optionalColumns.filter(({ id }) => shownColumns.includes(id))];
  const outputs = files.filter(({ target }) => target === "output");
  const fileMap = new Map(outputs.map((file) => [file.id, file]));
  const colSpan = columns.length + 2;
  return <section className="prj-plan" aria-label="项目计划">
    <div className="prj-plan-toolbar">
      <div className="prj-plan-switch" role="group" aria-label="待办视图">
        <button type="button" aria-pressed={view === "table"} onClick={() => setView("table")}><ProductIcon name="table-2" size={15} />表格</button>
        <button type="button" aria-pressed={view === "board"} onClick={() => { setEditTarget(null); setMenuTarget(null); setColumnAnchor(null); setView("board"); }}><ProductIcon name="columns-3" size={16} />看板</button>
      </div>
      <div className="prj-plan-filters">
        <div className="prj-plan-search" ref={searchRoot}>
          {searchOpen && <input id="prj-plan-search-input" ref={searchInput} type="search" aria-label="搜索待办" placeholder="搜索待办" value={query}
            onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
              if (event.key === "Escape") { event.preventDefault(); closeSearch(); }
            }} />}
          <button type="button" className="prj-plan-tool" title="搜索待办" aria-label={searchOpen ? "收起搜索" : "展开搜索"}
            aria-expanded={searchOpen} aria-controls={searchOpen ? "prj-plan-search-input" : undefined} ref={searchTrigger}
            onClick={() => searchOpen ? closeSearch() : setSearchOpen(true)}><ProductIcon name="search" size={17} /></button>
        </div>
        <div className="prj-plan-filter" ref={filterRoot}>
          <button type="button" className="prj-plan-tool prj-plan-filter-toggle" ref={filterTrigger} aria-label={filterCount ? `筛选待办，已启用 ${filterCount} 项` : "筛选待办"}
            title="筛选待办" aria-expanded={filterOpen} aria-controls={filterOpen ? "prj-plan-filter-panel" : undefined} onClick={() => setFilterOpen(!filterOpen)}>
            <ProductIcon name="list-filter" size={17} />{filterCount > 0 && <span aria-hidden="true">{filterCount}</span>}
          </button>
          {filterOpen && <div className="prj-plan-popup prj-plan-filter-panel" id="prj-plan-filter-panel" role="group" aria-label="筛选条件">
            <div><span>处理人</span><PlanSelect label="按处理人筛选" value={assignee} className="prj-plan-filter-choice" onChange={setAssignee}
              options={[{ value: "", label: "所有处理人" }, { value: "unassigned", label: "未分派" }, ...members.map(({ id, name }) => ({ value: id, label: name }))]} /></div>
            <div><span>优先级</span><PlanSelect label="按优先级筛选" value={priority} className="prj-plan-filter-choice" onChange={setPriority}
              options={[{ value: "", label: "所有优先级" }, ...priorityChoices, { value: "unset", label: "空" }]} /></div>
            <div><span>截止日期</span><PlanSelect label="按截止日期筛选" value={deadline} className="prj-plan-filter-choice" onChange={setDeadline}
              options={deadlineChoices} /></div>
            {filterCount > 0 && <button type="button" className="prj-plan-clear-filter" onClick={() => { setAssignee(""); setPriority(""); setDeadline(""); }}>清除筛选</button>}
          </div>}
        </div>
        <button type="button" className="prj-plan-tool" aria-label="新建待办" title="新建待办" onClick={() => setCreating("wait")}><ProductIcon name="plus" size={18} /></button>
      </div>
    </div>
    {error && <p className="prj-plan-error" role="alert">{error}</p>}
    {focus && loaded && !items.some(({ id }) => id === focus) && <p className="prj-plan-error" role="status">该待办已移除或不可用。 <button type="button" onClick={onCloseFocus}>关闭提示</button></p>}
    {!loaded ? !error && <p className="prj-empty" role="status">正在加载待办…</p> : view === "table" ?
      <div className="prj-plan-table-scroll"><table className="prj-plan-table" style={{ minWidth: 86 + columns.reduce((total, { id }) => total + (id === "status" || id === "priority" ? compactWidths[id] : 128), 0) }}>
        <colgroup><col className="prj-plan-col-index" />{columns.map(({ id }) => <col key={id} style={id === "status" || id === "priority" ? { width: compactWidths[id] } : undefined} />)}<col className="prj-plan-col-extra" /></colgroup>
        <thead><tr>
        <th scope="col" className="prj-plan-row-index" aria-label="序号">#</th>{columns.map(({ id, label }) => <th key={id} scope="col">{label}</th>)}
        <th scope="col" className="prj-plan-column-spacer"><button type="button" className="prj-plan-add-column" aria-label="添加列" title="字段显示"
          disabled={loadingColumns} aria-expanded={!!columnAnchor} aria-controls={columnAnchor ? "prj-plan-column-menu" : undefined}
          onClick={(event) => setColumnAnchor(columnAnchor ? null : event.currentTarget)}><ProductIcon name="plus" size={15} /></button></th>
      </tr></thead><tbody>
        {show.map((item, index) => <PlanRow key={item.id} item={item} number={index + 1} selected={item.id === focus || item.id === editTarget}
          editOnOpen={item.id === editTarget} members={members} assigneeNames={assigneeNames(item)}
          columns={columns} files={fileMap} openAttachments={() => setAttachmentItem(item)} openDetail={() => setDetailId(item.id)}
          menuTarget={menuTarget} openMenu={setMenuTarget} save={patchItem} report={setError} />)}
        {!show.length && <tr><td colSpan={colSpan} className="prj-plan-empty">{items.length ? "没有匹配的待办" : "还没有待办"}</td></tr>}
      </tbody><tfoot><tr><td colSpan={colSpan}>
        <button type="button" className="prj-plan-add-row" aria-label="添加待办" onClick={() => setCreating("wait")}><ProductIcon name="plus" size={15} /></button>
      </td></tr></tfoot></table></div> :
      <div className="prj-plan-board" aria-label="按状态分组的待办">
        {statuses.map(({ id, label }) => {
          const group = show.filter((item) => item.status === id);
          return <section className="prj-plan-column" key={id} data-drop={dropStatus === id} aria-label={label}
            onDragOver={(event) => {
              if (dragged.current?.status === id || !dragged.current) return;
              event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDropStatus(id);
            }}
            onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropStatus(null); }}
            onDrop={(event) => {
              event.preventDefault();
              if (dragged.current && dragged.current.status !== id) void patchItem(dragged.current, { status: id });
              dragged.current = null; setDropStatus(null);
            }}>
            <header><State status={id} /><span>{group.length}</span><button type="button" aria-label={`在${label}中添加待办`} onClick={() => setCreating(id)}><ProductIcon name="plus" size={16} /></button></header>
            {group.map((item) => <article key={item.id} className="prj-plan-card" draggable={item.canMove} data-selected={item.id === focus}
              onDragStart={(event) => { dragged.current = item; event.dataTransfer.setData("text/plain", item.id); event.dataTransfer.effectAllowed = "move"; }}
              onDragEnd={() => { dragged.current = null; setDropStatus(null); }}>
              {item.canMove ? <button type="button" className="prj-plan-item-title" title={`编辑 ${item.title}`}
                onClick={() => { setEditTarget(item.id); setView("table"); }}>{item.title}</button> : <strong>{item.title}</strong>}
              {(item.priority || item.tags.length > 0) && <div className="prj-plan-card-tags"><PriorityLabel priority={item.priority} />{tags(item)}</div>}
              <footer><Assignees names={assigneeNames(item)} />{item.due && <span><ProductIcon name="calendar-days" size={13} />{item.due}</span>}</footer>
            </article>)}
            {!group.length && <p>暂无待办</p>}
          </section>;
        })}
      </div>}
    {detailItem && <PlanItemDetails key={detailItem.id} item={detailItem} path={path} members={members} files={fileMap}
      itemList={items} previous={items[detailIndex - 1]?.id} next={items[detailIndex + 1]?.id}
      openDetail={setDetailId} close={() => setDetailId(null)} openFile={openFile} save={patchItem}
      openAttachments={() => setAttachmentItem(detailItem)} addChild={() => { setSubtaskParent(detailItem); setCreating("wait"); }} />}
    {creating && <NewPlanItem initialStatus={creating} parent={subtaskParent} path={path} members={members} files={outputs}
      close={() => { setCreating(null); setSubtaskParent(null); }} onSave={saved} onFilesAdded={onFilesAdded} />}
    {attachmentItem && <PlanAttachments item={attachmentItem} files={outputs} openFile={openFile}
      save={(existing, uploads) => saveAttachments(attachmentItem, existing, uploads)} close={() => setAttachmentItem(null)} />}
    {columnAnchor && <PlanColumnsMenu anchor={columnAnchor} columns={shownColumns} saving={savingColumns} error={columnError}
      close={() => setColumnAnchor(null)} toggle={(id) => void saveColumns(id)} />}
    {view === "table" && menuTarget && menuItem && <PlanContextMenu key={`${menuItem.id}/${menuTarget.field}`} target={menuTarget} item={menuItem} close={closeMenu}
      copyText={menuTarget.field ? cellText(menuItem, menuTarget.field, assigneeNames(menuItem).join("、"), fileMap) : columns.map(({ id }) => cellText(menuItem, id, assigneeNames(menuItem).join("、"), fileMap)).join("\t")}
      duplicate={() => duplicate(menuItem)} archive={() => archive(menuItem)} />}
  </section>;
}

function PlanAttachments({ item, files, openFile, save, close }: {
  item: PlanItem; files: PlanFile[]; openFile: (file: PlanFile) => void;
  save: (existing: string[], uploads: File[]) => Promise<void>; close: () => void;
}) {
  const [linked, setLinked] = useState(item.files);
  const [uploads, setUploads] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const available = files.filter((file) => item.canEdit || linked.includes(file.id));
  const selected = available.filter(({ id }) => linked.includes(id)).map(({ id }) => id);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !item.canEdit) return;
    if (selected.length + uploads.length > 8) { setError("每条待办最多关联 8 个附件"); return; }
    setBusy(true); setError("");
    try { await save(selected, uploads); close(); }
    catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }

  return <dialog ref={dialog} className="prj-plan-dialog" aria-labelledby="prj-plan-attachment-title" onClose={close}
    onCancel={(event) => { if (busy) event.preventDefault(); }}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) dialog.current?.close(); }}>
    <div className="prj-plan-dialog-inner">
      <header><h3 id="prj-plan-attachment-title">附件</h3><button type="button" aria-label="关闭附件" onClick={close} disabled={busy}><ProductIcon name="x" size={18} /></button></header>
      {error && <p className="prj-plan-error" role="alert">{error}</p>}
      <form className="prj-plan-fields" onSubmit={(event) => void submit(event)}>
        {!!available.length && <fieldset className="prj-plan-files"><legend>{item.canEdit ? "关联项目产物" : "已关联附件"}</legend>
          {available.map((file) => <div key={file.id}>
            {item.canEdit && <input type="checkbox" aria-label={`关联 ${file.name}`} checked={linked.includes(file.id)} disabled={busy} onChange={(event) => {
              setLinked(event.target.checked ? [...linked, file.id] : linked.filter((id) => id !== file.id));
            }} />}
            <button type="button" onClick={() => openFile(file)}><ProjectFileIcon name={file.name} />{file.name}</button>
          </div>)}
        </fieldset>}
        {item.canEdit && <>
          <label className="prj-upload prj-plan-upload"><ProductIcon name="upload" size={15} />上传附件<input type="file" multiple aria-label="上传待办附件" disabled={busy} onChange={(event) => {
            setUploads([...uploads, ...Array.from(event.target.files ?? [])]); event.target.value = "";
          }} /></label>
          {uploads.length > 0 && <ul className="prj-plan-upload-list">{uploads.map((file, index) => <li key={index}>
            <span>{file.name}</span><button type="button" aria-label={`移除待上传文件 ${file.name}`} disabled={busy}
              onClick={() => setUploads(uploads.filter((_, at) => at !== index))}><ProductIcon name="x" size={14} /></button>
          </li>)}</ul>}
          <div className="prj-plan-form-actions"><button className="prj-primary" disabled={busy}>保存附件</button></div>
        </>}
      </form>
    </div>
  </dialog>;
}

function PlanDate({ label, name, value, disabled, onChange }: {
  label: string; name: "start" | "due"; value: string | null; disabled?: boolean; onChange: (value: string | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <label className="prj-plan-date" title={label}>
    <ProductIcon name="calendar-days" size={13} /><span>{value || label}</span>
    <input ref={input} type="date" name={name} aria-label={label} disabled={disabled} value={value ?? ""}
      onClick={() => { try { input.current?.showPicker?.(); } catch { /* Native controls remain available. */ } }}
      onChange={(event) => onChange(event.target.value || null)} />
  </label>;
}

function NewPlanItem({ initialStatus, parent, path, members, files, close, onSave, onFilesAdded }: {
  initialStatus: Status; parent: PlanItem | null; path: string; members: Person[]; files: PlanFile[];
  close: () => void; onSave: (item: PlanItem) => void; onFilesAdded: (files: PlanFile[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [full, setFull] = useState(false);
  const [title, setTitle] = useState("");
  const [status, setStatus] = useState(initialStatus);
  const [priority, setPriority] = useState<Priority | null>(null);
  const [assignees, setAssignees] = useState<string[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  const [start, setStart] = useState<string | null>(null);
  const [due, setDue] = useState<string | null>(null);
  const [linked, setLinked] = useState<string[]>([]);
  const [uploads, setUploads] = useState<File[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { dialog.current?.showModal(); titleInput.current?.focus({ preventScroll: true }); }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !title.trim()) return;
    const form = new FormData(event.currentTarget);
    if (uploads.length + linked.length > 8 || uploads.length > 6) { setError("最多关联 8 个附件，一次最多上传 6 个文件"); return; }
    if (start && due && start > due) { setError("开始日期不能晚于截止日期"); return; }
    const data = JSON.stringify({
      title: title.trim(), status, assignees, priority, start, due, description: String(form.get("description") ?? "").trim(),
      tags, files: linked, parentId: parent?.id ?? null,
    });
    setBusy(true); setError("");
    try {
      if (uploads.length) {
        const multipart = new FormData();
        multipart.set("item", data);
        uploads.forEach((file) => multipart.append("files", file));
        const result = await api<{ item: PlanItem; files: PlanFile[] }>(path + "/with-uploads", { method: "POST", body: multipart });
        onFilesAdded(result.files);
        onSave(result.item);
      } else {
        onSave(await api<PlanItem>(path, { method: "POST", body: data }));
      }
      close();
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }

  return <dialog ref={dialog} className="prj-plan-dialog prj-plan-composer" data-full={full} aria-labelledby="prj-plan-dialog-title" onClose={close}
    onCancel={(event) => { if (busy) event.preventDefault(); }}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) dialog.current?.close(); }}>
    <form onSubmit={(event) => void save(event)}>
      <header className="prj-plan-editor-header"><h3 id="prj-plan-dialog-title">{parent ? "新建子待办" : "新建待办"}</h3>
        <button type="button" aria-label={full ? "退出全屏" : "展开新建窗口"} title={full ? "退出全屏" : "展开"} onClick={() => setFull(!full)}>
          <ProductIcon name={full ? "minimize-2" : "expand"} size={17} /></button>
        <button type="button" aria-label="关闭新建待办" title="关闭" onClick={close} disabled={busy}><ProductIcon name="x" size={18} /></button>
      </header>
      <div className="prj-plan-composer-body">
        {parent && <small className="prj-plan-muted">{parent.title}</small>}
        <input ref={titleInput} className="prj-plan-editor-title" name="title" aria-label="标题" placeholder="请输入标题" required maxLength={160}
          value={title} onChange={(event) => setTitle(event.target.value)} />
        <textarea className="prj-plan-editor-description" name="description" aria-label="描述" placeholder="添加描述（可选）" maxLength={6000} />
        {(uploads.length > 0 || linked.length > 0) && <div className="prj-plan-editor-files">
          {uploads.map((file, index) => <span key={index}><ProjectFileIcon name={file.name} />{file.name}
            <button type="button" aria-label={"移除 " + file.name} onClick={() => setUploads(uploads.filter((_, at) => at !== index))}><ProductIcon name="x" size={13} /></button></span>)}
          {files.filter(({ id }) => linked.includes(id)).map((file) => <span key={file.id}><ProjectFileIcon name={file.name} />{file.name}
            <button type="button" aria-label={"移除 " + file.name} onClick={() => setLinked(linked.filter((id) => id !== file.id))}><ProductIcon name="x" size={13} /></button></span>)}
        </div>}
        <div className="prj-plan-pills">
          <PlanSelect label="状态" className="prj-plan-select-pill" value={status} options={statusChoices} onChange={setStatus} />
          <AssigneePicker ids={assignees} members={members} label="处理人" empty="处理人" onChange={setAssignees} />
          <PlanSelect label="优先级" className="prj-plan-select-pill" value={priority ?? ""} options={editablePriorities}
            display={priority ? <PriorityLabel priority={priority} /> : "优先级"} onChange={(value) => setPriority(value || null)} />
          <PlanTagsEditor tags={tags} onChange={setTags} compact />
          <PlanDate label="开始日期" name="start" value={start} onChange={setStart} />
          <PlanDate label="截止日期" name="due" value={due} onChange={setDue} />
        </div>
        {error && <p className="prj-plan-error" role="alert">{error}</p>}
      </div>
      <footer className="prj-plan-editor-footer">
        <label className="prj-plan-file-action" title="上传附件"><ProductIcon name="paperclip" size={17} />
          <input type="file" multiple aria-label="上传待办附件" disabled={busy} onChange={(event) => {
            setUploads([...uploads, ...Array.from(event.target.files ?? [])]); event.target.value = "";
          }} /></label>
        {files.length > 0 && <details className="prj-plan-existing">
          <summary title="关联产物"><ProductIcon name="package-2" size={17} /><span className="prj-plan-sr">关联产物</span></summary>
          <div className="prj-plan-popup"><strong>关联产物</strong>{files.map((file) => <label key={file.id}>
            <input type="checkbox" checked={linked.includes(file.id)} onChange={(event) => setLinked(event.target.checked ? [...linked, file.id] : linked.filter((id) => id !== file.id))} />
            <ProjectFileIcon name={file.name} />{file.name}</label>)}</div>
        </details>}
        <button type="button" className="prj-plan-cancel" onClick={close} disabled={busy}>取消</button>
        <button className="prj-primary" disabled={busy || !title.trim()}>{busy ? "创建中…" : "创建"}</button>
      </footer>
    </form>
  </dialog>;
}

const activityLabels: Record<string, string> = {
  title: "标题", description: "描述", status: "状态", assignees: "处理人", priority: "优先级",
  start: "开始日期", due: "截止日期", tags: "标签", files: "附件",
};

function activityValue(field: string, value: unknown, members: Person[]) {
  if (field === "status") return statuses.find(({ id }) => id === value)?.label;
  if (field === "priority") return priorities.find(({ id }) => id === value)?.label ?? "空";
  if ((field === "assignees" || field === "tags") && Array.isArray(value)) {
    const names = field === "tags" ? value : value.map((id) => members.find((member) => member.id === id)?.name ?? "已退出项目");
    return names.join("、") || "空";
  }
  return value ? String(value) : "空";
}

function PlanItemDetails({ item, path, members, files, itemList, previous, next, close, openDetail, openFile, save, openAttachments, addChild }: {
  item: PlanItem; path: string; members: Person[]; files: Map<string, PlanFile>; itemList: PlanItem[];
  previous?: string; next?: string; close: () => void; openDetail: (id: string) => void; openFile: (file: PlanFile) => void;
  save: (item: PlanItem, fields: Partial<QuickFields>) => Promise<PlanItem | null>; openAttachments: () => void; addChild: () => void;
}) {
  const url = path + "/" + item.id;
  const [detail, setDetail] = useState<PlanDetail | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [full, setFull] = useState(false);
  const [posting, setPosting] = useState(false);
  const [comment, setComment] = useState("");
  const [reload, setReload] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const pending = useRef<Promise<PlanItem | null> | null>(null);
  const latest = useRef<PlanItem | null>(null);
  const dates = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const parent = itemList.find(({ id }) => id === item.parentId);
  const children = itemList.filter(({ parentId }) => parentId === item.id);
  const attachments = item.files.flatMap((id) => files.get(id) ?? []);

  useLayoutEffect(() => { dialog.current?.showModal(); closeButton.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const controller = new AbortController();
    let reading = false;
    async function refresh() {
      if (document.hidden || reading) return;
      reading = true;
      try {
        const result = await api<PlanDetail>(url, { signal: controller.signal });
        if (!controller.signal.aborted) setDetail(result);
      } catch (reason) { if (!controller.signal.aborted) setError((reason as Error).message); }
      finally { reading = false; }
    }
    void refresh();
    const interval = window.setInterval(refresh, 8000);
    document.addEventListener("visibilitychange", refresh);
    return () => { controller.abort(); window.clearInterval(interval); document.removeEventListener("visibilitychange", refresh); };
  }, [url, item.revision, reload]);

  async function apply(changes: Partial<QuickFields>) {
    const preceding = pending.current;
    setBusy(true); setError("");
    const operation = (async () => {
      if (preceding && !await preceding) return null;
      const base = latest.current && latest.current.revision > item.revision ? latest.current : item;
      if (!Object.entries(changes).some(([key, value]) => JSON.stringify(value) !== JSON.stringify(base[key as keyof QuickFields]))) return base;
      const result = await save(base, changes);
      if (result) latest.current = result;
      return result;
    })();
    pending.current = operation;
    const result = await operation;
    if (pending.current === operation) { setBusy(false); pending.current = null; }
    if (!result) setError("修改未保存，请刷新后重试。");
    return result;
  }

  async function post(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (posting || !comment.trim()) return;
    setPosting(true); setError("");
    try {
      await api<PlanComment>(url + "/comments", { method: "POST", body: JSON.stringify({ text: comment.trim() }) });
      setComment(""); setReload((count) => count + 1);
    } catch (reason) { setError((reason as Error).message); }
    finally { setPosting(false); }
  }

  const activity = detail?.activity.flatMap(({ revision, author, byBot, changes, createdAt }) =>
    Object.entries(changes).map(([field, [from, to]]) => ({ id: revision + "/" + field, author, byBot, createdAt,
      text: field === "description" || field === "files" ? "更新了" + activityLabels[field]
        : "修改" + (activityLabels[field] ?? field) + "  " + activityValue(field, from, members) + " → " + activityValue(field, to, members) }))) ?? [];
  const timeline = [
    { id: "created", author: detail?.creatorName ?? "项目成员", byBot: item.createdByBot, createdAt: item.createdAt,
      text: item.parentId ? "创建了子待办" : "创建了待办" },
    ...activity, ...(detail?.comments ?? []),
  ].sort((first, second) => first.createdAt - second.createdAt);

  function saveText(field: "title" | "description", control: HTMLInputElement | HTMLTextAreaElement) {
    const text = control.value.trim();
    if (field === "title" && !text) { control.value = item.title; setError("请输入待办标题"); return; }
    void apply({ [field]: text }).then((result) => {
      if (!result) control.value = item[field];
    });
  }

  return <dialog ref={dialog} className="prj-plan-dialog prj-plan-detail" data-full={full} aria-label="待办详情" onClose={close}
    onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
    <article>
      <header className="prj-plan-editor-header">
        <button type="button" aria-label={full ? "退出全屏" : "展开详情"} title={full ? "退出全屏" : "展开"} onClick={() => setFull(!full)}>
          <ProductIcon name={full ? "minimize-2" : "expand"} size={16} /></button>
        <button type="button" disabled={!previous || busy} aria-label="上一条待办" title="上一条待办" onClick={() => previous && openDetail(previous)}><ProductIcon name="chevron-up" size={15} /></button>
        <button type="button" disabled={!next || busy} aria-label="下一条待办" title="下一条待办" onClick={() => next && openDetail(next)}><ProductIcon name="chevron-down" size={15} /></button>
        <span />
        <button ref={closeButton} type="button" aria-label="关闭待办详情" title="关闭" onClick={close}><ProductIcon name="x" size={18} /></button>
      </header>
      {error && <p role="alert" className="prj-plan-error">{error}</p>}
      <div className="prj-plan-detail-layout">
        <div className="prj-plan-detail-content">
          {parent && <button type="button" className="prj-plan-parent-link" onClick={() => openDetail(parent.id)}>{parent.title}</button>}
          {item.canEdit ? <input key={item.title} name="detail-title" className="prj-plan-editor-title" aria-label="待办标题" maxLength={160}
            defaultValue={item.title} onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }}
            onBlur={(event) => saveText("title", event.currentTarget)} /> : <h3 className="prj-plan-editor-title">{item.title}</h3>}
          {item.canEdit ? <textarea key={item.description} className="prj-plan-editor-description" aria-label="待办描述" placeholder="添加描述（可选）"
            defaultValue={item.description} maxLength={6000} rows={3} onBlur={(event) => saveText("description", event.currentTarget)} />
            : item.description && <p className="prj-plan-read-description">{item.description}</p>}
          {(attachments.length > 0 || item.canEdit) && <section className="prj-plan-detail-attachments">
            <header><span>附件{attachments.length > 0 ? " " + attachments.length : ""}</span>{item.canEdit && <button type="button" aria-label="管理附件"
              title="管理附件" disabled={busy} onClick={openAttachments}><ProductIcon name="paperclip" size={16} /></button>}</header>
            <div className="prj-plan-editor-files">{attachments.map((file) => <button key={file.id} type="button" title={file.name}
              onClick={() => openFile(file)}><ProjectFileIcon name={file.name} />{file.name}</button>)}</div>
          </section>}
          <section className="prj-plan-children" aria-label="子待办">
            {children.map((child) => <button type="button" key={child.id} onClick={() => openDetail(child.id)}><State status={child.status} />{child.title}</button>)}
            <button type="button" disabled={busy} onClick={addChild}><ProductIcon name="plus" size={15} />添加子待办</button>
          </section>
          <section className="prj-plan-activity"><h4>动态</h4>
            {timeline.map((entry) => <div className="prj-plan-activity-entry" key={entry.id}>
              <span className="prj-plan-activity-avatar" aria-hidden="true">{entry.byBot ? <ProductIcon name="list-checks" size={13} /> : Array.from(entry.author)[0]}</span>
              <p><strong>{entry.byBot ? "Codex" : entry.author}</strong> {entry.text} <time dateTime={new Date(entry.createdAt).toISOString()}>{dates.format(entry.createdAt)}</time></p>
            </div>)}
          </section>
          <form className="prj-plan-comment-box" onSubmit={(event) => void post(event)}>
            <textarea aria-label="添加评论" placeholder="添加评论" value={comment} maxLength={4000} rows={1} onChange={(event) => setComment(event.target.value)} />
            {comment.trim() && <button className="prj-primary" disabled={posting}>发送</button>}
          </form>
        </div>
        <aside className="prj-plan-detail-properties" aria-label="待办属性">
          <span>状态</span><PlanSelect label="状态" className="prj-plan-select-pill" value={item.status} options={statusChoices}
            disabled={!item.canMove || busy} onChange={(status) => void apply({ status })} />
          <span>处理人</span><AssigneePicker ids={item.assignees} members={members} label="处理人" disabled={!item.canEdit || busy}
            onChange={(assignees) => void apply({ assignees })} />
          <span>开始日期</span><PlanDate label="开始日期" name="start" value={item.start} disabled={!item.canEdit || busy} onChange={(start) => void apply({ start })} />
          <span>截止日期</span><PlanDate label="截止日期" name="due" value={item.due} disabled={!item.canEdit || busy} onChange={(due) => void apply({ due })} />
          <span>优先级</span><PlanSelect label="优先级" className="prj-plan-select-pill" value={item.priority ?? ""} options={editablePriorities}
            disabled={!item.canEdit || busy} onChange={(value) => void apply({ priority: value || null })} />
          <span>标签</span><PlanTagsEditor tags={item.tags} disabled={!item.canEdit || busy} onChange={(tags) => void apply({ tags })} />
        </aside>
      </div>
    </article>
  </dialog>;
}

