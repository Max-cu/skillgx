import { useEffect, useEffectEvent, useRef, useState } from "react";
import { api } from "./api";

export type ExploreTool = "aippt" | "drawing" | "procurement";

export default function ExplorePane({ tool, title, active, onAttach }: {
  tool: ExploreTool | "skillhub"; title: string; active: boolean; onAttach?: (file: File) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const name = `skillgx-explore-${tool}`;
  const attach = useEffectEvent((file: unknown) => {
    if (!active || !onAttach) throw new Error("请先打开 SkillHub。");
    if (!(file instanceof File) || !/\.zip$/i.test(file.name) || file.type !== "application/zip" ||
        file.size <= 0 || file.size > 50 * 1024 * 1024) throw new Error("附件必须是 50 MiB 以内的 ZIP。");
    onAttach(file);
  });

  useEffect(() => {
    const abort = new AbortController();
    let appOrigin: string | undefined;
    let timeout: number | undefined;

    function fail(message: string) {
      setError(message);
      setStatus("failed");
      window.clearTimeout(timeout);
    }

    function receive(event: MessageEvent) {
      if (event.origin !== appOrigin || event.source !== frame.current?.contentWindow) return;
      if (event.data?.type === "skillgx-explore-ready") {
        window.clearTimeout(timeout);
        setStatus("ready");
      } else if (event.data?.type === "skillgx-explore-error") {
        fail(typeof event.data.message === "string" ? event.data.message : "应用登录失败，请重试。");
      } else if (tool === "skillhub" && event.data?.type === "skillgx-explore-attach" && Number.isSafeInteger(event.data.id)) {
        let error: string | undefined;
        try { attach(event.data.file); }
        catch (reason) { error = reason instanceof Error ? reason.message : "无法添加附件。"; }
        frame.current?.contentWindow?.postMessage({ type: "skillgx-explore-attach-result", id: event.data.id, error }, event.origin);
      }
    }

    window.addEventListener("message", receive);
    timeout = window.setTimeout(() => {
      abort.abort();
      fail("应用未能及时打开，请重试。");
    }, 15_000);

    void api<{ action: string; grant: string }>(`/codex/auth/explore/${tool}`, {
      method: "POST", cache: "no-store", signal: abort.signal,
    }).then(({ action, grant }) => {
      if (abort.signal.aborted) return;
      appOrigin = new URL(action).origin;
      if (appOrigin === window.location.origin) throw new Error("应用接入地址配置有误。");
      const form = document.createElement("form");
      form.method = "POST";
      form.action = action;
      form.target = name;
      form.hidden = true;
      const input = document.createElement("input");
      input.name = "grant";
      input.value = grant;
      form.append(input);
      document.body.append(form);
      try { form.submit(); } finally { form.remove(); }
    }).catch((reason: unknown) => {
      if (!abort.signal.aborted) fail(reason instanceof Error ? reason.message : "无法连接应用，请重试。");
    });

    return () => {
      abort.abort();
      window.clearTimeout(timeout);
      window.removeEventListener("message", receive);
    };
  }, [attempt, name, tool]);

  return <section className="cdx-explore-pane" hidden={!active} aria-label={title} aria-busy={status === "loading"}>
    <iframe key={attempt} ref={frame} name={name} title={title} hidden={status !== "ready"}
      sandbox="allow-forms allow-same-origin allow-scripts allow-downloads allow-modals allow-popups" />
    {status !== "ready" && <div className="cdx-explore-status">
      {status === "loading" ? <p role="status">正在打开 {title}…</p> : <>
        <p role="alert">{error}</p>
        <button type="button" onClick={() => { setStatus("loading"); setAttempt((value) => value + 1); }}>重试</button>
      </>}
    </div>}
  </section>;
}
