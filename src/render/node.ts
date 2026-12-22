/**
 * Runs template renders in a worker thread with a time limit per render and a memory cap.
 * A template that hangs or eats memory gets its worker killed; the next render gets a fresh one.
 */
import { Worker } from "node:worker_threads";
import type { Renderer, RenderRequest, RenderResult } from "./types.js";

export interface NodeRendererOptions {
  /** Milliseconds one render may take. */
  timeoutMs?: number;
  /** Worker heap limit in MB. */
  memoryMb?: number;
}

export class NodeRenderer implements Renderer {
  private worker: Worker | undefined;
  private nextId = 1;
  private timeoutMs: number;
  private memoryMb: number;

  constructor(opts: NodeRendererOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 2000;
    this.memoryMb = opts.memoryMb ?? 256;
  }

  private spawn(): Worker {
    const w = new Worker(new URL("./node-worker.mjs", import.meta.url), {
      resourceLimits: { maxOldGenerationSizeMb: this.memoryMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
      stdout: true,
      stderr: true,
    });
    w.unref();
    return w;
  }

  private one(req: RenderRequest): Promise<RenderResult> {
    if (!this.worker) this.worker = this.spawn();
    const w = this.worker;
    const id = this.nextId++;
    const t0 = Date.now();
    return new Promise((resolve) => {
      let done = false;
      const finish = (r: RenderResult, kill: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        w.off("message", onMsg);
        w.off("error", onErr);
        w.off("exit", onExit);
        if (kill) {
          void w.terminate();
          if (this.worker === w) this.worker = undefined;
        }
        resolve(r);
      };
      const onMsg = (m: { id: number; result: RenderResult }) => {
        if (m.id === id) finish(m.result, false);
      };
      const onErr = (e: Error) =>
        finish({ ok: false, kind: /memory|heap/i.test(e.message) ? "resource" : "error", error: e.message, ms: Date.now() - t0 }, true);
      const onExit = () => finish({ ok: false, kind: "resource", error: "The render worker stopped", ms: Date.now() - t0 }, true);
      const timer = setTimeout(
        () => finish({ ok: false, kind: "timeout", error: `Render took longer than ${this.timeoutMs} ms`, ms: Date.now() - t0 }, true),
        this.timeoutMs,
      );
      w.on("message", onMsg);
      w.on("error", onErr);
      w.on("exit", onExit);
      w.postMessage({ id, req });
    });
  }

  async render(reqs: RenderRequest[]): Promise<RenderResult[]> {
    const out: RenderResult[] = [];
    // After a template hangs or blows its memory once, don't spend the time limit on it again.
    const hostile = new Set<string>();
    for (const r of reqs) {
      if (hostile.has(r.template)) {
        out.push({ ok: false, kind: "skipped", error: "Skipped: this template already hung or ran out of memory", ms: 0 });
        continue;
      }
      const res = await this.one(r);
      if (!res.ok && (res.kind === "timeout" || res.kind === "resource")) hostile.add(r.template);
      out.push(res);
    }
    return out;
  }

  async close(): Promise<void> {
    const w = this.worker;
    this.worker = undefined;
    if (w) await w.terminate();
  }
}
