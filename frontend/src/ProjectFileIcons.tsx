import { projectImageType } from "./ProjectFilePreview";

const filePaths = {
  pdf: [
    "M14 3v4a1 1 0 0 0 1 1h4",
    "M5 12V5a2 2 0 0 1 2-2h7l5 5v4M5 18h1.5a1.5 1.5 0 0 0 0-3H5v6m12-3h2m1-3h-3v6m-6-6v6h1a2 2 0 0 0 2-2v-2a2 2 0 0 0-2-2z",
  ],
  docx: [
    "M14 3v4a1 1 0 0 0 1 1h4",
    "M5 12V5a2 2 0 0 1 2-2h7l5 5v4M2 15v6h1a2 2 0 0 0 2-2v-2a2 2 0 0 0-2-2zm15 1.5a1.5 1.5 0 0 0-3 0v3a1.5 1.5 0 0 0 3 0M9.5 15a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-3 0v-3A1.5 1.5 0 0 1 9.5 15m10 0l3 6m-3 0l3-6",
  ],
  doc: [
    "M14 3v4a1 1 0 0 0 1 1h4",
    "M5 12V5a2 2 0 0 1 2-2h7l5 5v4M5 15v6h1a2 2 0 0 0 2-2v-2a2 2 0 0 0-2-2zm15 1.5a1.5 1.5 0 0 0-3 0v3a1.5 1.5 0 0 0 3 0M12.5 15a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-3 0v-3a1.5 1.5 0 0 1 1.5-1.5",
  ],
  ppt: [
    "M14 3v4a1 1 0 0 0 1 1h4",
    "M5 18h1.5a1.5 1.5 0 0 0 0-3H5v6m6-3h1.5a1.5 1.5 0 0 0 0-3H11v6m5.5-6h3M18 15v6",
    "M5 12V5a2 2 0 0 1 2-2h7l5 5v4",
  ],
  xls: [
    "M14 3v4a1 1 0 0 0 1 1h4",
    "M5 12V5a2 2 0 0 1 2-2h7l5 5v4M4 15l4 6m-4 0l4-6m9 5.25c0 .414.336.75.75.75H19a1 1 0 0 0 1-1v-1a1 1 0 0 0-1-1h-1a1 1 0 0 1-1-1v-1a1 1 0 0 1 1-1h1.25a.75.75 0 0 1 .75.75M11 15v6h3",
  ],
  zip: [
    "M14 3v4a1 1 0 0 0 1 1h4",
    "M5 12V5a2 2 0 0 1 2-2h7l5 5v4m-3 6h1.5a1.5 1.5 0 0 0 0-3H16v6m-4-6v6m-7-6h3l-3 6h3",
  ],
  md: [
    "M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
    "M7 15V9l2 2l2-2v6m3-2l2 2l2-2m-2 2V9",
  ],
  txt: [
    "M14 3v4a1 1 0 0 0 1 1h4",
    "M5 12V5a2 2 0 0 1 2-2h7l5 5v4M4.5 15h3M6 15v6m12-6v6m-8-6l4 6m-4 0l4-6",
  ],
  video: [
    "m15 10l4.553-2.276A1 1 0 0 1 21 8.618v6.764a1 1 0 0 1-1.447.894L15 14zM3 8a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  ],
  csv: [
    "M14 3v4a1 1 0 0 0 1 1h4",
    "M5 12V5a2 2 0 0 1 2-2h7l5 5v4M7 16.5a1.5 1.5 0 0 0-3 0v3a1.5 1.5 0 0 0 3 0m3 .75c0 .414.336.75.75.75H12a1 1 0 0 0 1-1v-1a1 1 0 0 0-1-1h-1a1 1 0 0 1-1-1v-1a1 1 0 0 1 1-1h1.25a.75.75 0 0 1 .75.75m3-.75l2 6l2-6",
  ],
  image: [
    "M15 8h.01M3 6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z",
    "m3 16l5-5c.928-.893 2.072-.893 3 0l5 5",
    "m14 14l1-1c.928-.893 2.072-.893 3 0l3 3",
  ],
  file: [
    "M14 3v4a1 1 0 0 0 1 1h4",
    "M17 21H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2",
  ],
};

function fileKind(name: string): keyof typeof filePaths {
  const ext = name.split(".").at(-1)?.toLowerCase() ?? "";
  if (ext === "pdf" || ext === "doc" || ext === "csv") return ext;
  if (/^(docx|rtf|odt)$/.test(ext)) return "docx";
  if (/^(ppt|pptx|pps|ppsx|odp)$/.test(ext)) return "ppt";
  if (/^(xls|xlsx|xlsm|ods)$/.test(ext)) return "xls";
  if (/^(zip|rar|7z|tar|gz|tgz)$/.test(ext)) return "zip";
  if (/^(md|markdown|mdown)$/.test(ext)) return "md";
  if (/^(txt|log)$/.test(ext)) return "txt";
  if (projectImageType(name)) return "image";
  if (/^(mp4|mov|webm|avi|mkv|m4v|wmv)$/.test(ext)) return "video";
  return "file";
}

export function ProjectFileIcon({ name }: { name: string }) {
  const kind = fileKind(name);
  return <span className="prj-file-icon" data-kind={kind} aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75}
      strokeLinecap="round" strokeLinejoin="round">
      {filePaths[kind].map((d) => <path key={d} d={d} />)}
    </svg>
  </span>;
}
