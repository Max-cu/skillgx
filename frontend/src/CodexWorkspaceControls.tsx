// Attachment card structure adapted from DSH ui-attachment (MIT; see codex-web.css).
import { ChevronRight, FileText, Folder, RotateCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { apiBlob } from "./api";

export type WorkspaceFile = { path: string; name: string; size: number; previewable: boolean; turnId?: string;
  sourcePath?: string; expiresAt?: number; expired?: boolean };
export type UploadState = { progress?: number; error?: string; uploaded?: WorkspaceFile };
export type TableSheet = { name: string; rows: string[][]; limited: boolean };

export const rasterFile = /\.(?:png|jpe?g|gif|webp)$/i;
export const workspaceFileDragType = "application/x-skillgx-workspace-file";

export function fileExpired(file: WorkspaceFile) {
  return Boolean(file.expired || file.expiresAt && file.expiresAt <= Date.now());
}

export function fileExpiryLabel(file: WorkspaceFile) {
  return file.expiresAt ? `保留至 ${new Date(file.expiresAt).toLocaleString("zh-CN", {
    year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  })}` : undefined;
}

export function fileSize(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function useImage(file: File | WorkspaceFile, enabled = true) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    setUrl("");
    if (!enabled || !rasterFile.test(file.name)) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    const load = file instanceof File
      ? Promise.resolve(file)
      : apiBlob(`/codex/files/preview?path=${encodeURIComponent(file.path)}`, { signal: controller.signal });
    void load.then((blob) => {
      if (!controller.signal.aborted) {
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      }
    }).catch(() => {});
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file, enabled]);
  return url;
}

export function PendingFileCard({ file, state, disabled, onRemove, onRetry }: {
  file: File;
  state?: UploadState;
  disabled: boolean;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const image = useImage(file);
  const uploading = state?.progress !== undefined && !state.uploaded && !state.error;
  return <div className="cdx-pending-file" title={state?.error ?? file.name} aria-busy={uploading}>
    <span className="cdx-attachment-icon">{image ? <img src={image} alt="" /> : <FileText size={17} />}</span>
    <span className="cdx-attachment-label"><strong>{file.name}</strong>
      <small>{state?.error ? "上传失败" : uploading ? `上传中 · ${state.progress}%` : fileSize(file.size)}</small>
    </span>
    {state?.error && <button type="button" disabled={disabled} aria-label={`重试上传 ${file.name}`} onClick={onRetry}><RotateCw size={14} /></button>}
    <button type="button" disabled={disabled} aria-label={`移除 ${file.name}`} onClick={onRemove}><X size={14} /></button>
    {uploading && <progress aria-label={`上传 ${file.name}`} max={100} value={state.progress} />}
  </div>;
}

export function MessageAttachment({ file, onOpen }: { file: WorkspaceFile; onOpen: () => void }) {
  const image = useImage(file);
  return <button type="button" className="cdx-message-attachment" data-image={Boolean(image)} onClick={onOpen} title={file.name}
    draggable onDragStart={(event) => { event.dataTransfer.effectAllowed = "copy"; event.dataTransfer.setData(workspaceFileDragType, file.path); }}>
    {image ? <img src={image} alt={file.name} loading="lazy" draggable={false} /> : <><FileText size={16} aria-hidden="true" /><span>{file.name}</span></>}
  </button>;
}

type FileTree = { folders: Map<string, FileTree>; files: WorkspaceFile[] };

export function WorkspaceFileTree({ files, onOpen }: { files: WorkspaceFile[]; onOpen: (file: WorkspaceFile) => void }) {
  const root: FileTree = { folders: new Map(), files: [] };
  for (const file of files) {
    let node = root;
    const folders = (file.sourcePath ?? file.path).replace(/^\/workspace\//, "").split("/").slice(0, -1);
    if (/^attachment-[a-f0-9]{32}$/.test(folders[0] ?? "")) folders[0] = "上传的附件";
    for (const folder of folders) {
      const child = node.folders.get(folder) ?? { folders: new Map(), files: [] };
      node.folders.set(folder, child);
      node = child;
    }
    node.files.push(file);
  }
  function render(node: FileTree) {
    return <ul>{Array.from(node.folders, ([name, child]) => <li key={name}>
      <details><summary><ChevronRight size={13} /><Folder size={15} />{name}</summary>{render(child)}</details>
    </li>)}{node.files.map((file) => <li key={file.path}><button type="button" disabled={fileExpired(file)}
      title={fileExpired(file) ? "文件已过期" : fileExpiryLabel(file) ?? file.name} onClick={() => onOpen(file)}>
      <FileText size={15} aria-hidden="true" /><span>{file.name}</span>
      {fileExpired(file) && <small>已过期</small>}</button></li>)}</ul>;
  }
  return <div className="cdx-file-tree">{files.length ? render(root) : <p>此对话暂无文件。</p>}</div>;
}

export function TextPreview({ text, markdown, wrap }: { text: string; markdown: boolean; wrap: boolean }) {
  return <div className="cdx-text-preview">
    {markdown ? <div className="cdx-assistant"><Markdown remarkPlugins={[remarkGfm]}
      components={{ img: ({ alt }) => <span>{alt}</span> }}>{text}</Markdown></div> : <pre data-wrap={wrap}>{text}</pre>}
  </div>;
}

export function TablePreview({ sheets }: { sheets: TableSheet[] }) {
  const [selected, setSelected] = useState(0);
  const sheet = sheets[selected];
  if (!sheet) return <p className="cdx-preview-status">表格没有可显示的内容。</p>;
  return <div className="cdx-table-preview">
    {sheets.length > 1 && <select aria-label="选择工作表" value={selected} onChange={(event) => setSelected(Number(event.target.value))}>
      {sheets.map(({ name }, index) => <option key={index} value={index}>{name}</option>)}
    </select>}
    {sheet.limited && <small>预览仅展示前 200 行和 30 列。</small>}
    <div><table aria-label={sheet.name}><tbody>{sheet.rows.map((row, index) => <tr key={index}>
      <th scope="row">{index + 1}</th>{row.map((cell, column) => <td key={column}>{cell}</td>)}
    </tr>)}</tbody></table></div>
  </div>;
}
