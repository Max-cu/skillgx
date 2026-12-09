import {
  ArrowDown, ArrowRight, ArrowUp, Box, Brain, Check, ChevronDown, ChevronRight, Circle, CircleAlert, CircleStop, Download,
  FileImage, FileSpreadsheet, FileText, FolderOpen, Gauge, GitFork, Layers3, ListChecks, LogOut, MessageSquareText, Moon,
  MoreHorizontal, PanelLeft, Pencil, Pin, Presentation, RotateCw, Shield, Square,
  Search, Sun, Terminal, Trash2, UsersRound, WrapText, X,
} from "lucide-react";
import { Fragment, lazy, Suspense, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type FormEvent, type SetStateAction } from "react";
import type { Element as HastElement, Root } from "hast";
import Markdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Link } from "wouter";
import { api, apiBlob, apiNdjson, apiUpload, ApiError } from "./api";
import { useAuth } from "./auth";
import { MessageAttachment, PendingFileCard, TablePreview, TextPreview, WorkspaceFileTree, fileExpired, fileExpiryLabel, fileSize, workspaceFileDragType,
  type TableSheet, type UploadState, type WorkspaceFile } from "./CodexWorkspaceControls";
import PlantScene from "./PlantScene";
import CodexSkillPicker, { type SkillChoice } from "./CodexSkillPicker";
import SkillHubPane from "./SkillHubPane";
import ExplorePane, { type ExploreTool } from "./ExplorePane";
import ProductIcon, { type ProductIconName } from "./ProductIcon";
import { TaskActivityDot, TaskActivityIcon, taskActivities, type TaskActivity } from "./CodexTurnActivity";
import lightLogo from "./assets/workspace-logo-light.svg";
import darkLogo from "./assets/workspace-logo-dark.svg";
import "./codex-web.css";

const ProjectPane = lazy(() => import("./ProjectPane"));

type ThreadMenu = { id: string; left: number; top: number; trigger: HTMLButtonElement };
type ThreadAction = { kind: "rename" | "delete"; thread: Thread };
type Thread = { id: string; name?: string; preview?: string; naming?: boolean };
type ThreadPage = { threads: Thread[]; olderBefore: string | null; pinned?: Thread[] };
type CasMember = { name: string; role: "creator" | "user" };
type CodexIdentity = { mode: "legacy" | "cas"; user: (CasMember & { id: string }) | null };
const THREAD_LIST_PATH = "/codex/threads?limit=40";
const ACTIVE_JOB_POLL_MS = 2200;
const IDLE_JOB_POLL_MS = 20_000;
const DASHBOARD_MEDIA_TYPE = "application/vnd.skillgx.dashboard+html";
const HTML_PREVIEW_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
  + "img-src data: blob:; font-src data: blob:; media-src data: blob:; base-uri 'none'; form-action 'none'";

function htmlPreviewDocument(source: string) {
  const markup = source.replace(/^\s*<!doctype\s+html\s*>/i, "");
  return `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">`
    + `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">${markup}`;
}

type CommandResult = { status?: string; exitCode?: number | null; durationMs?: number | null; output?: string; detailsDeferred?: boolean };
type WebFetchResult = { status: "running" | "success" | "timeout" | "denied" | "failed"; host?: string; durationMs?: number; httpStatus?: number };
type Item = CommandResult & { id: string; type: string; text?: string; phase?: string; content?: { type: string; text?: string }[]; command?: string; summary?: string[]; replyQuote?: string; webFetch?: WebFetchResult; attachments?: Artifact[] };
type Message = { id: string; turnId: string; kind: "user" | "assistant" | "operation" | "reasoning" | "webFetch"; text: string; phase?: string; summaryParts?: string[]; command?: CommandResult; attachments?: Artifact[]; replyQuote?: string | null; webFetch?: WebFetchResult };
type Approval = { approvalId: number | string; command?: string; reason?: string };
type ResolvedApproval = Approval & { decision: "accept" | "decline" };
type Artifact = WorkspaceFile;
type Reference = { kind: "file" | "thread"; value: string; label: string };
type Draft = { text: string; files: File[]; references: Reference[]; skills: SkillChoice[]; replyQuote?: string };
type PromptPayload = { text: string; display_text: string; thread_id: string | null; attachments: string[];
  file_references?: string[]; thread_references?: string[]; reply_quote?: string; skills?: Pick<SkillChoice, "id" | "version">[] };
type ContextUsage = { last: { totalTokens: number }; modelContextWindow: number | null };
type PlanStep = { step: string; status: "pending" | "inProgress" | "completed" };
type ModelUsage = { inputTokens: number; outputTokens: number; cachedTokens?: number; reasoningTokens?: number;
  tokensPerSecond: number; firstOutputMs?: number; reportedCalls: number; modelCalls: number };
const subagentStatus = {
  pendingInit: "准备中", running: "进行中", completed: "已完成", errored: "未完成",
  interrupted: "已停止", shutdown: "已关闭", notFound: "已离开",
} as const;
type SubagentStep = Pick<Item, "id" | "type" | "command" | "text" | "webFetch"> & CommandResult;
type Subagent = { id: string; task?: string; status: keyof typeof subagentStatus; result?: string; error?: string;
  activity?: TaskActivity; steps?: SubagentStep[] };
type TurnSummary = { status: string; elapsedMs: number; modelMs: number; modelCalls: number; toolMs: number; toolCalls: number; webFetchCalls?: number; webFetchMs?: number; usedSandbox?: boolean; isolatedWorkspace?: boolean; explicitDelivery?: boolean; deliveryIssue?: string; usage?: ModelUsage; diff?: string; plan?: PlanStep[]; approvals?: ResolvedApproval[]; subagents?: Subagent[] };
type Conversation = {
  thread: Thread;
  messages: Message[];
  artifacts: Artifact[];
  contextUsage: ContextUsage | null;
  summaries: Record<string, TurnSummary>;
  olderBefore?: string | null;
};
type JobStatus = Pick<CurrentTurn, "jobId" | "threadId" | "turnId" | "running"> & { preview: string };
type FileTabs = { files: Artifact[]; activePath: string | null };
type SteeringMessage = { itemId: string; text: string; attachments?: Artifact[]; replyQuote?: string | null };
type CurrentTurn = { jobId: string; threadId: string | null; turnId: string | null; text: string; running: boolean; startedAt?: number; attachments?: Artifact[]; replyQuote?: string | null; activity?: TaskActivity; steers?: SteeringMessage[]; subagents?: Subagent[] };
type Event = { cursor?: number | null; method: string; params: { threadId?: string; turnId?: string; startedAt?: number; summary?: TurnSummary; usage?: ModelUsage; text?: string; itemId?: string; delta?: string; summaryIndex?: number; item?: Item; turn?: { status?: string }; message?: string; files?: Artifact[]; tokenUsage?: ContextUsage; plan?: PlanStep[]; active?: boolean; attachments?: Artifact[]; replyQuote?: string | null; activity?: TaskActivity; steers?: SteeringMessage[]; approvals?: Approval[]; subagents?: Subagent[]; events?: Event[]; started?: boolean; historyRequired?: boolean } & Partial<Approval> };

const emptyDraft: Draft = { text: "", files: [], references: [], skills: [] };

function threadTitle(thread?: Thread | null) {
  return thread?.name || (thread?.naming ? "正在生成标题…" : thread?.preview) || "新对话";
}

const exploreTools = [
  { id: "aippt", label: "AIPPT", icon: "presentation" },
  { id: "drawing", label: "化机图纸校验", icon: "file-search" },
  { id: "procurement", label: "AI清标", icon: "list-checks" },
] as const satisfies readonly { id: ExploreTool; label: string; icon: ProductIconName }[];

function ArtifactIcon({ name, size = 18 }: { name: string; size?: number }) {
  const Icon = /\.(pptx?|odp)$/i.test(name) ? Presentation
    : /\.(xlsx?|csv|ods)$/i.test(name) ? FileSpreadsheet
    : /\.(png|jpe?g|gif|svg|webp)$/i.test(name) ? FileImage : FileText;
  return <Icon size={size} strokeWidth={1.65} aria-hidden="true" />;
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds / 60) % 60} 分`;
}

function workspacePath(href: string) {
  const raw = href.replace(/^sandbox:/, "");
  if (!raw.startsWith("/workspace/")) return null;
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function formatSandboxLinks(text: string) {
  // CommonMark only accepts a destination containing spaces inside angle brackets.
  return text.replace(/(\[[^\]\n]*\])\((sandbox:\/workspace\/[^)<>\n]+)\)/g,
    (original, label: string, path: string) => /\s/.test(path) ? `${label}(<${path}>)` : original);
}

function artifactReference(label: string, files: Artifact[]) {
  const path = workspacePath(label);
  const [match, duplicate] = files.filter((file) => path ? file.path === path || file.sourcePath === path : file.name === label);
  return duplicate ? undefined : match;
}

function markInlineFileReferences() {
  return (tree: Root) => {
    function walk(parent: Root | HastElement) {
      for (const child of parent.children) {
        if (child.type !== "element" || child.tagName === "a" || child.tagName === "pre") continue;
        if (child.tagName === "code") child.properties.inlineFileReference = true;
        else walk(child);
      }
    }
    walk(tree);
  };
}

function groupArtifacts(files: Artifact[], replies: string[]) {
  const linked = new Set(replies.flatMap((text) => Array.from(
    text.matchAll(/\]\(<?((?:sandbox:)?\/workspace\/[^)\n>]+)>?\)|`([^`\n]+)`/g),
    (match) => artifactReference(match[1] ?? match[2], files)?.path,
  )));
  let primary = files.filter((file) => linked.has(file.path));
  if (!primary.length) {
    primary = files.filter(({ path, sourcePath, name }) => (sourcePath ?? path) === `/workspace/${name}` &&
      /\.(?:docx|pptx|xlsx|pdf|html|zip|csv|png|jpe?g|webp|mp[34])$/i.test(name));
  }
  if (!primary.length) return { primary: files, secondary: [] };
  const selected = new Set(primary.map(({ path }) => path));
  return { primary, secondary: files.filter(({ path }) => !selected.has(path)) };
}

function newRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function commandStatus(command?: CommandResult) {
  if (command?.status === "declined") return "已拒绝";
  if (command?.exitCode != null) return command.exitCode === 0 ? "成功" : `失败 · 退出码 ${command.exitCode}`;
  if (command?.status === "failed") return "失败";
  return command?.status === "completed" ? "已完成" : "执行中";
}

function commandActivity(command: string) {
  if (/\b(?:ls|rg|find|stat|file)\b/.test(command) && !command.includes("<<")) return "正在检查文件";
  if (/\b(?:curl|wget)\b/.test(command)) return "正在请求外部资源";
  if (/\b(?:npm run build|vite build)\b/.test(command)) return "正在构建项目";
  if (/\b(?:pytest|npm test|vitest)\b/.test(command)) return "正在运行测试";
  if (/\b(?:codex-docx)\b/.test(command)) return "正在生成 Word 文档";
  if (/\bcodex-dashboard\b/.test(command)) return "正在生成交互看板";
  return "正在执行命令";
}

