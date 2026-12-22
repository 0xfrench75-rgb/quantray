export interface RenderRequest {
  template: string;
  context: Record<string, unknown>;
  /** ISO time that strftime_now() and the clock should report. */
  now?: string;
}

export type RenderResult =
  | { ok: true; output: string; ms: number }
  | { ok: false; kind: "parse" | "error" | "timeout" | "resource" | "too-long" | "skipped"; error: string; ms: number };

export interface Renderer {
  render(reqs: RenderRequest[]): Promise<RenderResult[]>;
  close(): Promise<void>;
}
