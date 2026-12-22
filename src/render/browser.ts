/** Same contract as NodeRenderer, with a Web Worker that is killed and replaced when a render hangs. */
import type { Renderer, RenderRequest, RenderResult } from "./types.js";

export class BrowserRenderer implements Renderer {
  private worker: Worker | undefined;
  private nextId = 1;
  constructor(private workerUrl: string | URL, private timeoutMs = 2000) {}

  private one(req: RenderRequest): Promise<RenderResult> {
    if (!this.worker) this.worker = new Worker(this.workerUrl, { type: "module" });
    const w = this.worker;
    const id = this.nextId++;
    const t0 = performance.now();
    return new Promise((resolve) => {
      let done = false;
      const finish = (r: RenderResult, kill: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        w.removeEventListener("message", onMsg);
        w.removeEventListener("error", onErr);
        if (kill) {
          w.terminate();
          if (this.worker === w) this.worker = undefined;
        }
        resolve(r);
      };
      const onMsg = (e: MessageEvent) => {
        if (e.data?.id === id) finish(e.data.result, false);
      };
      const onErr = (e: ErrorEvent) => finish({ ok: false, kind: "resource", error: e.message || "The render worker crashed", ms: performance.now() - t0 }, true);
      const timer = setTimeout(() => finish({ ok: false, kind: "timeout", error: `Render took longer than ${this.timeoutMs} ms`, ms: performance.now() - t0 }, true), this.timeoutMs);
      w.addEventListener("message", onMsg);
      w.addEventListener("error", onErr);
      w.postMessage({ id, req });
    });
  }

  async render(reqs: RenderRequest[]): Promise<RenderResult[]> {
    const out: RenderResult[] = [];
    const hostile = new Set<string>();
    for (const r of reqs) {
      if (hostile.has(r.template)) {
        out.push({ ok: false, kind: "skipped", error: "Skipped: this template already hung or crashed", ms: 0 });
        continue;
      }
      const res = await this.one(r);
      if (!res.ok && (res.kind === "timeout" || res.kind === "resource")) hostile.add(r.template);
      out.push(res);
    }
    return out;
  }

  async close(): Promise<void> {
    this.worker?.terminate();
    this.worker = undefined;
  }
}