function announcedActivity(text: string) {
  const latest = text.trimEnd().slice(-450);
  if (/(?:让我|接下来|现在|我会|我来|我将|开始)[^。！？\n]{0,12}(?:修复|修正|修补)|\b(?:let me|i(?:'ll| will)|now)\s+(?:now\s+)?(?:fix|correct|repair)\b/i.test(latest)) return "正在修复问题";
  if (/(?:让我|接下来|现在|我会|我来|我将|开始)[^。！？\n]{0,12}(?:验证|复验|检查布局)|\b(?:let me|i(?:'ll| will)|now)\s+(?:now\s+)?(?:verify|validate|test)\b/i.test(latest)) return "正在验证结果";
  if (/(?:让我|接下来|现在|我会|我来|我将|开始)[^。！？\n]{0,12}(?:生成|构建)|\b(?:let me|i(?:'ll| will)|now)\s+(?:now\s+)?(?:build|generate)\b/i.test(latest)) return "正在准备生成内容";
  return null;
}

function groupMessages(messages: Message[]) {
  const groups: Message[][] = [];
  for (const message of messages) {
    if ((message.kind === "assistant" || message.kind === "reasoning") && !message.text.trim()) continue;
    const previous = groups.at(-1);
    if ((message.kind === "operation" || message.kind === "webFetch") &&
      previous?.[0].kind === message.kind && previous[0].turnId === message.turnId) {
      previous.push(message);
    } else {
      groups.push([message]);
    }
  }
  return groups;
}

function groupTurns(messages: Message[]) {
  const turns = new Map<string, Message[]>();
  for (const message of messages) {
    const turn = turns.get(message.turnId);
    if (turn) turn.push(message);
    else turns.set(message.turnId, [message]);
  }
  return [...turns];
}

function turnReply(messages: Message[], useLegacyFallback: boolean) {
  const latest = [...messages].reverse();
  const final = latest.find((message) => message.kind === "assistant" && message.text.trim() &&
    (message.phase === "finalAnswer" || message.phase === "final_answer"));
  if (final || !useLegacyFallback) return final;
  const last = latest.find((message) => message.kind !== "user" && message.text.trim());
  if (last?.kind !== "assistant" || last.phase) return undefined;
  if (messages.some(({ kind }) => kind === "operation") && announcedActivity(last.text)) return undefined;
  return last;
}

const webFetchLabels = {
  running: "正在读取网页", success: "已读取网页", timeout: "网页读取超时", denied: "网页访问被拒", failed: "网页读取失败",
};

function webFetchDuration(ms: number) {
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)} 秒` : duration(ms);
}

function WebFetchActivity({ messages, live, inline }: { messages: Message[]; live: boolean; inline: boolean }) {
  const reads = messages.flatMap(({ id, webFetch }) => webFetch ? [{ id, ...webFetch }] : []);
  if (!reads.length) return null;
  const active = live && reads.some(({ status }) => status === "running");
  const label = <><ProductIcon name="compass" size={15} /><span>{active ? "正在读取网页" : "网页读取"}</span>
    <small>{reads.length} 次</small></>;
  const list = <ul className="cdx-web-fetches cdx-activity-list" aria-label="网页读取详情">
      {reads.map(({ id, status, host, httpStatus, durationMs }) => <li key={id} data-status={status} className="cdx-web-fetch">
      <ProductIcon name="compass" size={15} />
      <span role="status">{status === "running" && !live ? "网页读取已停止" : webFetchLabels[status]}</span>
      {host && <span className="cdx-web-fetch-host" title={host}>{host}</span>}
      {httpStatus && <small>HTTP {httpStatus}</small>}
      {durationMs != null && <small>{webFetchDuration(durationMs)}</small>}
      </li>)}
    </ul>;
  if (inline) return <section className="cdx-activity"><div className="cdx-activity-caption">{label}</div>{list}</section>;
  return <details className="cdx-activity" data-active={active}>
    <summary><ChevronRight size={14} className="cdx-disclosure" aria-hidden="true" />{label}</summary>
    {list}
  </details>;
}

function CommandEntry({ message, running, detailPath }: { message: Message; running: boolean; detailPath?: string }) {
  const [details, setDetails] = useState<{ command: string; output?: string }>();
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [detailPath]);
  async function load() {
    if (!detailPath || details || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    try {
      const data = await api<{ command: string; output?: string }>(detailPath, { signal: controller.signal });
      if (!controller.signal.aborted) setDetails(data);
    } catch (reason) {
      if (!controller.signal.aborted) setError((reason as Error).message);
    } finally {
      if (request.current === controller) request.current = null;
    }
  }
  const { command, text } = message;
  const status = commandStatus(command);
  return <details className="cdx-operation cdx-command" onToggle={(event) => {
    if (event.currentTarget.open) void load();
  }}>
    <summary>
      <ChevronRight size={12} className="cdx-disclosure" aria-hidden="true" />
      <code>{text.trim().split(/\r?\n/, 1)[0]}</code>
      <small>{status === "执行中" && !running ? "未完成" : status}
        {command?.durationMs != null && ` · ${(command.durationMs / 1000).toFixed(1)} 秒`}</small>
    </summary>
    {detailPath && !details ? error ? <p role="alert">{error} <button type="button" onClick={() => void load()}>重试</button></p> :
      <p role="status">正在读取命令详情…</p> : <>
      <pre>{details?.command ?? text}</pre>
      {(details?.output || command?.output) && <pre className="cdx-command-output">{details?.output || command?.output}</pre>}
    </>}
  </details>;
}

function CommandActivity({ messages, running, inline = false, threadId, nativeTurnId }: {
  messages: Message[]; running: boolean; inline?: boolean; threadId?: string | null; nativeTurnId?: string;
}) {
  const active = running && messages.some(({ command }) => commandStatus(command) === "执行中");
  const activity = commandActivity(messages[0].text);
  const title = messages.every(({ text }) => commandActivity(text) === activity)
    ? activity.replace(/^正在/, "") : "命令活动";
  const label = <><Terminal size={15} aria-hidden="true" /><span>{title}</span>
    {messages.length > 1 && <small>{messages.length} 条命令</small>}
    {active && <small>执行中</small>}</>;
  const list = <div className="cdx-activity-list">
      {messages.map((message) => <CommandEntry key={message.id} message={message} running={running}
        detailPath={message.command?.detailsDeferred && threadId
          ? `/codex/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(nativeTurnId ?? message.turnId)}/commands/${encodeURIComponent(message.id)}`
          : undefined} />)}
    </div>;
  if (inline) return <section className="cdx-activity"><div className="cdx-activity-caption">{label}</div>{list}</section>;
  return <details className="cdx-activity" data-active={active}>
    <summary><ChevronRight size={14} className="cdx-disclosure" aria-hidden="true" />{label}</summary>
    {list}
  </details>;
}

function ReasoningActivity({ text, active, inline }: { text: string; active: boolean; inline: boolean }) {
  const label = <><Brain size={15} aria-hidden="true" /><span>思考摘要</span>{active && <small>更新中</small>}</>;
  const content = <div className="cdx-reasoning-content"><Markdown remarkPlugins={[remarkGfm]}>{text}</Markdown></div>;
  if (inline) return <section className="cdx-reasoning"><div className="cdx-activity-caption">{label}</div>{content}</section>;
  return <details className="cdx-operation cdx-reasoning" data-active={active}>
    <summary>
      <ChevronRight size={14} className="cdx-disclosure" aria-hidden="true" />{label}
    </summary>
    {content}
  </details>;
}

function ApprovalActivity({ approvals }: { approvals: ResolvedApproval[] }) {
  return <details className="cdx-activity">
    <summary><ChevronRight size={14} className="cdx-disclosure" aria-hidden="true" />
      <Shield size={15} aria-hidden="true" /><span>操作审批</span><small>{approvals.length} 项</small>
    </summary>
    <div className="cdx-activity-list">{approvals.map(({ approvalId, command, reason, decision }) =>
      <details className="cdx-operation cdx-command" key={approvalId}>
        <summary><ChevronRight size={12} className="cdx-disclosure" aria-hidden="true" />
          <code>{command?.split(/\r?\n/, 1)[0] ?? "工作区操作"}</code><small>{decision === "accept" ? "已允许" : "已拒绝"}</small>
        </summary>
        {reason && <p>{reason}</p>}{command && <pre>{command}</pre>}
      </details>)}</div>
  </details>;
}

function subagentTitle(agent: Subagent) {
  return agent.task?.split(/[\r\n。]/, 1)[0]?.trim() || "子任务";
}

function subagentStatusText({ activity, status }: Subagent) {
  return (status === "running" && activity ? taskActivities[activity]?.label : undefined) ?? subagentStatus[status];
}

function SubagentTranscript({ agent }: { agent: Subagent }) {
  const result = agent.status === "completed" ? agent.result : undefined;
  return <div className="cdx-subagent-transcript">
    {agent.steps?.map((step) => {
      const { id, type, text, command, webFetch, durationMs } = step;
      if (type === "reasoning") return <section className="cdx-subagent-reasoning" key={id}>
        <div className="cdx-subagent-caption"><Brain size={14} aria-hidden="true" />思考摘要</div>
        <div className="cdx-subagent-reasoning-preview">
          <Markdown allowedElements={[]} unwrapDisallowed>{text}</Markdown>
        </div>
      </section>;
      if (type === "commandExecution") {
        const status = commandStatus(step);
        return <div className="cdx-subagent-event" key={id}>
          <Terminal size={14} aria-hidden="true" />
          <code title={command}>{command || "执行命令"}</code>
          <small>{status === "执行中" && agent.status !== "running" ? "未完成" : status}
            {durationMs != null && <> · {webFetchDuration(durationMs)}</>}</small>
        </div>;
      }
      if (type === "webFetch" && webFetch) return <div className="cdx-subagent-event" key={id}>
        <ProductIcon name="compass" size={14} />
        <span title={webFetch.host}>{webFetch.host || "网页读取"}</span>
        <small>{webFetch.status === "running" && agent.status !== "running" ? "未完成" : webFetchLabels[webFetch.status]}</small>
      </div>;
      return <div className="cdx-subagent-commentary" key={id}>
        <div className="cdx-subagent-reasoning-preview"><Markdown allowedElements={[]} unwrapDisallowed>{text}</Markdown></div>
      </div>;
    })}
    {result && <section className="cdx-subagent-result">
      <div className="cdx-subagent-caption"><Check size={14} aria-hidden="true" />结果</div>
      <Markdown remarkPlugins={[remarkGfm]}>{result}</Markdown>
    </section>}
    {agent.error && <p className="cdx-subagent-error"><CircleAlert size={14} aria-hidden="true" />{agent.error}</p>}
  </div>;
}

function SubagentActivity({ agents }: { agents: Subagent[] }) {
  const active = agents.filter(({ status }) => status === "pendingInit" || status === "running").length;
  const completed = agents.filter(({ status }) => status === "completed").length;
  const progress = active ? `${active} 项进行中` : completed === agents.length
    ? `${completed} 项已完成` : `${agents.length - completed} 项未完成`;
  return <section className="cdx-subagents" aria-label="子 Agent">
    <div className="cdx-subagent-heading">
      <GitFork size={15} aria-hidden="true" /><span>子 Agent</span><small>{progress}</small>
    </div>
    <ul>
      {agents.map((agent) => {
        const hasTranscript = Boolean(agent.error || agent.steps?.length ||
          (agent.status === "completed" && agent.result));
        const row = <>
          <span className="cdx-subagent-title">{subagentTitle(agent)}</span>
          <small>{agent.status === "running" && <TaskActivityDot running />}{subagentStatusText(agent)}</small>
        </>;
        return <li key={agent.id}>
          {hasTranscript ? <details className="cdx-subagent">
            <summary className="cdx-subagent-row">
              <ChevronRight size={13} className="cdx-disclosure" aria-hidden="true" />{row}
            </summary>
            <SubagentTranscript agent={agent} />
          </details> : <div className="cdx-subagent-row">{row}</div>}
        </li>;
      })}
    </ul>
  </section>;
}

function TaskPlan({ steps }: { steps: PlanStep[] }) {
  const completed = steps.filter(({ status }) => status === "completed").length;
  return <details className="cdx-plan">
    <summary><ChevronRight size={14} className="cdx-disclosure" aria-hidden="true" />
      <ListChecks size={15} aria-hidden="true" />任务计划
      <small>{completed}/{steps.length}</small>
    </summary>
    <ol>{steps.map(({ step, status }, index) => <li key={index} data-status={status}
      aria-current={status === "inProgress" ? "step" : undefined}>
      {status === "completed" ? <Check size={14} role="img" aria-label="已完成" /> :
        <Circle size={11} role="img" aria-label={status === "inProgress" ? "进行中" : "待处理"} />}
      <span>{step}</span>
    </li>)}</ol>
  </details>;
}

function TurnReport({ summary, problem, hasFiles = false }: {
  summary?: TurnSummary; problem?: string; hasFiles?: boolean;
}) {
  const issue = summary?.deliveryIssue ?? problem;
  const stopped = summary?.status === "interrupted";
  const unfinished = summary?.status !== "completed" || Boolean(issue);
  const status = stopped ? "已停止" : summary?.deliveryIssue ? "交付未完成" : unfinished ? "未完成" : "已完成";
  const OutcomeIcon = stopped ? CircleStop : CircleAlert;
  const chevron = <ChevronRight className="cdx-disclosure" size={14} aria-hidden="true" />;
  return <details className="cdx-turn-report" data-outcome={stopped ? "stopped" : unfinished ? "incomplete" : undefined}>
    <summary title="运行详情">
      {chevron}
      {unfinished && <OutcomeIcon className="cdx-turn-outcome-icon" size={14} strokeWidth={1.65} aria-hidden="true" />}
      <span className="cdx-turn-status" role={unfinished ? "status" : undefined}>{status}</span>
      {summary && <>
        {unfinished && <span className="cdx-turn-meta-dot" aria-hidden="true">·</span>}
        <span>{duration(summary.elapsedMs)}</span>
      </>}
      {summary?.usedSandbox && <span className="cdx-sandbox-indicator" role="img" aria-label="使用了命令沙箱" title="使用了命令沙箱">
        <Box size={14} strokeWidth={1.65} aria-hidden="true" />
      </span>}
    </summary>
    {issue && <p className="cdx-turn-note">{issue}</p>}
    {unfinished && hasFiles && <p className="cdx-turn-note">已保留本轮生成的文件。</p>}
    {summary && <TurnStats summary={summary} />}
  </details>;
}

function UsageRows({ usage }: { usage: ModelUsage }) {
  return <>
    <div><dt>消耗合计</dt><dd>{(usage.inputTokens + usage.outputTokens).toLocaleString()} tokens</dd></div>
    <div><dt>输入 / 输出</dt><dd>{usage.inputTokens.toLocaleString()} / {usage.outputTokens.toLocaleString()}</dd></div>
    {usage.cachedTokens != null && <div><dt>输入中命中缓存</dt><dd>{usage.cachedTokens.toLocaleString()}</dd></div>}
    {usage.reasoningTokens != null && <div><dt>输出中用于推理</dt><dd>{usage.reasoningTokens.toLocaleString()}</dd></div>}
    <div><dt title="输出 token 数除以模型请求耗时，包含首段等待，不含工具执行">平均输出速度</dt><dd>{usage.tokensPerSecond.toLocaleString()} tokens/s</dd></div>
    {usage.firstOutputMs != null && <div><dt>平均首段输出</dt><dd>{(usage.firstOutputMs / 1000).toFixed(2)} 秒</dd></div>}
    {usage.reportedCalls < usage.modelCalls && <div><dt>已返回用量</dt><dd>{usage.reportedCalls} / {usage.modelCalls} 次请求</dd></div>}
  </>;
}

function ArtifactCards({ files, label, onOpen, onDownload, onToggle }: {
  files: Artifact[]; label: string; onOpen: (file: Artifact) => void; onDownload: (path: string) => void;
  onToggle: (anchor: HTMLElement) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const more = Math.max(0, files.length - 2);
  const extraId = useId();
  function card(file: Artifact) {
    const expired = fileExpired(file);
    return <article className="cdx-artifact" key={file.path}>
      <button type="button" className="cdx-artifact-open" disabled={expired}
        title={expired ? "文件已过期" : fileExpiryLabel(file) ?? file.name} onClick={() => onOpen(file)}>
        <span className="cdx-artifact-icon"><ArtifactIcon name={file.name} /></span>
        <span className="cdx-artifact-name"><strong>{file.name}</strong><small>{expired ? "文件已过期" :
          `${file.previewable ? "预览" : "下载"} · ${fileSize(file.size)}`}</small></span>
      </button>
      {file.previewable && !expired && <button type="button" className="cdx-artifact-download" aria-label={`下载 ${file.name}`}
        title="下载文件" onClick={() => onDownload(file.path)}><Download size={16} aria-hidden="true" /></button>}
    </article>;
  }
  return <section className="cdx-artifact-group" aria-label={label}>
    <div className="cdx-artifacts" data-single={files.length === 1}>
      {files.slice(0, 2).map(card)}
      {more > 0 && <button type="button" className="cdx-artifact-more" aria-expanded={expanded} aria-controls={extraId}
        title={expanded ? "收起更多文件" : `展开其余 ${more} 个文件`}
        aria-label={expanded ? "收起更多文件" : `展开其余 ${more} 个文件`}
        onClick={(event) => { onToggle(event.currentTarget); setExpanded(!expanded); }}>
        {expanded ? <ProductIcon name="chevron-up" size={15} /> : `+${more}`}
      </button>}
    </div>
    {more > 0 && <div id={extraId} className="cdx-artifacts cdx-artifact-extra" hidden={!expanded}>
      {expanded && files.slice(2).map(card)}
    </div>}
  </section>;
}

function TurnStats({ summary }: { summary: TurnSummary }) {
  return <dl className="cdx-turn-stats">
    <div><dt>模型请求</dt><dd>{summary.modelCalls} 次 · 累计 {duration(summary.modelMs)}</dd></div>
    <div><dt>命令执行</dt><dd>{summary.toolCalls} 条 · 累计 {duration(summary.toolMs)}</dd></div>
    {!!summary.webFetchCalls && <div><dt>网页读取</dt><dd>{summary.webFetchCalls} 次 · 累计 {webFetchDuration(summary.webFetchMs ?? 0)}</dd></div>}
    {summary.usage && <UsageRows usage={summary.usage} />}
  </dl>;
}

function ThemeToggle({ dark, onToggleTheme }: { dark: boolean; onToggleTheme: () => void }) {
  return <button type="button" className="cdx-theme-toggle" aria-label="深色主题" aria-pressed={dark}
    title={dark ? "切换到浅色主题" : "切换到深色主题"} onClick={onToggleTheme}>
    {dark ? <Sun size={19} strokeWidth={1.65} aria-hidden="true" /> : <Moon size={19} strokeWidth={1.65} aria-hidden="true" />}
  </button>;
}

export default function CodexPage() {
  const skillgo = useAuth();
  const [identity, setIdentity] = useState<CodexIdentity | null>(null);
  const [authError, setAuthError] = useState("");
  const [retry, setRetry] = useState(0);
  const [loginError] = useState(() => new URLSearchParams(window.location.search).get("cas") === "failed");
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has("cas")) {
      url.searchParams.delete("cas");
      window.history.replaceState(window.history.state, "", url);
    }
    const controller = new AbortController();
    function refreshIdentity() {
      void api<CodexIdentity>("/codex/auth/me", { signal: controller.signal, cache: "no-store" })
        .then((state) => { setIdentity(state); setAuthError(""); })
        .catch(() => { if (!controller.signal.aborted) setAuthError("暂时无法连接 Codex 登录服务"); });
    }
    function onVisible() {
      if (document.visibilityState === "visible") refreshIdentity();
    }
    refreshIdentity();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [retry]);
  const [dark, setDark] = useState(() => {
    try { return localStorage.getItem("skillgx:codex-theme") === "dark"; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem("skillgx:codex-theme", dark ? "dark" : "light"); } catch { /* Theme still works without storage. */ }
  }, [dark]);
  const onToggleTheme = () => setDark((current) => !current);
  const waiting = (!identity && !authError) || (identity?.mode === "legacy" && skillgo.loading);
  const cas = identity?.mode === "cas";
  const legacyUser = identity?.mode === "legacy" ? skillgo.user : null;
  const user = identity?.user ?? (legacyUser && { id: legacyUser.id, name: legacyUser.display_name });

  function logout() {
    if (!cas) { skillgo.logout(); return; }
    void api<{ redirect: string }>("/codex/auth/logout", { method: "POST" })
      .then(({ redirect }) => {
        setIdentity({ mode: "cas", user: null });
        window.location.assign(redirect);
      })
      .catch(() => setAuthError("退出失败，请重试"));
  }

  return <div className="codex-web" data-theme={dark ? "dark" : "light"}>
    {waiting ? <div className="cdx-loading" role="status">正在加载…</div> : user ?
      <Workspace key={user.id} userId={user.id} name={user.name} role={identity?.user?.role}
        authError={authError} logout={logout} dark={dark} onToggleTheme={onToggleTheme} /> :
      <main className="cdx-main cdx-guest" data-empty="true">
        <PlantScene />
        <header className="cdx-top"><ThemeToggle dark={dark} onToggleTheme={onToggleTheme} /></header>
        <h1>Codex</h1>
        <p>从一个问题开始，和 Codex 一起完成任务。</p>
        {authError && <p role="alert">{authError}</p>}
        {!authError && loginError && <p role="alert">公司登录未完成，请重新登录。</p>}
        {cas && !authError ? <a className="cdx-login" href="/api/v1/codex/auth/login">使用公司账号登录 <ChevronRight size={17} /></a>
          : identity?.mode === "legacy" ? <Link className="cdx-login" to="/login?source=codex">登录 <ChevronRight size={17} /></Link>
          : <button className="cdx-login" onClick={() => { setAuthError(""); setRetry((count) => count + 1); }}>重试</button>}
        <Link className="cdx-guest-link" to={cas ? "/app" : "/discover"}>{cas ? "SkillGo 工作台" : "浏览 SkillGo 技能"}</Link>
      </main>}
  </div>;
}

function CasMembersButton() {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController | null>(null);
  const [members, setMembers] = useState<CasMember[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => () => request.current?.abort(), []);

  function open() {
    dialog.current?.showModal();
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setMembers(null);
    setError("");
    void api<CasMember[]>("/codex/auth/members", { signal: controller.signal, cache: "no-store" })
      .then(setMembers)
      .catch((reason: Error) => { if (!controller.signal.aborted) setError(reason.message); });
  }

  return <>
    <button type="button" title="成员权限" aria-label="成员权限" onClick={open}><UsersRound size={16} /></button>
    <dialog ref={dialog} className="cdx-thread-dialog cdx-members-dialog" aria-labelledby="cdx-members-title"
      onClose={() => request.current?.abort()} onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
      <section>
        <header><h2 id="cdx-members-title">成员权限</h2><button type="button" aria-label="关闭" onClick={() => dialog.current?.close()}><X size={16} /></button></header>
        {error ? <p role="alert">{error}</p> : members ? <ul>{members.map((member) =>
          <li key={member.name}><span>{member.name}</span><small>{member.role}</small></li>)}</ul>
          : <p role="status">正在读取成员…</p>}
      </section>
    </dialog>
  </>;
}

function Workspace({ userId, name, role, authError, logout, dark, onToggleTheme }: {
  userId: string; name: string; role?: CasMember["role"]; authError: string; logout: () => void; dark: boolean; onToggleTheme: () => void;
}) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [pinnedThreads, setPinnedThreads] = useState<Thread[]>([]);
  const [openedThread, setOpenedThread] = useState<Thread | null>(null);
  const [pinError, setPinError] = useState("");
  const pendingPins = useRef(new Set<string>());
  const [olderThreadsBefore, setOlderThreadsBefore] = useState<string | null>(null);
  const [loadingOlderThreads, setLoadingOlderThreads] = useState(false);
  const [olderThreadsError, setOlderThreadsError] = useState(false);
  const olderThreadsPending = useRef(false);
  const keepThreadPages = useRef(false);
  const deletedThreads = useRef(new Set<string>());
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [pane, setPane] = useState<"chat" | "hub" | "projects" | ExploreTool>("chat");
  const [visitedTools, setVisitedTools] = useState<ExploreTool[]>([]);
  const exploreTitle = exploreTools.find((tool) => tool.id === pane)?.label;
  const chatOpen = pane === "chat";
  const hubOpen = pane === "hub";
  const projectsOpen = pane === "projects";
  const [hubVisited, setHubVisited] = useState(false);
  const [projectsVisited, setProjectsVisited] = useState(false);
  const [threadMenu, setThreadMenu] = useState<ThreadMenu | null>(null);
  const [threadAction, setThreadAction] = useState<ThreadAction | null>(null);
  const [threadName, setThreadName] = useState("");
  const [actionError, setActionError] = useState("");
  const [savingThread, setSavingThread] = useState(false);
  const actionDialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const viewRequest = useRef<AbortController | null>(null);
  const switchRequest = useRef<AbortController | null>(null);
  const [switchingThread, setSwitchingThread] = useState<string | null>(null);
  const [activeThreads, setActiveThreads] = useState<string[]>([]);
  const knownJobs = useRef<JobStatus[]>([]);
  const hasJobSnapshot = useRef(false);
  const refreshJobsNow = useRef<() => void>(() => {});
  const viewedThreadId = selected;
  const [messages, setMessages] = useState<Message[]>([]);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const tabsKey = `skillgx:preview-tabs:${userId}`;
  const [tabsByThread, setTabsByThread] = useState<Record<string, FileTabs>>(() => {
    try { return JSON.parse(sessionStorage.getItem(tabsKey) ?? "{}") ?? {}; } catch { return {}; }
  });
  const tabs = tabsByThread[viewedThreadId ?? "new"];
  const preview = tabs?.files.find(({ path }) => path === tabs.activePath) ?? null;
  const [loadedPreview, setRenderedPreview] = useState<{ path: string; type: string; url?: string; text?: string; html?: string; sheets?: TableSheet[] } | null>(null);
  const renderedPreview = loadedPreview?.path === preview?.path ? loadedPreview : null;
  const [showHtmlSource, setShowHtmlSource] = useState(false);
  const [previewWrap, setPreviewWrap] = useState(false);
  const [autoPreviewTurn, setAutoPreviewTurn] = useState<string | null>(null);
  const [previewFailure, setPreviewError] = useState<{ path: string; message: string } | null>(null);
  const previewError = previewFailure?.path === preview?.path ? previewFailure?.message : "";
  const [previewRevision, setPreviewRevision] = useState(0);
  const [previewWidth, setPreviewWidth] = useState<number | null>(() => {
    try { return Number(localStorage.getItem(`skillgx:preview-width:${userId}`)) || null; } catch { return null; }
  });
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const previewReturnFocus = useRef<HTMLElement | null>(null);
  const previewClose = useRef<HTMLButtonElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [workspacePanel, setWorkspacePanel] = useState<"file" | "tree" | null>(null);
  const [workspaceFiles, setWorkspaceFiles] = useState<Artifact[]>([]);
  const [workspaceFilesThread, setWorkspaceFilesThread] = useState<string | null>(null);
  const fileTreeRequest = useRef<AbortController | null>(null);
  const [referenceFiles, setReferenceFiles] = useState<{ threadId: string; files: Artifact[] } | null>(null);
  const [referenceLoading, setReferenceLoading] = useState(false);
  const [referenceError, setReferenceError] = useState("");
  const referenceRequest = useRef<AbortController | null>(null);
  const threadListRevision = useRef(0);
  const pinRevision = useRef(0);
  const [fileTreeError, setFileTreeError] = useState("");
  const [fileTreeLoading, setFileTreeLoading] = useState(false);
  const [referencesOpen, setReferencesOpen] = useState(false);
  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const [referenceQuery, setReferenceQuery] = useState("");
  const [referenceKind, setReferenceKind] = useState<Reference["kind"]>("file");
  const [taskPanel, setTaskPanel] = useState(false);
  const unreadKey = `skillgx:unread:${userId}`;
  const [unread, setUnread] = useState<string[]>(() => {
    try { const saved = JSON.parse(sessionStorage.getItem(unreadKey) ?? "[]"); return Array.isArray(saved) ? saved : []; }
    catch { return []; }
  });
  const [olderBefore, setOlderBefore] = useState<string | null | undefined>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const scrollRestore = useRef<{ height: number; top: number } | null>(null);
  const [forking, setForking] = useState(false);
  const [reviewDiff, setReviewDiff] = useState("");
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const draftKey = `skillgx:drafts:${userId}`;
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey) ?? "{}") as Record<string, string | Partial<Pick<Draft, "text" | "replyQuote" | "skills">>>;
      return Object.fromEntries(Object.entries(saved).map(([id, value]) => [id,
        typeof value === "string" ? { ...emptyDraft, text: value } : { ...emptyDraft, ...value },
      ]));
    } catch { return {}; }
  });
  const draftId = viewedThreadId ?? "new";
  const { text: draft, files, references, skills, replyQuote } = drafts[draftId] ?? emptyDraft;
  const [uploads, setUploads] = useState(() => new Map<File, UploadState>());
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const [running, setRunning] = useState(false);
  const viewingTask = running;
  const [starting, setStarting] = useState(false);
  const submitting = useRef<AbortSignal | null>(null);
  const [reading, setReading] = useState(true);
  const [turnReady, setTurnReady] = useState(false);
  const [error, setError] = useState("");
  const [sidebar, setSidebar] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);
  const [plan, setPlan] = useState<PlanStep[]>([]);
  const [compacting, setCompacting] = useState(false);
  const [inspectingImage, setInspectingImage] = useState(false);
  const [waitingForSandbox, setWaitingForSandbox] = useState(false);
  const [summaries, setSummaries] = useState<Record<string, TurnSummary>>({});
  const [turnErrors, setTurnErrors] = useState<Record<string, string>>({});
  const [liveUsage, setLiveUsage] = useState<{ turnId: string; usage: ModelUsage } | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [clock, setClock] = useState(Date.now);
  const [steering, setSteering] = useState(false);
  const steerAttempt = useRef<{ key: string; id: string } | null>(null);
  const [nativeActivity, setNativeActivity] = useState<TaskActivity | null>(null);
  const [liveSubagents, setLiveSubagents] = useState<Subagent[]>([]);
  const [followsLatest, setFollowsLatest] = useState(true);
  const scrollBody = useRef<HTMLDivElement>(null);
  const scrollContent = useRef<HTMLDivElement>(null);
  const scrollIntent = useRef(0);
  const followsTail = useRef(true);
  const [streamingItem, setStreamingItem] = useState<string | null>(null);
  const [reasoningItem, setReasoningItem] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [queuedSteer, setQueuedSteer] = useState<{ jobId: string; signal: AbortSignal; draft: Draft } | null>(null);
  const [canReconnect, setCanReconnect] = useState(false);
  const activeJob = useRef<string | null>(null);
  const nativeTurnIds = useRef(new Map<string, string>());
  const activeThread = useRef<string | null>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const viewedRef = useRef<string | null>(viewedThreadId);
  viewedRef.current = chatOpen ? viewedThreadId : null;

  useEffect(() => {
    const entry = (root: Document) => root.querySelector('script[type="module"][src]')?.getAttribute("src");
    const loaded = entry(document);
    if (!loaded || import.meta.env.DEV) return;
    const controller = new AbortController();
    let checking = false;
    let updateFound = false;
    async function checkRelease() {
      if (checking || updateFound || document.visibilityState === "hidden") return;
      checking = true;
      try {
        const response = await fetch("/codex", { cache: "no-store", signal: controller.signal });
        if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) return;
        const latest = entry(new DOMParser().parseFromString(await response.text(), "text/html"));
        if (latest && latest !== loaded && !controller.signal.aborted) {
          updateFound = true;
          setUpdateAvailable(true);
        }
      } catch { /* The page can still be used and a later check can retry. */ }
      finally { checking = false; }
    }
    window.addEventListener("focus", checkRelease);
    document.addEventListener("visibilitychange", checkRelease);
    window.addEventListener("pageshow", checkRelease);
    const timer = window.setInterval(checkRelease, 60_000);
    void checkRelease();
    return () => {
      controller.abort();
      window.removeEventListener("focus", checkRelease);
      document.removeEventListener("visibilitychange", checkRelease);
      window.removeEventListener("pageshow", checkRelease);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    function dismiss(target: Element | null) {
      if (!target?.closest(".cdx-reference-menu:not(.cdx-skill-picker), .cdx-reference-trigger")) setReferencesOpen(false);
      if (!target?.closest(".cdx-skill-picker, .cdx-skill-trigger")) setSkillPickerOpen(false);
      if (!target?.closest(".cdx-task-panel, .cdx-task-trigger")) setTaskPanel(false);
      document.querySelectorAll<HTMLDetailsElement>(".cdx-explore[open], .cdx-context[open], .cdx-reply-menu[open]").forEach((panel) => {
        if (!target || !panel.contains(target)) panel.open = false;
      });
    }
    function onPointer(event: PointerEvent) {
      if (event.target instanceof Element) dismiss(event.target);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) dismiss(null);
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  function updateDraft(change: (current: Draft) => Draft, key = draftId) {
    setDrafts((current) => {
      const next = change(current[key] ?? emptyDraft);
      const entries = Object.entries(current).filter(([id]) => id !== key);
      if (next.text || next.files.length || next.references.length || next.skills.length || next.replyQuote) entries.push([key, next]);
      return Object.fromEntries(entries.slice(-40));
    });
  }

  function setDraft(value: SetStateAction<string>) {
    updateDraft((current) => ({ ...current, text: typeof value === "function" ? value(current.text) : value }));
  }

  function addFiles(added: File[]) {
    if (uploading || starting || steering || !added.length) return;
    if (added.length + files.length > 6 || added.some((file) => file.size > 20 * 1024 * 1024)) {
      setError("每次最多添加 6 个附件，单个附件不超过 20 MiB。");
      return;
    }
    setError("");
    updateDraft((current) => ({ ...current, files: [...current.files, ...added] }));
  }

  async function uploadAttachment(file: File) {
    const existing = uploads.get(file)?.uploaded;
    if (existing) return existing;
    const update = (state: UploadState) => setUploads((current) => new Map(current).set(file, state));
    const body = new FormData();
    body.append("file", file);
    update({ progress: 0 });
    try {
      const uploaded = await apiUpload<Artifact>("/codex/files", body, (loaded, total) => {
        update({ progress: total ? Math.round(loaded / total * 100) : 0 });
      });
      update({ uploaded });
      return uploaded;
    } catch (reason) {
      update({ error: (reason as Error).message });
      throw reason;
    }
  }

  async function refreshWorkspaceFiles() {
    fileTreeRequest.current?.abort();
    setWorkspaceFiles([]);
    setFileTreeError("");
    if (!viewedThreadId) { setFileTreeLoading(false); return; }
    const controller = new AbortController();
    fileTreeRequest.current = controller;
    setFileTreeLoading(true);
    try {
      const files = await api<Artifact[]>(`/codex/files?thread_id=${encodeURIComponent(viewedThreadId)}`, { signal: controller.signal });
      if (!controller.signal.aborted) {
        setWorkspaceFiles(files);
        setWorkspaceFilesThread(viewedThreadId);
      }
    } catch (reason) {
      if (!controller.signal.aborted) setFileTreeError((reason as Error).message);
    } finally {
      if (!controller.signal.aborted) setFileTreeLoading(false);
    }
  }

  useEffect(() => {
    if (workspacePanel === "tree") void refreshWorkspaceFiles();
    return () => fileTreeRequest.current?.abort();
  }, [workspacePanel, viewedThreadId, running]);

  async function refreshReferences() {
    referenceRequest.current?.abort();
    setReferenceFiles(null);
    setReferenceError("");
    const threadId = viewedThreadId;
    if (!threadId) {
      setReferenceLoading(false);
      return;
    }
    const controller = new AbortController();
    referenceRequest.current = controller;
    setReferenceLoading(true);
    try {
      const files = await api<Artifact[]>(`/codex/files?referenceable=true&thread_id=${encodeURIComponent(threadId)}`, { signal: controller.signal });
      if (!controller.signal.aborted) setReferenceFiles({ threadId, files });
    } catch (reason) {
      if (!controller.signal.aborted) setReferenceError((reason as Error).message);
    } finally {
      if (!controller.signal.aborted) setReferenceLoading(false);
    }
  }

  function openReferences() {
    setSkillPickerOpen(false);
    setReferenceQuery("");
    setReferenceKind("file");
    setReferencesOpen(true);
    void refreshReferences();
  }

  function toggleSkill(skill: SkillChoice) {
    updateDraft((current) => {
      const selected = current.skills.some(({ id, version }) => id === skill.id && version === skill.version);
      const remaining = current.skills.filter(({ id }) => id !== skill.id);
      return { ...current, skills: selected ? remaining : [...remaining, skill].slice(0, 3) };
    });
  }

  function closeReferences() {
    setReferencesOpen(false);
    composer.current?.focus();
  }

  function chooseReference(reference: Reference) {
    updateDraft((current) => ({ ...current, text: current.text.replace(/@$/, ""), references: [...current.references, reference] }));
    closeReferences();
  }

  async function loadThreads(signal?: AbortSignal) {
    const revision = ++threadListRevision.current;
    const pinsAtStart = pinRevision.current;
    const page = await api<ThreadPage>(THREAD_LIST_PATH, { signal });
    if (signal?.aborted || revision !== threadListRevision.current) return;
    const latest = page.threads.filter(({ id }) => !deletedThreads.current.has(id));
    if (pinsAtStart === pinRevision.current)
      setPinnedThreads((page.pinned ?? []).filter(({ id }) => !deletedThreads.current.has(id)));
    if (keepThreadPages.current) {
      const latestIds = new Set(latest.map(({ id }) => id));
      setThreads((current) => [...latest, ...current.filter(({ id }) => !latestIds.has(id))
        .map((thread) => thread.naming ? { ...thread, naming: false } : thread)]);
    } else {
      setThreads(latest);
      setOlderThreadsBefore(page.olderBefore);
    }
  }

  async function loadOlderThreads() {
    if (!olderThreadsBefore || olderThreadsPending.current) return;
    olderThreadsPending.current = true;
    keepThreadPages.current = true;
    setLoadingOlderThreads(true);
    setOlderThreadsError(false);
    try {
      const page = await api<ThreadPage>(`${THREAD_LIST_PATH}&before=${encodeURIComponent(olderThreadsBefore)}`);
      setThreads((current) => {
        const present = new Set(current.map(({ id }) => id));
        return [...current, ...page.threads.filter(({ id }) => !present.has(id) && !deletedThreads.current.has(id))];
      });
      setOlderThreadsBefore(page.olderBefore);
    } catch {
      setOlderThreadsError(true);
    } finally {
      olderThreadsPending.current = false;
      setLoadingOlderThreads(false);
    }
  }

  async function setThreadPinned(thread: Thread, pinned: boolean) {
    if (pendingPins.current.has(thread.id)) return;
    setThreadMenu(null);
    pendingPins.current.add(thread.id);
    setPinError("");
    try {
      await api(`/codex/threads/${encodeURIComponent(thread.id)}/pin`, {
        method: "PATCH", body: JSON.stringify({ pinned }),
      });
      ++pinRevision.current;
      setPinnedThreads((current) => {
        const others = current.filter(({ id }) => id !== thread.id);
        return pinned && !deletedThreads.current.has(thread.id) ? [thread, ...others] : others;
      });
    } catch (reason) {
      setPinError((reason as Error).message);
    } finally {
      pendingPins.current.delete(thread.id);
    }
  }

  const naming = threads.some((thread) => thread.naming);
  useEffect(() => {
    if (!naming) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadThreads().catch(() => {});
    }, 2500);
    return () => window.clearInterval(timer);
  }, [naming]);

  useEffect(() => {
    try {
      sessionStorage.setItem(draftKey, JSON.stringify(Object.fromEntries(
        Object.entries(drafts).filter(([, entry]) => entry.text || entry.replyQuote || entry.skills.length)
          .map(([id, { text, replyQuote, skills }]) => [id, { text, replyQuote, skills }]))));
    } catch { /* Draft remains in this page. */ }
  }, [draftKey, drafts]);

  useEffect(() => {
    if (chatOpen && viewedThreadId && document.hasFocus()) setUnread((current) => current.filter((id) => id !== viewedThreadId));
    setReferencesOpen(false);
    setSkillPickerOpen(false);
  }, [viewedThreadId, chatOpen]);

  useEffect(() => {
    try { sessionStorage.setItem(unreadKey, JSON.stringify(unread.slice(-40))); } catch { /* Keep page state. */ }
  }, [unread, unreadKey]);

  useEffect(() => {
    const dialog = actionDialog.current;
    if (threadAction && dialog && !dialog.open) dialog.showModal();
  }, [threadAction]);

  useEffect(() => {
    if (!threadMenu) return;
    const closeOnOutside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest(".cdx-thread-actions, .cdx-thread-more")) {
        setThreadMenu(null);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setThreadMenu(null);
      threadMenu.trigger.focus();
    };
    const close = () => setThreadMenu(null);
    document.addEventListener("pointerdown", closeOnOutside);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", close);
    };
  }, [threadMenu]);

  function cancelThreadSwitch() {
    switchRequest.current?.abort();
    switchRequest.current = null;
    setSwitchingThread(null);
  }

  function openView(threadId: string | null) {
    cancelThreadSwitch();
    viewRequest.current?.abort();
    submitting.current = null;
    const controller = new AbortController();
    viewRequest.current = controller;
    setPane("chat");
    setSidebar(false);
    setThreadMenu(null);
    setTaskPanel(false);
    setWorkspacePanel(null);
    setReviewDiff("");
    referenceRequest.current?.abort();
    setReferenceFiles(null);
    setReferenceLoading(false);
    setReferencesOpen(false);
    setSelected(threadId);
    setMessages([]);
    setOlderBefore(null);
    setLoadingOlder(false);
    setArtifacts([]);
    scrollRestore.current = null;
    setContextUsage(null);
    setPlan([]);
    setCanReconnect(false);
    setSummaries({});
    setTurnErrors({});
    setLiveUsage(null);
    setPreviewExpanded(false);
    setAutoPreviewTurn(null);
    setUploading(false);
    setStarting(false);
    setError("");
    finishWatching();
    return controller.signal;
  }

  function newConversation() {
    openView(null);
    setReading(false);
    composer.current?.focus();
  }

  function attachSkillHubFile(file: File) {
    if ((drafts.new?.files.length ?? 0) >= 6) throw new Error("新对话已有 6 个待发送附件。");
    updateDraft((current) => ({ ...current, files: [...current.files, file] }), "new");
    newConversation();
  }

  function openThreadAction(kind: ThreadAction["kind"], thread: Thread) {
    setThreadMenu(null);
    setThreadName((thread.name || thread.preview || "").slice(0, 120));
    setActionError("");
    setThreadAction({ kind, thread });
  }

  async function submitThreadAction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!threadAction || savingThread) return;
    const { kind, thread } = threadAction;
    const path = `/codex/threads/${encodeURIComponent(thread.id)}`;
    setSavingThread(true);
    setActionError("");
    try {
      if (kind === "rename") {
        const updated = await api<Thread>(path, { method: "PATCH", body: JSON.stringify({ name: threadName.trim() }) });
        ++threadListRevision.current;
        setThreads((current) => current.map((entry) => entry.id === thread.id ? { ...entry, name: updated.name } : entry));
        setPinnedThreads((current) => current.map((entry) => entry.id === thread.id ? { ...entry, name: updated.name } : entry));
        setOpenedThread((current) => current?.id === thread.id ? { ...current, name: updated.name } : current);
      } else {
        const deletion = await api<{ filesUnlinked?: string[]; filesRetained?: number }>(path, { method: "DELETE" });
        const unlinked = new Set(deletion?.filesUnlinked ?? []);
        deletedThreads.current.add(thread.id);
        ++threadListRevision.current;
        setThreads((current) => current.filter(({ id }) => id !== thread.id));
        setPinnedThreads((current) => current.filter(({ id }) => id !== thread.id));
        setUnread((current) => current.filter((id) => id !== thread.id));
        setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== thread.id).map(([id, draft]) =>
          [id, { ...draft, references: draft.references.filter(({ kind, value }) => kind === "thread" ? value !== thread.id : !unlinked.has(value)) }])));
        setTabsByThread((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== thread.id).map(([id, tabs]) => {
          const files = tabs.files.filter(({ path }) => !unlinked.has(path));
          return [id, { files, activePath: unlinked.has(tabs.activePath ?? "") ? files[0]?.path ?? null : tabs.activePath }];
        })));
        referenceRequest.current?.abort();
        setReferencesOpen(false);
        setReferenceFiles(null);
        if (workspacePanel === "tree" && viewedThreadId !== thread.id) void refreshWorkspaceFiles();
        if (selected === thread.id || viewedThreadId === thread.id) newConversation();
        if (deletion?.filesRetained) setError(`对话已删除，有 ${deletion.filesRetained} 个文件因为版本变更或清理失败而保留。`);
      }
      setThreadAction(null);
    } catch (reason) {
      setActionError((reason as Error).message);
    } finally {
      setSavingThread(false);
    }
  }

  const applyRefreshedHistory = useEffectEvent((threadId: string, recent: Conversation) => {
    if (viewedRef.current !== threadId || reading || loadingOlder || submitting.current || activeJob.current ||
        knownJobs.current.some((job) => job.threadId === threadId && job.running)) return;
    const overlap = recent.olderBefore ? messages.findIndex((message) => message.turnId === recent.olderBefore) : -1;
    const earlier = overlap < 0 ? [] : messages.slice(0, overlap);
    const earlierTurns = new Set(earlier.map(({ turnId }) => turnId));
    const earlierSummaries = Object.fromEntries(Object.entries(summaries).filter(([id]) => earlierTurns.has(id)));
    setMessages([...earlier, ...recent.messages]);
    setArtifacts([...artifacts.filter(({ turnId }) => turnId && earlierTurns.has(turnId)), ...recent.artifacts]);
    setSummaries({ ...earlierSummaries, ...recent.summaries });
    setContextUsage(recent.contextUsage);
    if (overlap < 0) setOlderBefore(recent.olderBefore);
  });

  useEffect(() => {
    const controller = new AbortController();
    const signal = openView(null);
    void loadThreads(controller.signal).catch((reason: Error) => {
      if (!controller.signal.aborted) setError(reason.message);
    });
    void resumeConversation(null, signal);
    let timer: number | undefined;
    let statusRequest: AbortController | null = null;
    let historyRequest: AbortController | null = null;
    let recovering = false;

    function refreshHistory(reloadSidebar: boolean) {
      const threadId = viewedRef.current;
      const view = viewRequest.current?.signal;
      const shouldRead = threadId && view && !view.aborted && !activeJob.current && !submitting.current &&
        !knownJobs.current.some((job) => job.threadId === threadId && job.running);
      if (!reloadSidebar && !shouldRead) return;
      historyRequest?.abort();
      const request = new AbortController();
      historyRequest = request;
      if (reloadSidebar) void loadThreads(request.signal).catch(() => {});
      if (shouldRead) {
        void readConversation(threadId, request.signal).then((recent) => {
          if (!request.signal.aborted && !view.aborted) applyRefreshedHistory(threadId, recent);
        }).catch(() => {});
      }
    }

    async function refreshJobs() {
      if (controller.signal.aborted || document.visibilityState !== "visible" || statusRequest) return;
      window.clearTimeout(timer);
      const request = new AbortController();
      statusRequest = request;
      try {
        const finished = await syncJobs(request.signal);
        if (!request.signal.aborted) {
          if (recovering || finished.includes(viewedRef.current ?? "")) refreshHistory(recovering);
          recovering = false;
        }
      } catch { /* The next poll can restore sidebar status. */ }
      finally {
        if (statusRequest === request) {
          statusRequest = null;
          if (!controller.signal.aborted && document.visibilityState === "visible") {
            const busy = submitting.current || knownJobs.current.some((job) => job.running);
            timer = window.setTimeout(refreshJobs, busy ? ACTIVE_JOB_POLL_MS : IDLE_JOB_POLL_MS);
          }
        }
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === "visible") {
        recovering = true;
        void refreshJobs();
      } else {
        window.clearTimeout(timer);
        statusRequest?.abort();
        statusRequest = null;
        historyRequest?.abort();
      }
    }

    refreshJobsNow.current = () => { void refreshJobs(); };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onVisibilityChange);
    void refreshJobs();
    return () => {
      controller.abort();
      statusRequest?.abort();
      historyRequest?.abort();
      refreshJobsNow.current = () => {};
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onVisibilityChange);
      viewRequest.current?.abort();
      switchRequest.current?.abort();
      referenceRequest.current?.abort();
      window.clearTimeout(timer);
    };
  }, []);

  useLayoutEffect(() => { jumpToLatest(); }, [viewedThreadId]);
  useEffect(() => {
    const body = scrollBody.current;
    const content = scrollContent.current;
    if (!body || !content) return;
    const observer = new ResizeObserver(() => {
      if (!body.clientHeight) return;
      if (followsTail.current) body.scrollTop = body.scrollHeight;
    });
    observer.observe(body);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!running || startedAt === null) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, startedAt]);

  useEffect(() => {
    try { sessionStorage.setItem(tabsKey, JSON.stringify(tabsByThread)); } catch { /* This tab can still use its local state. */ }
  }, [tabsByThread, tabsKey]);

  useEffect(() => {
    if (previewWidth === null) return;
    try { localStorage.setItem(`skillgx:preview-width:${userId}`, String(previewWidth)); } catch { /* Storage can be disabled. */ }
  }, [previewWidth, userId]);

  function jumpToLatest() {
    scrollIntent.current = 0;
    followsTail.current = true;
    setFollowsLatest(true);
    const body = scrollBody.current;
    if (body) body.scrollTop = body.scrollHeight;
  }

  function markScrollIntent(towardOlder = false) {
    scrollIntent.current = performance.now() + 1200;
    if (towardOlder && scrollBody.current?.scrollTop) followsTail.current = false;
  }

  function preserveDisclosurePosition(summary: HTMLElement) {
    const body = scrollBody.current;
    if (!body) return;
    const before = summary.getBoundingClientRect().top;
    followsTail.current = false;
    markScrollIntent();
    requestAnimationFrame(() => {
      if (scrollBody.current !== body || !body.contains(summary)) return;
      body.scrollTop += summary.getBoundingClientRect().top - before;
      const follows = body.scrollHeight - body.clientHeight - body.scrollTop <= 48;
      followsTail.current = follows;
      setFollowsLatest(follows);
    });
  }

  function showPreview(file: Artifact | null, threadId = viewedThreadId ?? "new") {
    if (file && threadId === (viewedThreadId ?? "new")) {
      setWorkspacePanel("file");
      if (document.activeElement instanceof HTMLElement && !document.activeElement.closest(".cdx-preview"))
        previewReturnFocus.current = document.activeElement;
      if (window.matchMedia("(max-width: 1000px)").matches)
        requestAnimationFrame(() => previewClose.current?.focus({ preventScroll: true }));
    }
    setTabsByThread((current) => {
      const existing = current[threadId] ?? { files: [], activePath: null };
      const files = file && !existing.files.some(({ path }) => path === file.path) ?
        [...existing.files.slice(-7), file] : existing.files;
      const entries = Object.entries(current).filter(([id]) => id !== threadId).slice(-19);
      return { ...Object.fromEntries(entries), [threadId]: { files, activePath: file?.path ?? null } };
    });
  }

  function closeWorkspacePreview() {
    if (reviewDiff && (preview || workspacePanel === "tree")) {
      setReviewDiff("");
      return;
    }
    setPreviewExpanded(false);
    setWorkspacePanel(null);
    setReviewDiff("");
    showPreview(null);
    previewReturnFocus.current?.focus({ preventScroll: true });
  }

  function togglePreviewWidth() {
    setPreviewExpanded((expanded) => !expanded);
    requestAnimationFrame(() => previewClose.current?.focus({ preventScroll: true }));
  }

  const autoOpenDelivery = useEffectEvent((file: Artifact) => {
    setReviewDiff("");
    showPreview(file);
  });

  useEffect(() => {
    if (!autoPreviewTurn || running) return;
    if (chatOpen && viewedThreadId && summaries[autoPreviewTurn]?.status === "completed") {
      const files = artifacts.filter(({ turnId }) => turnId === autoPreviewTurn);
      const replies = messages.filter(({ kind, turnId }) => kind === "assistant" && turnId === autoPreviewTurn);
      const { primary } = groupArtifacts(files, replies.map(({ text }) => text));
      const file = [...primary, ...files].find((entry) => entry.previewable && !fileExpired(entry));
      if (file) autoOpenDelivery(file);
    }
    setAutoPreviewTurn(null);
  }, [artifacts, autoPreviewTurn, chatOpen, messages, running, summaries, viewedThreadId]);

  function closePreviewTab(path: string) {
    const threadId = viewedThreadId ?? "new";
    setTabsByThread((current) => {
      const existing = current[threadId];
      if (!existing) return current;
      const index = existing.files.findIndex((file) => file.path === path);
      const files = existing.files.filter((file) => file.path !== path);
      const activePath = existing.activePath === path ? files[Math.min(index, files.length - 1)]?.path ?? null : existing.activePath;
      return { ...current, [threadId]: { files, activePath } };
    });
  }

  useEffect(() => {
    setRenderedPreview(null);
    setShowHtmlSource(false);
    setPreviewError(null);
    setZoom(1);
    if (!preview) return;
    let active = true;
    let objectUrl: string | undefined;
    const controller = new AbortController();
    apiBlob(`/codex/files/preview?path=${encodeURIComponent(preview.path)}`, { signal: controller.signal }).then(async (blob) => {
      if (blob.type === "application/vnd.skillgo.table+json") {
        const sheets = JSON.parse(await blob.text()) as TableSheet[];
        if (active) setRenderedPreview({ path: preview.path, type: blob.type, sheets });
        return;
      }
      if (blob.type.startsWith("text/plain")) {
        const text = await blob.text();
        const html = /\.html$/i.test(preview.name) ? htmlPreviewDocument(text) : undefined;
        if (active) setRenderedPreview({ path: preview.path, type: blob.type, text, html });
        return;
      }
      if (!active) return;
      objectUrl = URL.createObjectURL(blob.type === DASHBOARD_MEDIA_TYPE
        ? new Blob([blob], { type: "text/html;charset=utf-8" })
        : blob);
      setRenderedPreview({ path: preview.path, url: objectUrl, type: blob.type });
    }).catch((reason: Error) => {
      if (active) setPreviewError({ path: preview.path, message: reason.message });
    });
    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [preview, previewRevision]);

  useEffect(() => {
    setPreviewWrap(false);
  }, [preview?.path]);

  async function readConversation(threadId: string, signal?: AbortSignal, excludeTurn?: string | null, before?: string): Promise<Conversation> {
    const result = await api<Thread & { turns: { id: string; items: Item[] }[]; artifacts?: Artifact[]; contextUsage?: ContextUsage; turnSummaries?: Record<string, TurnSummary>; attachments?: Record<string, Artifact[]>; olderBefore?: string | null }>(
      `/codex/threads/${encodeURIComponent(threadId)}?limit=22&compact_commands=true${before ? `&before=${encodeURIComponent(before)}` : ""}`, { signal });
    const messages = result.turns.filter(({ id }) => id !== excludeTurn).flatMap(({ id: turnId, items }) =>
      items.map((item): Message => ({ id: item.id, turnId,
        kind: item.type === "userMessage" ? "user" : item.type === "reasoning" ? "reasoning" :
          item.type === "commandExecution" ? "operation" : item.type === "webFetch" ? "webFetch" : "assistant",
        command: item.type === "commandExecution" ? item : undefined,
        webFetch: item.webFetch,
        phase: item.phase,
        replyQuote: item.replyQuote,
        attachments: item.attachments ?? (item.type === "userMessage" && item === items.find((entry) => entry.type === "userMessage")
          ? result.attachments?.[turnId] : undefined),
        text: item.command || (item.text ?? item.content?.map((entry) => entry.text || "").join("\n") ?? ""),
      })).filter((message) => message.text || message.attachments?.length || message.webFetch));
    return {
      thread: { id: threadId, name: result.name, preview: result.preview },
      messages,
      artifacts: (result.artifacts || []).filter(({ turnId }) => turnId !== excludeTurn),
      contextUsage: result.contextUsage ?? null,
      summaries: result.turnSummaries ?? {},
      olderBefore: result.olderBefore,
    };
  }

  function showConversation(threadId: string, result: Conversation) {
    setOpenedThread(result.thread);
    setMessages(result.messages);
    setOlderBefore(result.olderBefore);
    setArtifacts(result.artifacts);
    setContextUsage(result.contextUsage);
    setPlan([]);
    setSummaries(result.summaries);
    setTurnErrors({});
    setLiveUsage(null);
    scrollIntent.current = 0;
    followsTail.current = true;
    setFollowsLatest(true);
    setSelected(threadId);
    setSidebar(false);
  }

  function reportViewError(message: string) {
    setError(message);
  }

  useLayoutEffect(() => {
    const saved = scrollRestore.current;
    const body = scrollBody.current;
    if (!saved || !body) return;
    scrollRestore.current = null;
    body.scrollTop = saved.top + body.scrollHeight - saved.height;
  }, [messages]);

  async function loadOlder() {
    const cursor = olderBefore;
    const signal = viewRequest.current?.signal;
    const id = viewedThreadId;
    if (!id || !cursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const next = await readConversation(id, signal, undefined, cursor);
      if (signal?.aborted || viewedRef.current !== id) return;
      const body = scrollBody.current;
      if (body) scrollRestore.current = { height: body.scrollHeight, top: body.scrollTop };
      followsTail.current = false;
      setFollowsLatest(false);
      setMessages((current) => [...next.messages, ...current]);
      setArtifacts((current) => [...next.artifacts, ...current]);
      setSummaries((current) => ({ ...next.summaries, ...current }));
      setOlderBefore(next.olderBefore);
    } catch (reason) { if (!signal?.aborted && viewedRef.current === id) reportViewError((reason as Error).message); }
    finally { if (!signal?.aborted) setLoadingOlder(false); }
  }

  async function forkAt(turnId?: string) {
    if (!viewedThreadId || running || reading || uploading || forking) return;
    setForking(true);
    setThreadMenu(null);
    try {
      const thread = await api<Thread>(`/codex/threads/${encodeURIComponent(viewedThreadId)}/fork`, {
        method: "POST", body: JSON.stringify({ turn_id: turnId }),
      });
      setThreads((current) => [thread, ...current.filter(({ id }) => id !== thread.id)]);
      await select(thread);
    } catch (reason) { reportViewError((reason as Error).message); }
    finally { setForking(false); }
  }

  async function select(thread: Thread) {
    if (thread.id === switchingThread) return;
    if (thread.id === selected) {
      cancelThreadSwitch();
      setPane("chat");
      setSidebar(false);
      setThreadMenu(null);
      return;
    }
    cancelThreadSwitch();
    const request = new AbortController();
    switchRequest.current = request;
    setSwitchingThread(thread.id);
    try {
      const view = await readConversationView(thread.id, request.signal);
      if (request.signal.aborted || deletedThreads.current.has(thread.id)) return;
      const signal = openView(thread.id);
      if (view.history) showConversation(thread.id, view.history);
      setReading(false);
      if (view.current?.running) void watchTurn(view.current, signal);
    } catch (reason) {
      if (!request.signal.aborted) setError((reason as Error).message);
    } finally {
      if (switchRequest.current === request) cancelThreadSwitch();
    }
  }

  async function syncJobs(signal: AbortSignal) {
    const previous = knownJobs.current;
    const current = await api<JobStatus[]>("/codex/turns", { signal });
    if (signal.aborted) return [];
    const local = knownJobs.current;
    const byId = new Map(local.map((job) => [job.jobId, job]));
    const finished = current.flatMap(({ jobId, threadId, running }) => {
      const earlier = byId.get(jobId);
      return threadId && !running && (earlier?.running || (!earlier && hasJobSnapshot.current)) ? [threadId] : [];
    });
    const serverIds = new Set(current.map(({ jobId }) => jobId));
    const newLocalJobs = local.filter((job) => !previous.includes(job) && !serverIds.has(job.jobId));
    knownJobs.current = [...current.map((job) => {
      const remembered = byId.get(job.jobId);
      return remembered?.running === false && job.running ? remembered : job;
    }), ...newLocalJobs];
    hasJobSnapshot.current = true;
    setActiveThreads(knownJobs.current.flatMap(({ threadId, running }) => threadId && running ? [threadId] : []));
    setThreads((threads) => {
      const present = new Set(threads.map(({ id }) => id));
      const added: Thread[] = current.flatMap(({ threadId, turnId, preview }) =>
        threadId && turnId && !present.has(threadId) && !deletedThreads.current.has(threadId)
          ? [{ id: threadId, preview, naming: true }] : []);
      return added.length ? [...added, ...threads] : threads;
    });
    const unreadThreads = finished.filter((id) => id !== viewedRef.current);
    if (unreadThreads.length) setUnread((unread) => [...new Set([...unread, ...unreadThreads])]);
    return finished;
  }

  function update(event: Event, turnId: string) {
    const { method, params } = event;
    if (method === "turn/completed" || method === "error") {
      const thread = activeThread.current;
      knownJobs.current = knownJobs.current.map((job) => job.jobId === turnId ? { ...job, running: false } : job);
      if (thread) setActiveThreads((current) => current.filter((id) => id !== thread));
      if (thread && (thread !== viewedRef.current || !document.hasFocus())) {
        setUnread((current) => [...new Set([...current, thread])]);
      }
    }
    if (method === "web/started") {
      if (params.turnId) {
        const nativeId = params.turnId;
        nativeTurnIds.current.set(turnId, nativeId);
        setMessages((current) => current.filter(({ turnId }) => turnId !== nativeId));
        setArtifacts((current) => current.filter(({ turnId }) => turnId !== nativeId));
      }
      activeThread.current = params.threadId ?? null;
      setSelected(params.threadId ?? null);
      if (params.threadId) {
        const threadId = params.threadId;
        knownJobs.current = knownJobs.current.map((job) => job.jobId === turnId ?
          { ...job, threadId, turnId: params.turnId ?? null } : job);
        setActiveThreads((active) => active.includes(threadId) ? active : [...active, threadId]);
        setThreads((current) => current.some((thread) => thread.id === threadId)
          ? current : [{ id: threadId, naming: true }, ...current]);
      }
      if (params.attachments?.length) {
        setMessages((current) => current.map((message) => message.id === turnId ? { ...message, attachments: params.attachments } : message));
      }
      setTurnReady(true);
      if (params.startedAt != null) setStartedAt(params.startedAt);
      setStreamingItem(null);
      setReasoningItem(null);
    } else if (method === "web/turnActivity" && params.activity) {
      setNativeActivity(params.activity);
    } else if (method === "web/subagents" && params.subagents) {
      setLiveSubagents(params.subagents);
    } else if (method === "web/vision") {
      setInspectingImage(Boolean(params.active));
    } else if (method === "web/sandboxQueue") {
      setWaitingForSandbox(Boolean(params.active));
    } else if (method === "web/modelUsage" && params.usage) {
      setLiveUsage({ turnId, usage: params.usage });
    } else if (method === "web/turnSummary" && params.summary) {
      const summary = params.summary;
      setSummaries((current) => ({ ...current, [turnId]: summary }));
    } else if (method === "web/steer" && params.itemId && params.text) {
      appendSteer({ itemId: params.itemId, text: params.text, attachments: params.attachments, replyQuote: params.replyQuote }, turnId);
    } else if (method === "thread/tokenUsage/updated" && params.tokenUsage) {
      setContextUsage(params.tokenUsage);
    } else if (method === "turn/plan/updated" && params.plan) {
      setPlan(params.plan);
    } else if (params.item?.type === "contextCompaction") {
      setCompacting(method === "item/started");
    } else if (method === "item/started" && params.item?.type === "reasoning") {
      const { id, summary } = params.item;
      setReasoningItem(id);
      if (summary?.length) setMessages((current) => [...current.filter((entry) => entry.id !== id),
        { id, turnId, kind: "reasoning", text: summary.filter(Boolean).join("\n\n"), summaryParts: summary }]);
    } else if (method === "item/reasoning/summaryTextDelta" && params.itemId && params.delta) {
      const id = params.itemId;
      const index = params.summaryIndex ?? 0;
      if (!Number.isInteger(index) || index < 0 || index > 256) return;
      setReasoningItem(id);
      setMessages((current) => {
        const existing = current.find((message) => message.id === id);
        const summaryParts = [...(existing?.summaryParts ?? [])];
        summaryParts[index] = (summaryParts[index] ?? "") + params.delta;
        const message: Message = { id, turnId, kind: "reasoning", text: summaryParts.filter(Boolean).join("\n\n"), summaryParts };
        return existing ? current.map((entry) => entry.id === id ? message : entry) : [...current, message];
      });
    } else if (method === "item/completed" && params.item?.type === "reasoning") {
      const { id, summary } = params.item;
      setReasoningItem((current) => current === id ? null : current);
      const text = summary?.filter(Boolean).join("\n\n") ?? "";
      if (text.trim()) {
        const message: Message = { id, turnId, kind: "reasoning", text };
        setMessages((current) => current.some((entry) => entry.id === id) ?
          current.map((entry) => entry.id === id ? message : entry) : [...current, message]);
      }
    } else if (method === "item/started" && params.item?.type === "agentMessage") {
      const { id, phase, text } = params.item;
      if (text) setStreamingItem(id);
      setMessages((current) => current.some((item) => item.id === id) ? current :
        [...current, { id, turnId, text: text ?? "", kind: "assistant", phase }]);
    } else if (method === "item/agentMessage/delta" && params.itemId) {
      const id = params.itemId;
      const delta = params.delta ?? "";
      if (delta.trim()) setStreamingItem(id);
      setMessages((current) => current.some((item) => item.id === id) ?
        current.map((item) => item.id === id ? { ...item, text: item.text + delta } : item) :
        [...current, { id, turnId, text: delta, kind: "assistant" }]);
    } else if (method === "item/completed" && params.item?.type === "agentMessage") {
      const message: Message = { id: params.item.id, turnId, text: params.item.text || "", kind: "assistant", phase: params.item.phase };
      setStreamingItem((current) => current === message.id ? null : current);
      setMessages((current) => current.some(({ id }) => id === message.id) ?
        current.map((item) => item.id === message.id ? message : item) : [...current, message]);
    } else if ((method === "item/started" || method === "item/completed") && params.item?.type === "webFetch" && params.item.webFetch) {
      const item = params.item;
      const message: Message = { id: item.id, turnId, text: "", kind: "webFetch", webFetch: item.webFetch };
      setMessages((current) => current.some(({ id }) => id === message.id) ?
        current.map((entry) => entry.id === message.id ? message : entry) : [...current, message]);
    } else if ((method === "item/started" || method === "item/completed") && params.item?.type === "commandExecution") {
      const item = params.item;
      const message: Message = { id: item.id, turnId, text: item.command || "执行命令", kind: "operation", command: item };
      setMessages((current) => current.some(({ id }) => id === message.id) ?
        current.map((entry) => entry.id === message.id ? message : entry) : [...current, message]);
    } else if (method === "web/artifacts" && params.files?.length) {
      const files = params.files.map((file) => ({ ...file, turnId }));
      setArtifacts((current) => [...current.filter((item) => item.turnId !== turnId || !files.some((file) => item.path === file.path)), ...files]);
      setAutoPreviewTurn(turnId);
    } else if (method === "web/approval" && params.approvalId !== undefined) {
      setApprovals((current) => [...current.filter(({ approvalId }) => approvalId !== params.approvalId), params as Approval]);
    } else if (method === "web/approvalResolved") {
      setApprovals((current) => current.filter(({ approvalId }) => approvalId !== params.approvalId));
    } else if (method === "web/replayTruncated") {
      if (params.activity) setNativeActivity(params.activity);
      if (params.approvals) setApprovals(params.approvals);
      if (params.plan) setPlan(params.plan);
      if (params.subagents) setLiveSubagents(params.subagents);
      for (const item of params.steers ?? []) appendSteer(item, turnId);
      setError("部分早期实时事件已过期。任务完成后可从历史查看完整对话。");
    } else if (method === "error" || (method === "turn/completed" && params.turn?.status === "failed")) {
      const message = params.message || "Codex 没有完成这次任务。";
      setTurnErrors((current) => ({ ...current, [turnId]: message }));
    }
  }

  function appendSteer({ itemId, text, attachments, replyQuote }: SteeringMessage, turnId: string) {
    setMessages((current) => current.some((entry) => entry.id === itemId) ? current :
      [...current, { id: itemId, turnId, kind: "user", text, attachments, replyQuote }]);
  }

  async function followJob(jobId: string, signal: AbortSignal) {
    let cursor = 0;
    let terminal = false;
    let historyRequired = false;
    const readEvent = (event: Event) => {
      if (signal.aborted) return;
      if (event.cursor != null) {
        if (event.cursor <= cursor) return;
        cursor = event.cursor;
      }
      if (event.method === "web/replaySnapshot") {
        historyRequired ||= Boolean(event.params.historyRequired);
        setMessages((messages) => messages.filter((entry) => entry.turnId !== jobId || entry.id === jobId));
        setArtifacts((files) => files.filter((entry) => entry.turnId !== jobId));
        setStreamingItem(null);
        setReasoningItem(null);
        for (const record of event.params.events ?? []) readEvent(record);
        for (const steer of event.params.steers ?? []) appendSteer(steer, jobId);
        setApprovals(event.params.approvals ?? []);
        setPlan(event.params.plan ?? []);
        setLiveSubagents(event.params.subagents ?? []);
        setTurnReady(Boolean(event.params.started));
        if (event.params.activity) setNativeActivity(event.params.activity);
        return;
      }
      if (event.method === "web/replayTruncated") historyRequired = true;
      if (event.method === "turn/completed" || event.method === "error") terminal = true;
      update(event, jobId);
    };
    let lastError: unknown;
    for (const delay of [0, 1000, 3000]) {
      if (terminal || signal.aborted) return historyRequired;
      setReconnecting(Boolean(delay));
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (signal.aborted) return historyRequired;
      try {
        await apiNdjson<Event>(`/codex/turns/${jobId}/events?after=${cursor}`, { signal }, (event) => {
          readEvent(event);
          if (!signal.aborted) setReconnecting(false);
        });
        if (terminal) return historyRequired;
      } catch (reason) {
        lastError = reason;
        if (reason instanceof ApiError && reason.status < 500 && ![404, 408, 429].includes(reason.status)) throw reason;
      }
    }
    throw lastError ?? new Error("任务仍可能在后台运行，请重新连接查看进度。");
  }

  async function restoreFinishedTurn(jobId: string, threadId: string | null, signal: AbortSignal) {
    const turnId = nativeTurnIds.current.get(jobId);
    if (!threadId || !turnId || signal.aborted) return false;
    const history = await readConversation(threadId, signal);
    const summary = history.summaries[turnId];
    if (signal.aborted || !summary) return false;
    const items = history.messages.filter((message) => message.turnId === turnId).map((message) => ({ ...message, turnId: jobId }));
    if (items.length) setMessages((current) => [...current.filter((message) => ![turnId, jobId].includes(message.turnId)), ...items]);
    const files = history.artifacts.filter((file) => file.turnId === turnId).map((file) => ({ ...file, turnId: jobId }));
    setArtifacts((current) => [...current.filter((file) => ![turnId, jobId].includes(file.turnId ?? "")), ...files]);
    setSummaries((current) => ({ ...current, [jobId]: summary }));
    setContextUsage(history.contextUsage);
    if (files.length && summary.status === "completed") setAutoPreviewTurn(jobId);
    knownJobs.current = knownJobs.current.map((job) => job.jobId === jobId ? { ...job, running: false } : job);
    setActiveThreads((current) => current.filter((id) => id !== threadId));
    setError("");
    return true;
  }

  function finishWatching() {
    setApprovals([]);
    setTurnReady(false);
    setSteering(false);
    setCompacting(false);
    setInspectingImage(false);
    setWaitingForSandbox(false);
    setStreamingItem(null);
    setReasoningItem(null);
    setNativeActivity(null);
    setLiveSubagents([]);
    setReconnecting(false);
    setRunning(false);
    activeJob.current = null;
    activeThread.current = null;
    setStartedAt(null);
  }

  async function watchTurn(current: CurrentTurn, signal: AbortSignal) {
    if (signal.aborted) return;
    const id = current.jobId;
    const { threadId, turnId, running, text } = current;
    if (turnId) nativeTurnIds.current.set(id, turnId);
    knownJobs.current = [...knownJobs.current.filter(({ jobId }) => jobId !== id),
      { jobId: id, threadId, turnId, running, preview: text.slice(0, 160) }];
    refreshJobsNow.current();
    setMessages((messages) => [...messages.filter(({ turnId }) => turnId !== id),
      { id, turnId: id, kind: "user", text: current.text, attachments: current.attachments, replyQuote: current.replyQuote }]);
    setArtifacts((files) => files.filter(({ turnId }) => turnId !== id));
    activeJob.current = id;
    activeThread.current = current.threadId;
    setStartedAt(current.startedAt ?? Date.now());
    setTurnReady(Boolean(current.turnId && current.running));
    setNativeActivity(current.activity ?? null);
    setLiveSubagents(current.subagents ?? []);
    setRunning(true);
    setReading(false);
    try {
      const needsHistory = await followJob(id, signal);
      if (needsHistory) await restoreFinishedTurn(id, activeThread.current ?? threadId, signal).catch(() => false);
      if (!signal.aborted) void loadThreads().catch(() => {});
    } catch (reason) {
      if (!signal.aborted && !(await restoreFinishedTurn(id, activeThread.current ?? threadId, signal).catch(() => false)) &&
          !signal.aborted) {
        setError((reason as Error).message);
        setCanReconnect(true);
      }
    } finally {
      if (!signal.aborted) finishWatching();
    }
  }

  async function readConversationView(threadId: string | null, signal: AbortSignal) {
    const query = threadId ? "?thread_id=" + encodeURIComponent(threadId) : "";
    const current = await api<CurrentTurn | null>("/codex/turns/current" + query, { signal });
    const id = threadId ?? current?.threadId;
    if (!id || signal.aborted) return { id, current, history: null };
    try {
      const history = await readConversation(id, signal, current?.running ? current.turnId : null);
      return { id, current, history };
    } catch (reason) {
      if (!current?.running || !(reason instanceof ApiError && reason.status === 404)) throw reason;
      return { id, current, history: null };
    }
  }

  async function resumeConversation(threadId: string | null, signal: AbortSignal) {
    setReading(true);
    setError("");
    setCanReconnect(false);
    try {
      const { id, current, history } = await readConversationView(threadId, signal);
      if (signal.aborted) return;
      if (id && history) showConversation(id, history);
      else if (id) setSelected(id);
      if (current?.running) await watchTurn(current, signal);
    } catch (reason) {
      if (!signal.aborted) {
        setError((reason as Error).message);
        setCanReconnect(true);
      }
    } finally {
      if (!signal.aborted) setReading(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const signal = viewRequest.current?.signal;
    const jobId = activeJob.current;
    if (running && reconnecting && jobId && signal && !signal.aborted) {
      if (!queuedSteer && (draft.trim() || files.length || references.length || replyQuote)) {
        setQueuedSteer({ jobId, signal, draft: { text: draft.trim(), files, references, replyQuote, skills } });
      }
      return;
    }
    void submitTurn(draft.trim(), files, references, replyQuote, skills);
  }

  useEffect(() => {
    if (!queuedSteer) return;
    if (queuedSteer.signal.aborted || queuedSteer.jobId !== activeJob.current || !running) {
      setQueuedSteer(null);
      if (!queuedSteer.signal.aborted) setError((current) => current || "任务已结束，补充内容仍保留在草稿中。");
      return;
    }
    if (reconnecting || !turnReady || steering || starting || uploading || nativeActivity === "finishing") return;
    setQueuedSteer(null);
    const next = queuedSteer.draft;
    void submitTurn(next.text, next.files, next.references, next.replyQuote, next.skills);
  }, [queuedSteer, running, reconnecting, turnReady, steering, starting, uploading, nativeActivity]);

  async function submitTurn(text: string, attachmentsToSend: File[] = [], selectedReferences: Reference[] = [], quotedReply?: string,
    selectedSkills: SkillChoice[] = emptyDraft.skills) {
    const signal = viewRequest.current?.signal;
    if (!signal || signal.aborted || (!text && !attachmentsToSend.length && !selectedReferences.length && !selectedSkills.length && !quotedReply) ||
        reading || uploading || submitting.current || switchRequest.current) return;
    const draftKey = selected ?? "new";
    const clearSubmittedDraft = (current: Draft) => current.text.trim() === text &&
      current.files === attachmentsToSend && current.references === selectedReferences && current.skills === selectedSkills &&
      current.replyQuote === quotedReply ? emptyDraft : current;
    if (running) {
      const jobId = activeJob.current;
      if (!(text || attachmentsToSend.length || selectedReferences.length || quotedReply) ||
        !turnReady || !jobId || steering || nativeActivity === "finishing") return;
      submitting.current = signal;
      setSteering(true);
      setError("");
      try {
        setUploading(attachmentsToSend.length > 0);
        const attachments: Artifact[] = [];
        for (const file of attachmentsToSend) {
          if (signal.aborted) return;
          attachments.push(await uploadAttachment(file));
        }
        if (signal.aborted) return;
        const displayText = [text, ...selectedReferences.map(({ label }) => "@" + label)].filter(Boolean).join("\n");
        const payload = {
          job_id: jobId, text, display_text: displayText, reply_quote: quotedReply,
          attachments: attachments.map(({ path }) => path),
          file_references: selectedReferences.filter(({ kind }) => kind === "file").map(({ value }) => value),
          thread_references: selectedReferences.filter(({ kind }) => kind === "thread").map(({ value }) => value),
        };
        const key = JSON.stringify(payload);
        if (steerAttempt.current?.key !== key) steerAttempt.current = { key, id: newRequestId() };
        await api("/codex/turns/steer", { method: "POST",
          body: JSON.stringify({ ...payload, request_id: steerAttempt.current.id }), signal });
        steerAttempt.current = null;
        if (signal.aborted) return;
        updateDraft((current) => clearSubmittedDraft(current) === emptyDraft
          ? { ...emptyDraft, skills: current.skills } : current, draftKey);
        setUploads((current) => new Map([...current].filter(([file]) => !attachmentsToSend.includes(file))));
        setReferencesOpen(false);
        jumpToLatest();
      } catch (reason) {
        if (!signal.aborted) setError((reason as Error).message);
      } finally {
        if (submitting.current === signal) submitting.current = null;
        if (!signal.aborted) {
          setSteering(false);
          setUploading(false);
        }
      }
      return;
    }
    setError("");
    setCanReconnect(false);
    setPlan([]);
    const startThread = selected;
    const jobId = newRequestId();
    submitting.current = signal;
    refreshJobsNow.current();
    setStarting(true);
    try {
      setUploading(attachmentsToSend.length > 0);
      const attachments: Artifact[] = [];
      for (const file of attachmentsToSend) {
        if (signal.aborted) return;
        attachments.push(await uploadAttachment(file));
      }
      if (signal.aborted) return;
      setUploading(false);
      const prompt = [text || (selectedSkills.length ? "请使用所选 Skill。需要任务目标或附件时，请告诉我。" : "请阅读并概括这些附件及引用。"), attachments.length ?
        "附件路径如下。若生成可下载文件，请用 sandbox:/workspace/ 路径提供 Markdown 链接。\n" + attachments.map(({ path }) => path).join("\n") : ""].filter(Boolean).join("\n\n");
      const displayText = [text, ...selectedReferences.map(({ label }) => "@" + label),
        selectedSkills.length ? `Skill · ${selectedSkills.map(({ name, version }) => `${name} ${version}`).join("、")}` : ""].filter(Boolean).join("\n");
      const payload: PromptPayload = { thread_id: startThread, text: prompt, display_text: displayText || "请阅读附件",
        attachments: attachments.map(({ path }) => path), reply_quote: quotedReply,
        file_references: selectedReferences.filter(({ kind }) => kind === "file").map(({ value }) => value),
        thread_references: selectedReferences.filter(({ kind }) => kind === "thread").map(({ value }) => value),
        skills: selectedSkills.map(({ id, version }) => ({ id, version })) };
      const current = await api<CurrentTurn>("/codex/turns?detached=true", {
        method: "POST", body: JSON.stringify({ ...payload, request_id: jobId }), signal,
      });
      if (signal.aborted) return;
      updateDraft(clearSubmittedDraft, draftKey);
      setUploads((current) => new Map([...current].filter(([file]) => !attachmentsToSend.includes(file))));
      setReferencesOpen(false);
      setSkillPickerOpen(false);
      jumpToLatest();
      void watchTurn(current, signal);
    } catch (reason) {
      if (!signal.aborted) setError((reason as Error).message);
    } finally {
      if (submitting.current === signal) submitting.current = null;
      if (!signal.aborted) {
        setStarting(false);
        setUploading(false);
        composer.current?.focus();
      }
    }
  }

  async function retryAttachment(file: File) {
    const signal = viewRequest.current?.signal;
    if (!signal || signal.aborted || uploading || steering || starting) return;
    setUploading(true);
    try { await uploadAttachment(file); if (!signal.aborted) setError(""); }
    catch (reason) { if (!signal.aborted) setError((reason as Error).message); }
    finally { if (!signal.aborted) setUploading(false); }
  }

  async function approve(approval: Approval, decision: "accept" | "decline") {
    const signal = viewRequest.current?.signal;
    const jobId = activeJob.current;
    if (!jobId || !signal || signal.aborted) return;
    try {
      await api("/codex/approvals", { method: "POST", signal,
        body: JSON.stringify({ job_id: jobId, request_id: approval.approvalId, decision }) });
      if (!signal.aborted) setApprovals((current) => current.filter(({ approvalId }) => approvalId !== approval.approvalId));
    } catch (reason) {
      if (!signal.aborted) setError((reason as Error).message);
    }
  }

  async function stopTurn() {
    const jobId = activeJob.current;
    const signal = viewRequest.current?.signal;
    if (!jobId || !signal) return;
    try {
      const query = new URLSearchParams({ job_id: jobId });
      await api(`/codex/turns/interrupt?${query}`, { method: "POST", signal });
    } catch (reason) {
      if (!signal.aborted) setError((reason as Error).message);
    }
  }

  async function download(path: string) {
    try {
      const url = URL.createObjectURL(await apiBlob(`/codex/files/download?path=${encodeURIComponent(path)}`));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = path.split("/").at(-1) || "artifact";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) {
      reportViewError((reason as Error).message);
    }
  }

  function openArtifact(file: Artifact) {
    if (fileExpired(file)) return;
    setReviewDiff("");
    if (file.previewable) showPreview(file);
    else void download(file.path);
  }

  function renderArtifacts(files: Artifact[], turnId?: string, reply?: Message, hasProcessFiles = false) {
    const summary = turnId ? visibleSummaries[turnId] : undefined;
    const problem = summary?.deliveryIssue ?? (turnId ? turnErrors[turnId] : undefined);
    const canContinue = selected && turnId === latestTurn && recoverable && !running && !canReconnect;
    const interrupted = summary?.status === "interrupted";
    const unfinished = interrupted || summary?.status === "failed" || Boolean(problem);
    if (!files.length && !unfinished && !summary && !reply) return null;
    return <div className="cdx-deliverables" data-actions-only={!summary && !files.length && !unfinished}>
      {files.length > 0 && <ArtifactCards files={files} label={unfinished ? "本轮保留的文件" : "交付文件"}
        onOpen={openArtifact} onDownload={download} onToggle={preserveDisclosurePosition} />}
      {(summary || reply || unfinished) && <footer className="cdx-turn-footer">
        {(summary || unfinished) && <TurnReport summary={summary} problem={problem} hasFiles={files.length > 0 || hasProcessFiles} />}
        {(reply || summary?.diff || summary && turnId && !unfinished) && <details className="cdx-reply-menu">
          <summary aria-label="回复操作" title="回复操作"><MoreHorizontal size={17} aria-hidden="true" /></summary>
          <div className="cdx-reply-popover">
            {reply && <button type="button" disabled={running || uploading} onClick={(event) => {
              event.currentTarget.closest("details")?.removeAttribute("open");
              updateDraft((current) => ({ ...current, replyQuote: reply.text.trim().slice(0, 4000) }));
              composer.current?.focus({ preventScroll: true });
            }}><MessageSquareText size={15} />引用回复</button>}
            {summary?.diff && <button type="button" onClick={(event) => {
              event.currentTarget.closest("details")?.removeAttribute("open");
              setReviewDiff(summary.diff ?? "");
            }}><Layers3 size={15} />查看本轮改动</button>}
            {summary && turnId && !unfinished && <button type="button" disabled={running || uploading || forking} onClick={(event) => {
              event.currentTarget.closest("details")?.removeAttribute("open");
              void forkAt(nativeTurnIds.current.get(turnId) ?? turnId);
            }}><GitFork size={15} />从此处分支</button>}
          </div>
        </details>}
      </footer>}
      {canContinue && <div className="cdx-recovery-row">
        <button className="cdx-recover" type="button" disabled={composerBusy || reading}
          title="继续上一轮，保留已生成的文件和当前草稿"
          onClick={() => void submitTurn("请继续上一轮未完成的任务。先检查已有结果，仅补做未完成的步骤，保留已生成的可用文件。")}>
          继续任务<ArrowRight size={14} aria-hidden="true" />
        </button>
      </div>}
    </div>;
  }

  function renderMessage(group: Message[], turnFiles: Artifact[], live: boolean) {
    const [message] = group;
    if (message.kind === "user") return <div className="cdx-user">
      {message.replyQuote && <div className="cdx-sent-quote"><span><Markdown allowedElements={[]} unwrapDisallowed>{message.replyQuote}</Markdown></span></div>}
      {message.attachments?.length ? <>
        {message.text.split(/\n\n(?:附件路径如下。|以下是用户主动选择的引用。)/, 1)[0]}
        <div className="cdx-message-attachments">{message.attachments.map((file) =>
          <MessageAttachment key={file.path} file={file} onOpen={() => openArtifact(file)} />)}</div>
      </> : message.text}
    </div>;
    if (message.kind === "reasoning") return <ReasoningActivity text={message.text} active={live && reasoningItem === message.id} inline={!live} />;
    if (message.kind === "operation") return <CommandActivity messages={group} running={live} inline={!live} threadId={selected}
      nativeTurnId={nativeTurnIds.current.get(message.turnId)} />;
    if (message.kind === "webFetch") return <WebFetchActivity messages={group} live={live} inline={!live} />;
    return <div className="cdx-assistant" data-streaming={live && streamingItem === message.id}>
      <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[markInlineFileReferences]}
        urlTransform={(url) => url.startsWith("sandbox:/workspace/") ? url : defaultUrlTransform(url)}
        components={{ code: ({ children, className, node }) => {
          const file = node?.properties.inlineFileReference && typeof children === "string"
            ? artifactReference(children, turnFiles) : undefined;
          if (!file) return <code className={className}>{children}</code>;
          return <button className="cdx-artifact-link cdx-inline-artifact" type="button"
            title={fileExpired(file) ? "文件已过期" : fileExpiryLabel(file) ?? file.name} disabled={fileExpired(file)}
            onClick={() => openArtifact(file)}><ArtifactIcon name={file.name} size={14} /><code>{file.name}</code></button>;
        }, a: ({ href, children }) => {
          const path = href ? workspacePath(href) : null;
          if (!path) return <a href={href}>{children}</a>;
          const archived = artifactReference(path, turnFiles) ?? visibleArtifacts.find((item) => item.path === path);
          if (!archived && visibleSummaries[message.turnId]?.isolatedWorkspace) return <span>{children}</span>;
          const file = archived ?? { path, name: path.split("/").at(-1) || "文件", size: 0,
            previewable: /\.(docx|pptx|pdf|svg|png|jpg|jpeg|gif|webp)$/i.test(path) };
          const label = typeof children === "string" && workspacePath(children) ? file.name : children;
          return <button className="cdx-artifact-link cdx-inline-artifact" type="button" disabled={fileExpired(file)}
            title={fileExpired(file) ? "文件已过期" : fileExpiryLabel(file)}
            onClick={() => openArtifact(file)}><FileText size={14} />{label}</button>;
        } }}>{formatSandboxLinks(message.text)}</Markdown>
    </div>;
  }

  function renderTurnTimeline(entries: Message[], turnFiles: Artifact[], processFiles: Artifact[], live: boolean) {
    const sections: Message[][] = [];
    let gathered: Message[] = [];
    for (const entry of entries) {
      if (entry.kind === "user") {
        if (gathered.length) sections.push(gathered);
        sections.push([entry]);
        gathered = [];
      } else {
        gathered.push(entry);
      }
    }
    if (gathered.length) sections.push(gathered);
    const lastActivity = sections.map(([first]) => first.kind !== "user").lastIndexOf(true);
    if (lastActivity < 0 && processFiles.length) sections.push([]);
    return sections.map((section, index) => {
      const first = section[0];
      if (first?.kind === "user") return <Fragment key={first.id}>{renderMessage(section, turnFiles, live)}</Fragment>;
      const groups = groupMessages(section);
      const files = index === lastActivity || !first ? processFiles : [];
      if (!groups.length && !files.length) return null;
      const commands = section.filter(({ kind }) => kind === "operation").length;
      const pages = section.filter(({ kind }) => kind === "webFetch").length;
      const activityLabels = [
        commands > 0 && `${commands} 条命令`,
        pages > 0 && `${pages} 次网页读取`,
        section.some(({ kind }) => kind === "reasoning") && "思考",
        files.length > 0 && `${files.length} 个过程文件`,
      ].filter(Boolean);
      const timeline = <div className="cdx-turn-timeline">
        {groups.map((group) => <Fragment key={group[0].id}>{renderMessage(group, turnFiles, live)}</Fragment>)}
        {files.length > 0 && <div className="cdx-process-files">
          <div className="cdx-activity-caption"><FolderOpen size={15} aria-hidden="true" />过程文件</div>
          <ArtifactCards files={files} label="过程文件" onOpen={openArtifact} onDownload={download} onToggle={preserveDisclosurePosition} />
        </div>}
      </div>;
      const key = first?.id ?? "process-files";
      if (live) return <Fragment key={key}>{timeline}</Fragment>;
      return <details className="cdx-turn-process" key={key}>
        <summary><ChevronRight className="cdx-disclosure" size={14} aria-hidden="true" />
          <span>执行过程</span><small>{activityLabels.join(" · ") || "进度更新"}</small>
        </summary>
        {timeline}
      </details>;
    });
  }

  const visibleMessages = messages;
  const visibleArtifacts = artifacts;
  const visibleSummaries = summaries;
  const turns = groupTurns(visibleMessages);
  const currentCommand = messages.find((message) => message.turnId === activeJob.current &&
    message.kind === "operation" && commandStatus(message.command) === "执行中");
  const fetchingPage = messages.some((message) => message.turnId === activeJob.current && message.webFetch?.status === "running");
  const latestReply = [...messages].reverse().find((message) =>
    message.turnId === activeJob.current && message.kind === "assistant" && message.text.trim());
  const activeStep = plan.find(({ status }) => status === "inProgress");
  const activity = reconnecting ? { text: "正在重新连接", icon: RotateCw } :
    approvals.length ? { text: "等待你的审批", icon: Shield, paused: true } :
    waitingForSandbox ? { text: "命令沙箱排队中", icon: Terminal, paused: true } :
    inspectingImage ? { text: "正在识别图片", icon: FileImage } :
    nativeActivity && nativeActivity !== "thinking" && taskActivities[nativeActivity]
      ? { text: nativeActivity === "running_command" && currentCommand ? commandActivity(currentCommand.text) :
        taskActivities[nativeActivity].label, native: nativeActivity } :
    compacting ? { text: "正在压缩上下文", icon: Layers3 } :
    streamingItem ? { text: "正在输出回复", icon: MessageSquareText } :
    currentCommand ? { text: commandActivity(currentCommand.text), icon: Terminal } :
    fetchingPage ? { text: "正在读取网页", icon: Search } :
    reasoningItem ? { text: "正在思考", icon: Brain } :
    activeStep ? { text: activeStep.step, icon: ListChecks } :
    { text: turnReady ? announcedActivity(latestReply?.text ?? "") ?? taskActivities.thinking.label : taskActivities.starting.label,
      native: turnReady ? "thinking" as const : "starting" as const };
  const ActivityIcon = activity.icon;
  const unplaced = visibleArtifacts.filter((file) => !visibleMessages.some((message) => message.turnId === file.turnId));

  const contextPercent = contextUsage?.modelContextWindow ?
    Math.min(100, Math.round(contextUsage.last.totalTokens / contextUsage.modelContextWindow * 100)) : null;

  const latestTurn = [...messages].reverse().find((message) => message.kind === "user")?.turnId;
  const modelUsage = latestTurn ? summaries[latestTurn]?.usage ??
    (liveUsage?.turnId === latestTurn ? liveUsage.usage : null) : null;

  const pinnedIds = new Set(pinnedThreads.map(({ id }) => id));
  const sidebarThreads = [...pinnedThreads, ...threads.filter(({ id }) => !pinnedIds.has(id))];
  const currentThread = sidebarThreads.find((thread) => thread.id === selected) ??
    (openedThread?.id === selected ? openedThread : null);
  const title = currentThread ? threadTitle(currentThread) : "";
  const empty = !visibleMessages.length && !viewingTask && !reading;
  const workspacePanelOpen = chatOpen && (Boolean(reviewDiff) || workspacePanel === "tree" || Boolean(preview));
  const canSend = Boolean(draft.trim() || files.length || references.length || replyQuote || (!viewingTask && skills.length));
  const composerBusy = starting || uploading || steering || switchingThread !== null;
  const conversationFiles = viewedThreadId && workspaceFilesThread === viewedThreadId ? workspaceFiles : [];
  const fileChoices = [...visibleMessages.flatMap((message) => message.attachments ?? []), ...conversationFiles];
  const currentReferenceFiles = referenceFiles?.threadId === viewedThreadId ? referenceFiles.files : [];
  const fileReferences = referenceKind === "file";
  const referenceItems: Reference[] = fileReferences
    ? currentReferenceFiles.map(({ name, path }) => ({ kind: "file", value: path, label: name }))
    : sidebarThreads.filter((thread) => thread.id !== viewedThreadId)
      .map((thread) => ({ kind: "thread", value: thread.id, label: threadTitle(thread) }));
  const referenceResults = referenceItems
    .filter(({ label }) => label.toLocaleLowerCase().includes(referenceQuery.trim().toLocaleLowerCase())).slice(0, 20);
  const referenceLimitReached = references.filter(({ kind }) => kind === referenceKind).length >= (fileReferences ? 8 : 3);
  const latestSummary = latestTurn ? summaries[latestTurn] : undefined;
  const recoverable = latestSummary?.status === "failed" || Boolean(latestSummary?.deliveryIssue || latestTurn && turnErrors[latestTurn]);
  const previewsMarkdown = Boolean(preview && /\.md$/i.test(preview.name));

  return <div className="cdx-layout" data-sidebar={sidebar} data-sidebar-collapsed={sidebarCollapsed} data-preview={workspacePanelOpen}
    data-preview-expanded={workspacePanelOpen && previewExpanded}
    style={previewWidth ? { "--cdx-preview-size": `${previewWidth}px` } as React.CSSProperties : undefined}>
    {sidebar && <button type="button" className="cdx-sidebar-scrim" aria-label="关闭侧栏" onClick={() => setSidebar(false)} />}
    <aside className="cdx-sidebar" aria-label="Codex 导航">
      <div className="cdx-sidebar-head">
        <Link to="/codex" className="cdx-title" aria-label="返回首页">
          <img src={dark ? darkLogo : lightLogo} alt="" width={40} height={28} />
        </Link>
        <button type="button" className="cdx-sidebar-close" title="收起侧栏" aria-label="收起侧栏" onClick={() => {
          if (window.matchMedia("(max-width: 720px)").matches) setSidebar(false);
          else setSidebarCollapsed(true);
          setThreadMenu(null);
        }}><PanelLeft size={17} /></button>
      </div>
      <nav className="cdx-navigation" aria-label="快捷入口">
        <button type="button" className="cdx-nav-item" disabled={starting || uploading} onClick={newConversation}>
          <ProductIcon name="square-pen" /> 新聊天
        </button>
        <a className="cdx-nav-item" href="https://ai-chat.cntcc.cn/kb" target="_blank" rel="noreferrer">
          <ProductIcon name="book-open-text" /> AI知识库
        </a>
        <Link className="cdx-nav-item" to="/app" title="SkillGo 工作台">
          <ProductIcon name="skillgo" /> SkillGo
        </Link>
        <button type="button" className="cdx-nav-item cdx-hub-entry" aria-current={hubOpen ? "page" : undefined} disabled={starting || uploading}
          onClick={() => { cancelThreadSwitch(); setHubVisited(true); setPane("hub"); setSidebar(false); }}>
          <ProductIcon name="blocks" /> SkillHub
        </button>
        <button type="button" className="cdx-nav-item cdx-hub-entry" aria-current={projectsOpen ? "page" : undefined} disabled={starting || uploading}
          onClick={() => { cancelThreadSwitch(); setProjectsVisited(true); setPane("projects"); setSidebar(false); }}>
          <ProductIcon name="messages-square" /> 项目协同
        </button>
        <details className="cdx-explore">
          <summary className="cdx-nav-item">
            <ProductIcon name="compass" /> 探索
            <ChevronDown className="cdx-explore-chevron" size={14} aria-hidden="true" />
          </summary>
          <ul>
            {exploreTools.map(({ id, label, icon }) => <li key={id}>
              <button type="button" className="cdx-nav-item" aria-current={pane === id ? "page" : undefined}
                onClick={() => {
                  cancelThreadSwitch();
                  setVisitedTools((tools) => tools.includes(id) ? tools : [...tools, id]);
                  setPane(id);
                  setSidebar(false);
                }}>
                <ProductIcon name={icon} size={16} /> {label}
              </button>
            </li>)}
          </ul>
        </details>
      </nav>
      <div className="cdx-history">
        <h2>对话</h2>
        {pinError && <p className="cdx-history-empty cdx-pin-error" role="alert">{pinError}</p>}
        {sidebarThreads.length === 0 && <p className="cdx-history-empty">还没有对话</p>}
        <div className="cdx-thread-list" onScroll={({ currentTarget: list }) => {
          setThreadMenu(null);
          if (!olderThreadsError && list.scrollHeight - list.scrollTop - list.clientHeight <= 48) void loadOlderThreads();
        }}>
          {sidebarThreads.map((thread) => {
            const title = threadTitle(thread);
            const pinned = pinnedIds.has(thread.id);
            const menuOpen = threadMenu?.id === thread.id;
            const viewing = chatOpen && viewedThreadId === thread.id;
            return <div className="cdx-thread" key={thread.id} data-selected={viewing} data-switching={switchingThread === thread.id}>
              <div className="cdx-thread-row">
                <button type="button" className="cdx-thread-select" disabled={starting || uploading} title={title}
                  aria-busy={switchingThread === thread.id}
                  aria-current={viewing ? "page" : undefined} onClick={() => void select(thread)}>
                  <span>{title}</span>
                  {(activeThreads.includes(thread.id) || running && selected === thread.id) && <span className="cdx-status-dot" role="img" aria-label="任务运行中" />}
                  {unread.includes(thread.id) && !viewing && <span className="cdx-unread-dot" role="img" aria-label="有新结果" />}
                </button>
                <div className="cdx-thread-buttons">
                  <button type="button" className="cdx-thread-pin"
                    aria-label={`置顶对话 · ${title}`} aria-pressed={pinned}
                    title={pinned ? "取消置顶" : "置顶对话"} onClick={() => void setThreadPinned(thread, !pinned)}>
                    <Pin size={15} strokeWidth={1.65} aria-hidden="true" />
                  </button>
                  <button type="button" className="cdx-thread-more" disabled={activeThreads.includes(thread.id) || running && selected === thread.id || starting || uploading} aria-expanded={menuOpen}
                    aria-label={`对话操作 · ${title}`} aria-controls={menuOpen ? "cdx-thread-actions" : undefined} onClick={(event) => {
                      if (menuOpen) { setThreadMenu(null); return; }
                      const trigger = event.currentTarget;
                      const anchor = trigger.getBoundingClientRect();
                      setThreadMenu({ id: thread.id, trigger,
                        left: Math.max(8, anchor.right - 154),
                        top: anchor.bottom + 80 <= window.innerHeight ? anchor.bottom + 4 : anchor.top - 76 });
                    }}>
                    <MoreHorizontal size={17} />
                  </button>
                </div>
              </div>
              {menuOpen && <div id="cdx-thread-actions" className="cdx-thread-actions" role="group" aria-label="对话操作"
                style={{ left: threadMenu.left, top: threadMenu.top }}>
                <button type="button" onClick={() => openThreadAction("rename", thread)}><Pencil size={14} />重命名</button>
                <button type="button" className="cdx-delete-action" onClick={() => openThreadAction("delete", thread)}><Trash2 size={14} />删除</button>
              </div>}
            </div>;
          })}
          {olderThreadsBefore && <button type="button" className="cdx-load-older-threads"
            aria-live="polite" disabled={loadingOlderThreads} onClick={() => void loadOlderThreads()}>
            <ChevronDown size={14} aria-hidden="true" />
            {loadingOlderThreads ? "正在加载对话…" : olderThreadsError ? "加载失败，点击重试" : "加载更早的对话"}
          </button>}
        </div>
      </div>
      <div className="cdx-sidebar-footer">
        <div className="cdx-profile"><span className="cdx-avatar" aria-hidden="true">{Array.from(name)[0]?.toUpperCase()}</span>
          <span className="cdx-profile-name" title={name}>{name}{role && <small>{role}</small>}</span>
          {role === "creator" && <CasMembersButton />}
          <button type="button" onClick={() => {
          sessionStorage.removeItem(`skillgx:skillhub:${userId}`);
          logout();
        }} aria-label="退出登录" title="退出登录"><LogOut size={16} /></button></div>
        {authError && <p className="cdx-profile-error" role="alert">{authError}</p>}
      </div>
    </aside>
    <main className="cdx-main" data-empty={empty && chatOpen}>
      {chatOpen && <PlantScene />}
      <header className="cdx-top"><button type="button" className="cdx-sidebar-open" onClick={() => {
        if (window.matchMedia("(max-width: 720px)").matches) setSidebar(!sidebar);
        else setSidebarCollapsed(false);
      }} aria-label="展开侧栏"><PanelLeft size={19} /></button>
        {chatOpen && title && <span title={title}>{title}</span>}
        {hubOpen && role && <span>SkillHub</span>}
        {exploreTitle && <span>{exploreTitle}</span>}
        <div className="cdx-top-actions">
          {updateAvailable && <button type="button" className="cdx-release-update" disabled={starting || uploading}
            onClick={() => window.location.reload()} title="刷新页面加载新版，后台任务会继续运行">
            <RotateCw size={14} aria-hidden="true" /> 刷新到新版
          </button>}
          {chatOpen && <><button type="button" className="cdx-task-trigger" title="任务活动" aria-label="任务活动" aria-expanded={taskPanel} onClick={() => setTaskPanel(!taskPanel)}><ListChecks size={17} /></button>
          <button type="button" title="对话文件" aria-label="对话文件" aria-expanded={workspacePanel === "tree"} onClick={() => {
            setReviewDiff("");
            setWorkspacePanel(workspacePanel === "tree" ? "file" : "tree");
          }}><FolderOpen size={17} /></button></>}
          <ThemeToggle dark={dark} onToggleTheme={onToggleTheme} />
        </div>
      </header>
      <div className="cdx-chat-pane" hidden={!chatOpen}>
      {taskPanel && <section className="cdx-task-panel" aria-label="任务活动">
        <header><strong>任务活动</strong><button type="button" aria-label="关闭任务活动" onClick={() => setTaskPanel(false)}><X size={16} /></button></header>
        {running && <div className="cdx-task-entry"><strong>{activity.text}</strong>
          {startedAt !== null && <span>{duration(clock - startedAt)}</span>}
          {currentCommand && <details><summary>当前命令</summary><pre>{currentCommand.text}</pre></details>}
          {plan.length > 0 && <TaskPlan steps={plan} />}
        </div>}
        {Object.entries(visibleSummaries).reverse().slice(0, 12).map(([id, summary]) => <div className="cdx-task-entry" key={id}>
          <TurnReport summary={summary} problem={turnErrors[id]} />
          {visibleMessages.some((message) => message.turnId === id && message.kind === "operation") && <details><summary>命令记录</summary>
            <CommandActivity messages={visibleMessages.filter((message) => message.turnId === id && message.kind === "operation")} running={false}
              threadId={selected} nativeTurnId={nativeTurnIds.current.get(id)} />
          </details>}
        </div>)}
        {!running && !Object.keys(visibleSummaries).length && <p>当前对话暂无任务记录。</p>}
      </section>}
      <div className="cdx-body" ref={scrollBody}
        onWheel={(event) => { if (event.deltaY) markScrollIntent(event.deltaY < 0); }}
        onTouchMove={() => markScrollIntent()}
        onPointerDown={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          if (event.target === event.currentTarget && rect.right - event.clientX < 24) markScrollIntent();
        }}
        onPointerMove={(event) => {
          if (event.buttons === 1 && event.target === event.currentTarget) markScrollIntent();
        }}
        onKeyDown={(event) => {
          if (event.target instanceof HTMLElement && ["INPUT", "TEXTAREA", "BUTTON", "SUMMARY", "A"].includes(event.target.tagName)) return;
          if (["Home", "PageUp", "ArrowUp", "End", "PageDown", "ArrowDown", " "].includes(event.key)) markScrollIntent();
        }}
        tabIndex={0} aria-label="聊天记录" onScroll={() => {
        const body = scrollBody.current;
        if (!body) return;
        const follows = body.scrollHeight - body.clientHeight - body.scrollTop <= 48;
        if (!follows && performance.now() > scrollIntent.current) return;
        followsTail.current = follows;
        setFollowsLatest(follows);
      }}>
        <div className="cdx-messages" ref={scrollContent} aria-busy={reading || switchingThread !== null}
          onClickCapture={(event) => {
            const summary = event.target instanceof Element ? event.target.closest("summary") : null;
            if (summary instanceof HTMLElement && event.currentTarget.contains(summary) &&
                summary.parentElement instanceof HTMLDetailsElement && !summary.parentElement.matches(".cdx-reply-menu")) {
              preserveDisclosurePosition(summary);
            }
          }}>
          {reading && <p className="cdx-history-loading" role="status">正在读取对话…</p>}
          {olderBefore && <button className="cdx-load-older" type="button"
            disabled={loadingOlder} onClick={() => void loadOlder()}>{loadingOlder ? "正在加载…" : "加载更早的消息"}</button>}
          {unplaced.length > 0 && <details className="cdx-operation"><summary>对话文件</summary>{renderArtifacts(unplaced)}</details>}
          {turns.map(([turnId, messagesInTurn]) => {
            const turnFiles = visibleArtifacts.filter((file) => file.turnId === turnId);
            const summary = visibleSummaries[turnId];
            const { primary, secondary } = summary?.explicitDelivery ? { primary: turnFiles, secondary: [] } :
              groupArtifacts(turnFiles, messagesInTurn.filter(({ kind }) => kind === "assistant").map(({ text }) => text));
            const live = viewingTask && activeJob.current === turnId && !summary;
            const agents = live ? liveSubagents : summary?.subagents;
            const first = messagesInTurn[0].kind === "user" ? messagesInTurn[0] : undefined;
            const reply = turnReply(messagesInTurn, !live && (visibleSummaries[turnId]?.status === "completed" ||
              !messagesInTurn.some((message) => message.kind === "operation")));
            return <section className="cdx-turn" key={turnId}>
              {first && renderMessage([first], turnFiles, live)}
              {renderTurnTimeline(messagesInTurn.filter((message) => message !== first && message !== reply), turnFiles, secondary, live)}
              {agents?.length ? <SubagentActivity agents={agents} /> : null}
              {!live && summary?.plan?.length ? <TaskPlan steps={summary.plan} /> : null}
              {!live && summary?.approvals?.length ? <ApprovalActivity approvals={summary.approvals} /> : null}
              {reply && renderMessage([reply], turnFiles, live)}
              {renderArtifacts(primary, turnId, live ? undefined : reply, secondary.length > 0)}
            </section>;
          })}
          {viewingTask && approvals.map((approval) => <section className="cdx-approval" key={approval.approvalId}>
            <strong>Codex 请求批准操作</strong>
            {approval.reason && <p>{approval.reason}</p>}
            {approval.command && <pre>{approval.command}</pre>}
            <div><button type="button" onClick={() => void approve(approval, "accept")}>允许</button><button type="button" onClick={() => void approve(approval, "decline")}>拒绝</button></div>
          </section>)}
          {viewingTask && plan.length > 0 && <TaskPlan steps={plan} />}
        </div>
      </div>
      <form className="cdx-composer-wrap" onSubmit={(event) => void submit(event)}>
        {!followsLatest && <button className="cdx-jump" type="button" aria-label="回到最新" title="回到最新" onClick={jumpToLatest}><ArrowDown size={17} aria-hidden="true" /></button>}
        {viewingTask && <div className="cdx-running" data-paused={Boolean(activity.paused)}>
          <TaskActivityDot running={!activity.paused} />
          {activity.native ? <TaskActivityIcon activity={activity.native} /> :
            ActivityIcon && <ActivityIcon size={15} strokeWidth={1.75} aria-hidden="true" />}
          <span className="cdx-status-label" role="status" title={activity.text}>{activity.text}</span>
          {startedAt !== null && <time aria-live="off">已运行 {duration(clock - startedAt)}</time>}
        </div>}
        {starting && <div className="cdx-running" role="status"><TaskActivityDot running />正在启动任务</div>}
        {queuedSteer && <div className="cdx-running" role="status">连接恢复后发送补充指令</div>}
        {error && <p className="cdx-error" role="alert">{error}</p>}
        {canReconnect && !reading && !running && <button type="button" className="cdx-artifact-link"
          onClick={() => void resumeConversation(selected, openView(selected))}>重新连接任务</button>}
        <div className="cdx-composer" data-dragging={dragging} onDragEnter={(event) => {
          if (!event.dataTransfer.types.some((type) => type === "Files" || type === workspaceFileDragType)) return;
          event.preventDefault();
          if (!composerBusy) { dragDepth.current++; setDragging(true); }
        }} onDragOver={(event) => {
          if (event.dataTransfer.types.some((type) => type === "Files" || type === workspaceFileDragType)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = composerBusy ? "none" : "copy";
          }
        }} onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (!dragDepth.current) setDragging(false);
        }} onDrop={(event) => {
          if (!event.dataTransfer.types.some((type) => type === "Files" || type === workspaceFileDragType)) return;
          event.preventDefault();
          dragDepth.current = 0;
          setDragging(false);
          if (composerBusy) return;
          const path = event.dataTransfer.getData(workspaceFileDragType);
          const existing = fileChoices.find((file) => file.path === path);
          if (existing) {
            updateDraft((current) => current.references.some(({ value }) => value === path) || current.references.length >= 8
              ? current : { ...current, references: [...current.references, { kind: "file", value: path, label: existing.name }] });
            return;
          }
          addFiles(Array.from(event.dataTransfer.files));
        }}>
          {dragging && <div className="cdx-drop-hint">松开以添加附件或引用</div>}
          {(replyQuote || files.length > 0 || references.length > 0 || skills.length > 0) && <div className="cdx-composer-payload">
            {replyQuote && <div className="cdx-draft-quote">
              <MessageSquareText size={16} aria-hidden="true" />
              <div><strong>引用回复</strong><span><Markdown allowedElements={[]} unwrapDisallowed>{replyQuote}</Markdown></span></div>
              <button type="button" aria-label="移除回复引用" title="移除回复引用"
                onClick={() => { updateDraft((current) => ({ ...current, replyQuote: undefined })); composer.current?.focus({ preventScroll: true }); }}><X size={15} /></button>
            </div>}
            {(files.length > 0 || references.length > 0 || skills.length > 0) && <div className="cdx-composer-tray" role="group" aria-label="待发送内容">
              {files.map((file, index) => <PendingFileCard key={`${file.name}-${file.lastModified}-${index}`} file={file}
                state={uploads.get(file)} disabled={composerBusy} onRetry={() => void retryAttachment(file)}
                onRemove={() => {
                  updateDraft((current) => ({ ...current, files: current.files.filter((_, candidate) => candidate !== index) }));
                  setUploads((current) => new Map([...current].filter(([candidate]) => candidate !== file)));
                }} />)}
              {references.map((reference) => <button className="cdx-draft-chip" type="button" key={reference.value}
                disabled={composerBusy} title={reference.label} aria-label={`移除引用 ${reference.label}`}
                onClick={() => updateDraft((current) => ({
                  ...current, references: current.references.filter(({ value }) => value !== reference.value),
                }))}><ProductIcon name="at-sign" size={14} /><span>{reference.label}</span><ProductIcon name="x" size={12} /></button>)}
              {skills.map((skill) => <button className="cdx-draft-chip" type="button" key={skill.id}
                disabled={viewingTask || composerBusy} title={`${skill.name} ${skill.version}`}
                aria-label={`移除 Skill ${skill.name}`} onClick={() => toggleSkill(skill)}>
                <ProductIcon name="hammer" size={14} /><span>{skill.name}</span><ProductIcon name="x" size={12} />
              </button>)}
            </div>}
          </div>}
          <input type="file" multiple hidden ref={picker} onChange={(event) => {
          const added = Array.from(event.currentTarget.files || []);
          event.currentTarget.value = "";
          addFiles(added);
        }} /><div className="cdx-composer-tools">
          <button className="cdx-attach" type="button" disabled={composerBusy} aria-label="添加附件" title="添加附件" onClick={() => picker.current?.click()}><ProductIcon name="paperclip" /></button>
          <button className="cdx-attach cdx-reference-trigger" type="button" disabled={composerBusy} aria-label="引用文件或对话" title="引用文件或对话" aria-expanded={referencesOpen}
            aria-controls={referencesOpen ? "cdx-reference-picker" : undefined}
            onClick={() => referencesOpen ? closeReferences() : openReferences()}><ProductIcon name="at-sign" /></button>
          {role && <button className="cdx-attach cdx-skill-trigger" type="button" disabled={viewingTask || uploading || starting}
            aria-label="选择 Skill" title="选择 Skill" aria-expanded={skillPickerOpen && !viewingTask}
            aria-controls={skillPickerOpen && !viewingTask ? "cdx-skill-picker" : undefined}
            onClick={() => { setReferencesOpen(false); setSkillPickerOpen((open) => !open); }}><ProductIcon name="hammer" /></button>}
        </div>
          {referencesOpen && <div id="cdx-reference-picker" className="cdx-reference-menu" role="group" aria-label="引用文件或对话" onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              closeReferences();
              return;
            }
            if (event.nativeEvent.isComposing || !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
            const search = event.currentTarget.querySelector("input");
            const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".cdx-reference-option:enabled")];
            const index = options.findIndex((option) => option === event.target);
            if (event.target !== search && index < 0) return;
            if (event.key === "Enter") {
              if (event.target === search) { event.preventDefault(); options[0]?.click(); }
              return;
            }
            event.preventDefault();
            if (event.key === "ArrowDown") options[Math.min(index + 1, options.length - 1)]?.focus();
            else if (index === 0) search?.focus();
            else options[index < 0 ? options.length - 1 : index - 1]?.focus();
          }}>
            <header>
              <div className="cdx-reference-search">
                <Search size={16} strokeWidth={1.65} aria-hidden="true" />
                <input autoFocus aria-label="筛选引用" placeholder={fileReferences ? "查找本对话文件" : "查找对话"} autoComplete="off" value={referenceQuery}
                  onChange={(event) => setReferenceQuery(event.target.value)} />
              </div>
              <button type="button" className="cdx-reference-close" aria-label="关闭引用" onClick={closeReferences}><X size={15} aria-hidden="true" /></button>
            </header>
            <div className="cdx-reference-scopes" role="group" aria-label="引用范围">
              <button type="button" aria-pressed={fileReferences} onClick={() => setReferenceKind("file")}>本对话文件</button>
              <button type="button" aria-pressed={!fileReferences} onClick={() => setReferenceKind("thread")}>对话</button>
            </div>
            <div className="cdx-reference-results" key={referenceKind} aria-busy={fileReferences && referenceLoading}>
              {fileReferences && referenceError ? <p className="cdx-reference-status" role="alert">{referenceError}</p> :
                referenceResults.length ? referenceResults.map((reference) => <button className="cdx-reference-option" type="button" key={reference.value}
                  title={reference.label}
                  disabled={referenceLimitReached || references.some(({ value }) => value === reference.value)}
                  onClick={() => chooseReference(reference)}>
                  <span className="cdx-reference-icon">{fileReferences ? <ArtifactIcon name={reference.label} size={15} /> : <MessageSquareText size={15} strokeWidth={1.65} />}</span>
                  <span className="cdx-reference-label">{reference.label}</span>
                </button>) : <p className="cdx-reference-status" role="status">
                  {fileReferences && referenceLoading ? "正在加载文件…" : referenceQuery.trim() ? "没有匹配结果" :
                    fileReferences ? "本对话暂无可引用文件" : "暂无可引用的对话"}
                </p>}
            </div>
          </div>}
          {skillPickerOpen && !viewingTask && role && <CodexSkillPicker key={draftId} selected={skills} onSelect={toggleSkill}
            onClose={() => { setSkillPickerOpen(false); composer.current?.focus(); }} />}
          <textarea ref={composer} readOnly={uploading || steering} value={draft} maxLength={29000} rows={1} aria-label="给 Codex 发消息" placeholder={viewingTask && turnReady ? "给当前任务补充指令" : "给 Codex 发消息"}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setDraft(value);
              if (/(?:^|\s)@$/.test(value)) openReferences();
            }} onPaste={(event) => {
              if (event.clipboardData.files.length && !composerBusy) {
                event.preventDefault();
                addFiles(Array.from(event.clipboardData.files));
              }
            }} onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
        }} />
          {viewingTask && <button className="cdx-stop" type="button" aria-label="停止生成" title="停止生成"
            disabled={!turnReady || nativeActivity === "finishing"} onClick={() => void stopTurn()}><Square size={12} fill="currentColor" aria-hidden="true" /></button>}
          {(!viewingTask || canSend) && <button type="submit" aria-label={viewingTask ? "发送补充指令" : "发送"}
            title={viewingTask ? "发送补充指令" : "发送"}
            disabled={composerBusy || Boolean(queuedSteer) || reading || !canSend ||
              (viewingTask && (!turnReady && !reconnecting || nativeActivity === "finishing"))}><ArrowUp size={19} aria-hidden="true" /></button>}
        </div>
        {selected && (contextPercent !== null || modelUsage) && <div className="cdx-composer-dock">
          {contextPercent !== null && contextUsage && <details className="cdx-context" name="codex-composer-metrics">
            <summary aria-label={`上下文已用 ${contextPercent}%`} title="查看上下文用量">
              <svg className="cdx-context-ring" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                <circle className="cdx-context-track" cx="8" cy="8" r="6" />
                <circle className="cdx-context-fill" cx="8" cy="8" r="6" pathLength="100"
                  strokeDasharray={`${contextPercent} 100`} transform="rotate(-90 8 8)" />
              </svg>
              <span>上下文 {contextPercent}%</span>
            </summary>
            <div className="cdx-context-popover">
              <strong>本轮有效上下文</strong>
              <span>{contextUsage.last.totalTokens.toLocaleString()} / {contextUsage.modelContextWindow?.toLocaleString()} tokens</span>
              <progress max={100} value={contextPercent} aria-label="上下文已用比例" />
            </div>
          </details>}
          {modelUsage && <details className="cdx-context cdx-model-usage" name="codex-composer-metrics">
            <summary title="查看模型用量和速度"><Gauge size={14} aria-hidden="true" />
              <span>{(modelUsage.inputTokens + modelUsage.outputTokens).toLocaleString()} tokens</span>
              <span className="cdx-usage-speed">· {modelUsage.tokensPerSecond.toLocaleString()} t/s</span>
            </summary>
            <div className="cdx-context-popover">
              <strong>{running ? "本轮已返回的用量" : "本轮模型用量"}</strong>
              <dl className="cdx-turn-stats"><UsageRows usage={modelUsage} /></dl>
            </div>
          </details>}
        </div>}
      </form>
      </div>
      {hubVisited && (role ? <ExplorePane tool="skillhub" title="SkillHub" active={hubOpen} onAttach={attachSkillHubFile} />
          : <div className="cdx-hub-layer" hidden={!hubOpen}><SkillHubPane userId={userId} active={hubOpen}
            onBack={() => setPane("chat")} onAttach={attachSkillHubFile} /></div>)}
      {projectsVisited && <div className="cdx-hub-layer" hidden={!projectsOpen}>
        <Suspense fallback={<p className="cdx-loading" role="status">正在加载项目协同…</p>}>
          <ProjectPane userId={userId} active={projectsOpen} onBack={() => setPane("chat")} />
        </Suspense>
      </div>}
      {exploreTools.filter(({ id }) => visitedTools.includes(id)).map(({ id, label }) =>
        <ExplorePane key={id} tool={id} title={label} active={pane === id} />)}
    </main>
    {threadAction && <dialog ref={actionDialog} className="cdx-thread-dialog"
      aria-labelledby="cdx-thread-action-title" onCancel={(event) => { event.preventDefault(); if (!savingThread) setThreadAction(null); }}>
      <form onSubmit={(event) => void submitThreadAction(event)}>
        <h2 id="cdx-thread-action-title">{threadAction.kind === "rename" ? "重命名对话" : "删除对话？"}</h2>
        {threadAction.kind === "rename" ?
          <input aria-label="新对话名称" maxLength={120} required autoFocus value={threadName}
            onChange={(event) => setThreadName(event.target.value)} /> :
          <p>将删除「{threadAction.thread.name || threadAction.thread.preview || "新对话"}」的聊天记录、上下文和专属文件。其他对话仍在使用的文件随最后一个使用它的对话删除。</p>}
        {actionError && <p className="cdx-error" role="alert">{actionError}</p>}
        <div className="cdx-thread-dialog-actions">
          <button type="button" autoFocus={threadAction.kind === "delete"} disabled={savingThread} onClick={() => setThreadAction(null)}>取消</button>
          <button type="submit" className={threadAction.kind === "delete" ? "cdx-delete-action" : undefined}
            disabled={savingThread || (threadAction.kind === "rename" && !threadName.trim())}>
            {savingThread ? "处理中…" : threadAction.kind === "rename" ? "保存" : "删除对话"}
          </button>
        </div>
      </form>
    </dialog>}
    {workspacePanelOpen && <div className="cdx-preview-scrim" onClick={closeWorkspacePreview} aria-hidden="true" />}
    {chatOpen && reviewDiff ? <aside className="cdx-preview" aria-label="本轮改动" onKeyDown={event => {
      if (event.key === "Escape") { event.stopPropagation(); closeWorkspacePreview(); }
    }}>
      <header><Layers3 size={16} /><strong>本轮改动</strong>
        <button type="button" aria-label={previewExpanded ? "还原预览宽度" : "展开预览"} onClick={togglePreviewWidth}>
          <ProductIcon name={previewExpanded ? "minimize-2" : "expand"} size={16} /></button>
        <button ref={previewClose} type="button" aria-label="关闭改动" onClick={closeWorkspacePreview}><X size={16} /></button></header>
      <pre className="cdx-diff">{reviewDiff.split("\n").map((line, index) =>
        <span key={index} data-diff={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : line.startsWith("@@") ? "section" : undefined}>{line}{"\n"}</span>
      )}</pre>
    </aside> : workspacePanelOpen && <aside className="cdx-preview" aria-label={workspacePanel === "tree" ? "对话文件" : "文件预览"}
      onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); closeWorkspacePreview(); } }}>
      <button className="cdx-preview-resizer" type="button" aria-label="调整预览宽度。用左右方向键调整"
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const current = event.currentTarget.parentElement?.getBoundingClientRect().width || 420;
          setPreviewWidth(Math.min(720, Math.max(340, current + (event.key === "ArrowLeft" ? 24 : -24))));
        }} onPointerDown={(event) => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId); }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            setPreviewWidth(Math.min(720, Math.max(340, window.innerWidth - event.clientX)));
        }} />
      <header>
        <button type="button" aria-label="对话文件列表" title="对话文件列表" aria-pressed={workspacePanel === "tree"} onClick={() => {
          if (workspacePanel === "tree" && preview) setWorkspacePanel("file");
          else setWorkspacePanel("tree");
        }}><FolderOpen size={16} /></button>
        <strong title={workspacePanel === "tree" ? undefined : preview?.path}>{workspacePanel === "tree" ? "对话文件" : preview?.name}</strong>
        {workspacePanel !== "tree" && renderedPreview?.html !== undefined && <button
          type="button" aria-label="查看源码" aria-pressed={showHtmlSource}
          title={showHtmlSource ? "返回网页预览" : "查看源码"}
          onClick={() => setShowHtmlSource((current) => !current)}>
          <ProductIcon name={showHtmlSource ? "eye" : "terminal"} size={16} />
        </button>}
        {workspacePanel !== "tree" && renderedPreview?.text !== undefined && !previewsMarkdown &&
          (renderedPreview.html === undefined || showHtmlSource) &&
          <button type="button" aria-label="自动换行" title="自动换行" aria-pressed={previewWrap}
            onClick={() => setPreviewWrap((current) => !current)}><WrapText size={16} aria-hidden="true" /></button>}
        <button type="button" aria-label="刷新" title="刷新" onClick={() => {
          if (workspacePanel === "tree") void refreshWorkspaceFiles();
          else setPreviewRevision((current) => current + 1);
        }}><RotateCw size={16} /></button>
        {preview && workspacePanel !== "tree" && <button type="button" aria-label="下载原件" title="下载原件" onClick={() => void download(preview.path)}><Download size={16} /></button>}
        <button type="button" title={previewExpanded ? "还原预览宽度" : "展开预览"}
          aria-label={previewExpanded ? "还原预览宽度" : "展开预览"} onClick={togglePreviewWidth}>
          <ProductIcon name={previewExpanded ? "minimize-2" : "expand"} size={16} /></button>
        <button ref={previewClose} type="button" aria-label="关闭预览" title="关闭预览" onClick={closeWorkspacePreview}><X size={16} /></button>
      </header>
      {tabs && (tabs.files.length > 1 || workspacePanel === "tree") && <nav className="cdx-preview-tabs" aria-label="已打开的文件">
        {tabs.files.map((file) => <div key={file.path} className="cdx-file-tab" data-active={file.path === preview?.path}>
          <button type="button" aria-pressed={file.path === preview?.path} title={file.name} onClick={() => showPreview(file)}>{file.name}</button>
          <button type="button" aria-label={`关闭 ${file.name} 标签`} onClick={() => closePreviewTab(file.path)}><X size={13} /></button>
        </div>)}
      </nav>}
      {workspacePanel === "tree" ? <>
        {fileTreeError && <p className="cdx-preview-status" role="alert">{fileTreeError}</p>}
        {fileTreeLoading ? <p className="cdx-preview-status" role="status">正在读取工作区…</p>
          : <WorkspaceFileTree files={conversationFiles} onOpen={openArtifact} />}
      </> : preview && (previewError ? <div className="cdx-preview-status" role="alert">
        <p>{previewError}</p><button type="button" onClick={() => setPreviewRevision((current) => current + 1)}>重试预览</button>
      </div> : renderedPreview ? (
        renderedPreview.sheets ? <TablePreview key={preview.path} sheets={renderedPreview.sheets} /> :
        renderedPreview.html !== undefined && !showHtmlSource
          ? <iframe sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={renderedPreview.html} title={`网页预览 ${preview.name}`} /> :
        renderedPreview.text !== undefined ? <TextPreview text={renderedPreview.text} markdown={previewsMarkdown} wrap={previewWrap} /> :
        renderedPreview.type.startsWith("image/") ? <div className="cdx-image-preview">
          <div className="cdx-preview-zoom" aria-label="图片缩放">
            <button type="button" aria-label="缩小图片" disabled={zoom <= .5} onClick={() => setZoom(zoom - .25)}>−</button>
            <button type="button" title="恢复适合宽度" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
            <button type="button" aria-label="放大图片" disabled={zoom >= 3} onClick={() => setZoom(zoom + .25)}>+</button>
          </div>
          <div className="cdx-preview-image"><img style={{ maxWidth: `${zoom * 100}%`, width: `${zoom * 100}%` }} src={renderedPreview.url} alt={preview.name} /></div>
        </div> : renderedPreview.type === DASHBOARD_MEDIA_TYPE
          ? <iframe sandbox="allow-scripts" src={renderedPreview.url} title={`交互看板 ${preview.name}`} />
          : <iframe src={renderedPreview.url} title={`预览 ${preview.name}`} />
      ) : <p className="cdx-preview-status" role="status">正在加载预览…</p>)}
    </aside>}
  </div>;
}
