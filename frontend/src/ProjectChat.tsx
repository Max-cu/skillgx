import { ArrowDown, ArrowDownToLine, ArrowUp, AtSign, ArrowUpRight, MessageCircle, Paperclip, Reply, ThumbsUp, Trash2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, apiNdjson, ApiError } from "./api";
import { fileSize } from "./CodexWorkspaceControls";
import { ProjectFileIcon } from "./ProjectFileIcons";
import ProductIcon from "./ProductIcon";
import { TaskActivityDot, TaskActivityIcon, taskActivities, type TaskActivity } from "./CodexTurnActivity";
import { ProjectImagePreview, projectImageType, useProjectFileOpen, useProjectImageThumbnail } from "./ProjectFilePreview";
import lightLogo from "./assets/workspace-logo-light.svg";
import darkLogo from "./assets/workspace-logo-dark.svg";

type ChatFile = { id: string; name: string; size: number; expired?: boolean };
type Mention = { id: string; name: string; username?: string | null };
type Message = {
  id: string; seq: number; revision: number; user: string | null; author: string; kind: "member" | "codex" | "plan";
  text: string; replyTo: string | null; createdAt: number;
  status: "posted" | "queued" | "running" | "completed" | "failed" | "deleted";
  activity?: TaskActivity;
  quote: { author: string; text: string; deleted?: boolean } | null; files: ChatFile[]; mentions?: Mention[];
  likeCount?: number; liked?: boolean; canDelete?: boolean;
  planItem?: string;
};
type Page = { messages: Message[]; cursor: number; olderBefore: number | null };
type ChatEvent = Partial<Page> & { revoked?: boolean };
const messageTime = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const fileLimit = 20 * 1024 * 1024;
const typedBot = /^\s*@codex(?=\s|$)\s*/i;
const planLink = /^skillgx-plan:([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i;

function messageId() {
  const random = crypto.getRandomValues(new Uint8Array(16));
  random[6] = (random[6] & 15) | 64;
  random[8] = (random[8] & 63) | 128;
  const value = Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return value.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

function merge(current: Message[], incoming: Message[]) {
  const messages = new Map(current.map((entry) => [entry.id, entry]));
  for (const entry of incoming) {
    if ((messages.get(entry.id)?.revision ?? 0) <= entry.revision) messages.set(entry.id, entry);
  }
  return [...messages.values()].sort((left, right) => left.seq - right.seq);
}

function pending(message: Message) {
  return message.status === "queued" || message.status === "running";
}

function ProjectTaskActivity({ entry }: { entry: Message }) {
  const running = entry.status === "running";
  const activity = running ? entry.activity ?? "thinking" : "queued";
  return <div className="prj-chat-task" role="status" data-running={running}>
    <TaskActivityDot running={running} /><TaskActivityIcon activity={activity} /><span>{(taskActivities[activity] ?? taskActivities.thinking).label}</span>
  </div>;
}

function ChatImageFile({ path, name, author, onPreview }: {
  path: string; name: string; author: string; onPreview: () => void;
}) {
  const { target, url } = useProjectImageThumbnail(path, name, true);
  return <div className="prj-chat-image">
    <button type="button" ref={target} className="prj-chat-image-preview" aria-label={`预览 ${name}`}
      title={name} onClick={onPreview}>
      {url ? <img src={url} alt="" /> : <ProjectFileIcon name={name} />}
    </button>
    <div className="prj-chat-image-caption" title={`${author} · ${name}`}>{author} · {name}</div>
  </div>;
}

export default function ProjectChat({ projectId, projectFiles, members, userId, onOpenPlan }: {
  projectId: string; projectFiles: ChatFile[]; members: Mention[]; userId: string;
  onOpenPlan: (item: string) => void;
}) {
  const path = `/codex/projects/${projectId}/chat`;
  const [messages, setMessages] = useState<Message[]>([]);
  const [readThrough, setReadThrough] = useState(0);
  const [before, setBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [error, setError] = useState("");
  const { openFile, preview, closePreview } = useProjectFileOpen(setError);
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<Message | null>(null);
  const [uploads, setUploads] = useState<File[]>([]);
  const [references, setReferences] = useState<ChatFile[]>([]);
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [memberMenu, setMemberMenu] = useState(false);
  const [memberSearch, setMemberSearch] = useState("");
  const [sending, setSending] = useState(false);
  const [following, setFollowing] = useState(true);
  const sendId = useRef("");
  const history = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const memberPicker = useRef<HTMLDivElement>(null);
  const messageActions = useRef(new Set<string>());
  const keepPosition = useRef<number | null>(null);
  const askCodex = typedBot.test(text);
  const messageText = text.replace(typedBot, "").trim();
  const hasContent = Boolean(messageText || (!askCodex && (uploads.length || mentions.length)));
  const memberKeyword = memberSearch.trim().toLocaleLowerCase();
  const candidates = members.filter((member) => member.id !== userId && !mentions.some(({ id }) => id === member.id)
    && `${member.name} ${member.username ?? ""}`.toLocaleLowerCase().includes(memberKeyword));


  useEffect(() => {
    if (!memberMenu) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !memberPicker.current?.contains(event.target)) setMemberMenu(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !memberPicker.current?.contains(document.activeElement)) return;
      setMemberMenu(false);
      textarea.current?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [memberMenu]);

  useEffect(() => {
    let controller: AbortController | undefined;
    let reconnect: number | undefined;
    let latest: number | undefined;
    let disposed = false;
    function stop() {
      controller?.abort();
      window.clearTimeout(reconnect);
      controller = undefined;
    }
    function lostAccess() {
      setRevoked(true);
      setLoading(false);
      setMessages([]);
      stop();
    }
    async function connect() {
      if (disposed || controller || document.hidden) return;
      const connection = new AbortController();
      controller = connection;
      try {
        if (latest === undefined) {
          const page = await api<Page>(path, { signal: connection.signal });
          if (connection.signal.aborted) return;
          latest = page.cursor;
          setMessages(page.messages);
          setBefore(page.olderBefore);
          setReadThrough(latest);
          setLoading(false);
        }
        await apiNdjson<ChatEvent>(`${path}/events?after=${latest}`, { signal: connection.signal }, (event) => {
          if (connection.signal.aborted) return;
          if (event.revoked) {
            lostAccess();
            return;
          }
          setReconnecting(false);
          if (event.messages && event.cursor !== undefined) {
            latest = event.cursor;
            const incoming = event.messages;
            if (incoming.some((entry) => !pending(entry))) setReadThrough(latest);
            setMessages((current) => merge(current, incoming));
          }
        });
      } catch (reason) {
        if (connection.signal.aborted) return;
        if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) lostAccess();
        else {
          setLoading(false);
          setReconnecting(true);
        }
      } finally {
        if (connection.signal.aborted || disposed) return;
        controller = undefined;
        reconnect = window.setTimeout(() => void connect(), 2500);
      }
    }
    function visibility() {
      if (document.hidden) stop();
      else void connect();
    }
    document.addEventListener("visibilitychange", visibility);
    void connect();
    return () => {
      disposed = true;
      stop();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [path]);

  useEffect(() => {
    if (!readThrough || !following || revoked) return;
    const controller = new AbortController();
    const save = () => {
      if (!document.hidden) void api(`${path}/read`, {
        method: "PUT", body: JSON.stringify({ through: readThrough }), signal: controller.signal,
      }).catch(() => {});
    };
    const timer = window.setTimeout(save, 350);
    document.addEventListener("visibilitychange", save);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", save);
    };
  }, [path, readThrough, following, revoked]);

  useLayoutEffect(() => {
    const element = history.current;
    if (!element) return;
    if (keepPosition.current !== null) {
      element.scrollTop = element.scrollHeight - keepPosition.current;
      keepPosition.current = null;
    } else if (following) element.scrollTop = element.scrollHeight;
  }, [messages, following]);

  async function older() {
    if (before === null || loadingOlder || revoked) return;
    setLoadingOlder(true);
    try {
      const page = await api<Page>(`${path}?before=${before}`);
      if (history.current) keepPosition.current = history.current.scrollHeight - history.current.scrollTop;
      setFollowing(false);
      setBefore(page.olderBefore);
      setMessages((current) => merge(current, page.messages));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setLoadingOlder(false);
    }
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    if (sending || revoked || loading || !hasContent) return;
    const nextId = sendId.current || messageId();
    sendId.current = nextId;
    const form = new FormData();
    form.append("message_id", nextId);
    form.append("text", messageText);
    form.append("mention_codex", String(askCodex));
    if (quote) form.append("reply_to", quote.id);
    uploads.forEach((file) => form.append("files", file));
    references.forEach((file) => form.append("references", file.id));
    mentions.forEach((member) => form.append("member_mentions", member.id));
    setSending(true);
    setError("");
    try {
      await api(path, { method: "POST", body: form });
      setText("");
      setUploads([]);
      setReferences([]);
      setMentions([]);
      setMemberMenu(false);
      setQuote(null);
      sendId.current = "";
      setFollowing(true);
      textarea.current?.focus();
    } catch (reason) {
      setError((reason as Error).message);
    } finally { setSending(false); }
  }

  function selectReferences(incoming: ChatFile[]) {
    sendId.current = "";
    const next = [...new Map([...references, ...incoming].map((file) => [file.id, file])).values()];
    if (next.length + uploads.length > 6 || [...next, ...uploads].reduce((sum, file) => sum + file.size, 0) > fileLimit) {
      setError("每条消息最多可选 6 个文件，总计 20 MiB");
      return;
    }
    setReferences(next);
    setError("");
  }

  async function toggleLike(entry: Message) {
    if (messageActions.current.has(entry.id)) return;
    messageActions.current.add(entry.id);
    try {
      const update = await api<{ liked: boolean; likeCount: number; revision: number }>(
        `${path}/messages/${entry.id}/like?liked=${!entry.liked}`, { method: "PUT" });
      setMessages((current) => current.map((message) =>
        message.id === entry.id && message.revision <= update.revision ? { ...message, ...update } : message));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      messageActions.current.delete(entry.id);
    }
  }

  async function deleteMessage(entry: Message) {
    if (messageActions.current.has(entry.id) || !window.confirm("删除这条消息？")) return;
    messageActions.current.add(entry.id);
    try {
      await api(`${path}/messages/${entry.id}`, { method: "DELETE" });
      if (quote?.id === entry.id || (quote?.kind === "codex" && quote.replyTo === entry.id)) setQuote(null);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      messageActions.current.delete(entry.id);
    }
  }

  if (revoked) return <p className="prj-empty" role="status">你已无法访问这个项目对话。</p>;
  const byId = new Map(messages.map((entry) => [entry.id, entry]));
  const replies = new Map(messages.filter((entry) => entry.kind === "codex" && entry.replyTo)
    .map((entry) => [entry.replyTo, entry]));
  const visible = messages.filter((entry) => entry.kind === "member" || !entry.replyTo || !byId.has(entry.replyTo));
  const options = [...projectFiles, ...messages.flatMap((message) => message.files)]
    .filter((file) => !file.expired && !references.some((selected) => selected.id === file.id));

  function updateDraft(draft: string) {
    sendId.current = "";
    setText(draft);
    if (references.length && !typedBot.test(draft)) setReferences([]);
  }

  function mentionMember(member: Mention) {
    sendId.current = "";
    setMentions((current) => [...current, member]);
    setMemberMenu(false);
    textarea.current?.focus();
  }

  function reply(entry: Message) {
    sendId.current = "";
    setQuote(entry);
    if (entry.kind === "codex" && !askCodex) updateDraft(`@Codex ${text}`);
    textarea.current?.focus();
  }

  function renderMessage(entry: Message, nested = false) {
    const bot = entry.kind === "codex";
    const notice = entry.kind === "plan";
    const planItem = entry.planItem;
    const active = pending(entry);
    const deleted = entry.status === "deleted";
    const mentionBot = replies.has(entry.id);
    const child = bot ? undefined : replies.get(entry.id);
    return <article key={entry.id} id={`prj-message-${entry.id}`} className="prj-chat-message"
      data-bot={bot} data-nested={nested}>
      <span className="prj-chat-avatar" data-plan={notice || undefined} aria-hidden="true">{bot ? <>
        <img className="prj-chat-avatar-light" src={lightLogo} alt="" />
        <img className="prj-chat-avatar-dark" src={darkLogo} alt="" />
      </> : notice ? <ProductIcon name="list-checks" size={17} /> : entry.author.slice(0, 1).toUpperCase()}</span>
      <div className="prj-chat-message-body">
        <header><strong>{entry.author}</strong>
          {entry.user === userId && <span>你</span>}
          {!deleted && !nested && entry.quote && !entry.quote.deleted && <span>回复 {entry.quote.author}</span>}
          <time dateTime={new Date(entry.createdAt).toISOString()}>{messageTime.format(entry.createdAt)}</time>
        </header>
        {!deleted && !nested && entry.replyTo && entry.quote && <button type="button" className="prj-chat-quote"
          onClick={() => document.getElementById(`prj-message-${entry.replyTo}`)?.scrollIntoView({ block: "center" })}>
          <span>{entry.quote.deleted ? "原消息已删除" : entry.quote.text || "附件"}</span></button>}
        {deleted ? <p className="prj-chat-deleted">消息已删除</p>
          : bot ? <>
            {entry.text && <div className="prj-chat-answer">
              <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={(url) => url.startsWith("sandbox:/workspace/") || planLink.test(url) ? url : defaultUrlTransform(url)}
                components={{
                  img: ({ alt }) => <span>{alt}</span>,
                  a: ({ href, children }) => {
                    const item = href?.match(planLink)?.[1];
                    if (item) return <a className="prj-plan-link" href={`#plan-${item}`}
                      onClick={(event) => { event.preventDefault(); onOpenPlan(item); }}>{children}<ArrowUpRight size={13} aria-hidden="true" /></a>;
                    if (href?.startsWith("sandbox:/workspace/")) {
                      const name = href.split("/").at(-1);
                      const file = entry.files.find((item) => item.name === name || encodeURIComponent(item.name) === name);
                      return file && !file.expired ? <button className="prj-chat-inline-file" type="button"
                        onClick={() => void openFile(`${path}/files/${file.id}`, file.name)}>{children}</button>
                        : <span>{children}</span>;
                    }
                    return <a href={href} target="_blank" rel="noreferrer">{children}</a>;
                  },
                }}>{entry.text}</ReactMarkdown>
            </div>}
            {active && <ProjectTaskActivity entry={entry} />}
          </> : <div className="prj-chat-user-text">{mentionBot && <span className="prj-chat-mention">@Codex</span>}
            {entry.mentions?.map((member) => <span key={member.id} className="prj-chat-mention prj-chat-member-mention"
              data-you={member.id === userId} aria-label={member.id === userId ? `提及你，${member.name}` : undefined}>@{member.name}</span>)}
            {entry.text}{planItem && <> <a className="prj-plan-link prj-plan-notice" href={`#plan-${planItem}`}
              onClick={(event) => { event.preventDefault(); onOpenPlan(planItem); }}>查看待办<ArrowUpRight size={13} aria-hidden="true" /></a></>}</div>}
        {!deleted && entry.files.length > 0 && <div className="prj-chat-files">{entry.files.map((file) => {
          const url = `${path}/files/${file.id}`;
          if (!file.expired && projectImageType(file.name)) {
            return <ChatImageFile key={file.id} path={url} name={file.name} author={entry.author}
              onPreview={() => void openFile(url, file.name)} />;
          }
          return <button key={file.id} className="prj-chat-file" type="button" disabled={file.expired}
            onClick={() => void openFile(url, file.name, false)}><ProjectFileIcon name={file.name} />
            <span>{file.name}<small>{file.expired ? "已过期" : fileSize(file.size)}</small></span><ArrowDownToLine size={14} />
          </button>;
        })}</div>}
        {!deleted && !active && entry.kind !== "plan" && <footer className="prj-chat-message-actions">
          <button type="button" className="prj-chat-icon" aria-label={entry.liked ? "取消点赞" : "点赞"}
            aria-pressed={Boolean(entry.liked)} title={entry.liked ? "取消点赞" : "点赞"}
            onClick={() => void toggleLike(entry)}><ThumbsUp size={14} />{entry.likeCount || null}</button>
          <button type="button" className="prj-chat-icon" aria-label={`回复 ${entry.author}`} title="回复"
            disabled={sending} onClick={() => reply(entry)}><Reply size={15} /></button>
          {(entry.canDelete ?? entry.user === userId) && <button type="button" className="prj-chat-icon"
            aria-label="删除消息" title="删除消息" onClick={() => void deleteMessage(entry)}><Trash2 size={14} /></button>}
        </footer>}
        {!deleted && child && child.status !== "deleted" && renderMessage(child, true)}
      </div>
    </article>;
  }

  return <section className="prj-chat" aria-label="项目对话">
    <div className="prj-chat-history" ref={history} onScroll={(event) => {
      const box = event.currentTarget;
      setFollowing(box.scrollHeight - box.scrollTop - box.clientHeight < 70);
    }}>
      {before !== null && <button className="prj-chat-earlier" type="button" disabled={loadingOlder} onClick={() => void older()}>
        {loadingOlder ? "正在加载…" : "加载更早消息"}</button>}
      {loading ? <p className="prj-empty" role="status">正在加载项目对话…</p> : !visible.length &&
        <div className="prj-chat-empty"><MessageCircle size={24} /><strong>项目对话</strong><span>发条消息，或点 @Codex 让它参与讨论。</span></div>}
      {visible.map((entry) => renderMessage(entry))}
    </div>
    {reconnecting && <p className="prj-chat-connection" role="status">正在重新连接群聊…</p>}
    {error && <p className="prj-error" role="alert">{error}</p>}
    <div className="prj-chat-dock">
      {!following && <button className="prj-chat-latest" type="button" onClick={() => setFollowing(true)}>
        <ArrowDown size={14} />回到最新</button>}
      <form className="prj-chat-compose" onSubmit={send}>
        {quote && <div className="prj-chat-compose-quote"><Reply size={14} /><span><strong>{quote.author}</strong> {quote.text || "附件"}</span>
          <button type="button" className="prj-chat-icon" aria-label="取消引用" disabled={sending}
            onClick={() => { sendId.current = ""; setQuote(null); }}><X size={15} /></button></div>}
        {mentions.length > 0 && <div className="prj-chat-chips prj-chat-draft-mentions">
          {mentions.map((member) => <span className="prj-chat-draft-mention" key={member.id}>
            <span>@{member.name}</span>
            <button type="button" disabled={sending} aria-label={`移除提及 ${member.name}`}
              onClick={() => {
                sendId.current = "";
                setMentions(mentions.filter(({ id }) => id !== member.id));
                textarea.current?.focus();
              }}><X size={12} /></button>
          </span>)}
        </div>}
        <textarea ref={textarea} rows={1} value={text} aria-label="项目消息" maxLength={8000} disabled={sending}
          placeholder={askCodex ? "给 Codex 发消息" : "发消息到项目"}
          onChange={(event) => updateDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }} />
        {(uploads.length > 0 || references.length > 0) && <div className="prj-chat-chips">
          {uploads.map((file, index) => <button type="button" key={index} disabled={sending}
            onClick={() => { sendId.current = ""; setUploads(uploads.filter((_, position) => position !== index)); }}
            aria-label={`移除附件 ${file.name}`}>{file.name}<X size={12} /></button>)}
          {references.map((file) => <button type="button" key={file.id} disabled={sending}
            onClick={() => { sendId.current = ""; setReferences(references.filter((item) => item.id !== file.id)); }}
            aria-label={`移除引用 ${file.name}`}>{file.name}<X size={12} /></button>)}
        </div>}
        <div className="prj-chat-tools">
          <input type="file" multiple hidden ref={picker} onChange={(event) => {
            const next = [...uploads, ...Array.from(event.target.files ?? [])];
            event.target.value = "";
            if (next.length + references.length > 6 || [...next, ...references].reduce((sum, file) => sum + file.size, 0) > fileLimit) {
              setError("每条消息最多可选 6 个文件，总计 20 MiB");
              return;
            }
            sendId.current = "";
            setError("");
            setUploads(next);
          }} />
          <button type="button" className="prj-chat-icon" title="添加附件" aria-label="添加附件" disabled={sending}
            onClick={() => picker.current?.click()}><Paperclip size={17} /></button>
          <button type="button" className="prj-chat-toggle" aria-label="@Codex" aria-pressed={askCodex} disabled={sending}
            onClick={() => {
              updateDraft(askCodex ? text.replace(typedBot, "") : `@Codex ${text}`);
              textarea.current?.focus();
            }}><AtSign size={15} />Codex</button>
          <div className="prj-chat-member-picker" ref={memberPicker}>
            <button type="button" className="prj-chat-toggle" aria-label="提及成员" title="提及成员"
              aria-expanded={memberMenu} disabled={sending || mentions.length >= 20} onClick={() => {
                setMemberSearch("");
                setMemberMenu(!memberMenu);
              }}><AtSign size={15} /><span>成员</span></button>
            {memberMenu && <div className="prj-chat-member-menu" aria-label="选择项目成员">
              <input type="search" value={memberSearch} autoFocus aria-label="搜索项目成员" placeholder="搜索项目成员"
                onChange={(event) => setMemberSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  if (candidates[0]) mentionMember(candidates[0]);
                }} />
              <div className="prj-chat-member-options">
                {candidates.map((member) => <button type="button" key={member.id} onClick={() => mentionMember(member)}>
                  <span>{member.name}</span>{member.username && member.username !== member.name && <small>{member.username}</small>}
                </button>)}
                {!candidates.length && <p>{memberKeyword ? "没有匹配的成员" : "没有可提及的其他成员"}</p>}
              </div>
            </div>}
          </div>
          {askCodex && options.length > 0 && <select aria-label="引用项目文件" value="" disabled={sending} onChange={(event) => {
            const file = options.find((item) => item.id === event.target.value);
            if (file) selectReferences([file]);
          }}><option value="">引用文件</option>{options.map((file) => <option key={file.id} value={file.id}>{file.name}</option>)}</select>}
          <button className="prj-chat-send" aria-label="发送消息" type="submit"
            disabled={sending || loading || !hasContent}><ArrowUp size={18} /></button>
        </div>
      </form>
    </div>
    {preview && <ProjectImagePreview preview={preview} onClose={closePreview} />}
  </section>;
}
