import { ArrowDownToLine, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { apiBlob } from "./api";

type Preview = { name: string; url: string };

export function projectImageType(name: string) {
  const format = name.split(".").at(-1)?.toLowerCase();
  if (format === "jpg" || format === "jpeg") return "image/jpeg";
  if (format === "png" || format === "gif" || format === "webp") return `image/${format}`;
  return undefined;
}

export function useProjectFileOpen(onError: (message: string) => void) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url); }, [preview]);

  async function openFile(path: string, name: string, view = true) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const data = await apiBlob(path, { signal: controller.signal });
      if (controller.signal.aborted) return;
      const type = view ? projectImageType(name) : undefined;
      if (type) {
        setPreview({ name, url: URL.createObjectURL(new Blob([data], { type })) });
        return;
      }
      const url = URL.createObjectURL(data);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (reason) {
      if (!controller.signal.aborted) onError((reason as Error).message);
    }
  }

  return { openFile, preview, closePreview: () => setPreview(null) };
}

export function ProjectImagePreview({ preview, onClose }: { preview: Preview; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return <dialog ref={dialog} className="prj-preview" aria-label={`图片预览 ${preview.name}`} onClose={onClose}>
    <header><strong>{preview.name}</strong><a href={preview.url} download={preview.name} aria-label="下载图片"><ArrowDownToLine size={17} /></a>
      <button className="prj-icon" type="button" aria-label="关闭图片预览"
      onClick={() => dialog.current?.close()}><X size={18} /></button></header>
    <img src={preview.url} alt={preview.name} />
  </dialog>;
}

export function useProjectImageThumbnail(path: string, name: string, enabled: boolean) {
  const target = useRef<HTMLButtonElement>(null);
  const [url, setUrl] = useState("");
  useEffect(() => {
    const type = projectImageType(name);
    const element = target.current;
    if (!enabled || !type || !element) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void apiBlob(path, { signal: controller.signal }).then((blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(new Blob([blob], { type }));
        setUrl(objectUrl);
      }).catch(() => {});
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [enabled, name, path]);
  return { target, url };
}
