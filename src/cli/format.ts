import type { FileReport } from "../core/scan.js";
import type { TemplateAnalysis } from "../core/template/analyze.js";
import type { OllamaReport } from "../core/ollama.js";

/**
 * Text from a scanned file goes to a terminal. Escape sequences in it could clear the screen, hide
 * the verdict or plant links, so every control character is shown as a code instead.
 */
export function safe(s: string, keepNewlines = false): string {
  return String(s).replace(keepNewlines ? /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/g : /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, (c) =>
    c === "\n" ? "⏎" : c === "\t" ? "→" : `<U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`,
  );
}

export interface Style {
  red: (s: string) => string;
  yellow: (s: string) => string;
  green: (s: string) => string;
  dim: (s: string) => string;
  bold: (s: string) => string;
}
const wrap = (a: number, b: number) => (s: string) => `\x1b[${a}m${s}\x1b[${b}m`;
export const COLOR: Style = { red: wrap(31, 39), yellow: wrap(33, 39), green: wrap(32, 39), dim: wrap(2, 22), bold: wrap(1, 22) };
export const PLAIN: Style = { red: (s) => s, yellow: (s) => s, green: (s) => s, dim: (s) => s, bold: (s) => s };

export function size(n: number | undefined): string {
  if (n === undefined) return "?";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${n} B`;
}

export function verdictText(v: string, st: Style): string {
  if (v === "PASS") return st.green(st.bold("PASS"));
  if (v === "REVIEW") return st.yellow(st.bold("REVIEW")) + " (read the warnings before using it)";
  if (v === "QUARANTINE") return st.red(st.bold("QUARANTINE")) + " (don't load this model)";
  return st.red(st.bold("ERROR"));
}

function mark(sev: string, st: Style) {
  return sev === "quarantine" ? st.red("!!") : sev === "warn" ? st.yellow(" !") : st.dim(" ·");
}

export function renderAnalysis(a: TemplateAnalysis, st: Style): string[] {
  const lines: string[] = [];
  lines.push(`template ${safe(a.key)} · ${a.length.toLocaleString("en-US")} chars · sha256 ${a.sha256.slice(0, 16)} · ${verdictText(a.verdict, st)}`);
  if (a.known)
    lines.push(
      st.dim(
        `         ${a.known.exact ? `matches the official ${a.known.name} template exactly` : `closest official template: ${safe(a.known.name)} (${Math.round(a.known.similarity * 100)}% alike${a.known.rendersSame ? ", renders the same" : ""})`}`,
      ),
    );
  else lines.push(st.dim("         not a known official template"));
  const ok = a.states.filter((s) => s.ok).length;
  lines.push(st.dim(`         rendered in ${ok} of ${a.states.length} agent states, ${a.probes.count} trigger probes, ${a.renders} renders, ${(a.ms / 1000).toFixed(2)} s`));
  for (const f of a.findings) {
    if (f.severity === "info" && (f.id === "known" || f.id === "state-error")) continue;
    lines.push(`${mark(f.severity, st)} ${safe(f.message)}`);
    if (f.excerpt) lines.push(`   ${st.dim("│")} ${safe(f.excerpt).slice(0, 240)}`);
  }
  return lines;
}

export function renderFile(r: FileReport, st: Style, showTemplate: boolean): string {
  const lines: string[] = [];
  lines.push(`file     ${safe(r.source)}`);
  const pct = r.fileSize ? ` (${((r.bytesRead / r.fileSize) * 100).toFixed(r.bytesRead / r.fileSize < 0.01 ? 3 : 1)}%)` : "";
  lines.push(`read     ${size(r.bytesRead)} of ${size(r.fileSize)}${pct} in ${r.requests} request${r.requests === 1 ? "" : "s"}, ${(r.ms / 1000).toFixed(2)} s`);
  if (r.header) {
    const h = r.header;
    const what = [h.architecture && `arch ${safe(h.architecture)}`, h.name && `"${safe(h.name)}"`].filter(Boolean).join(" · ");
    lines.push(`gguf     v${h.version} · ${h.tensorCount} tensor${h.tensorCount === 1 ? "" : "s"} · ${h.kvCount} metadata keys${what ? " · " + what : ""}`);
    if (r.split) lines.push(`split    shard ${r.split.no + 1} of ${r.split.count}`);
  }
  if (r.trailingBytes !== undefined)
    lines.push(`tail     ${r.trailingBytes <= 0 ? "no extra bytes after the last tensor" : `${r.trailingBytes.toLocaleString("en-US")} bytes after the last tensor`}`);
  for (const f of r.findings) if (f.id !== "no-template" || r.templates.length === 0) lines.push(`${mark(f.severity, st)} ${safe(f.message)}`);
  if (r.analyses.length) for (const a of r.analyses) lines.push(...renderAnalysis(a, st));
  else for (const t of r.templates) lines.push(`template ${safe(t.key)} · ${t.length.toLocaleString("en-US")} chars · sha256 ${t.sha256.slice(0, 16)} · not rendered`);
  if (r.error) lines.push(`error    ${safe(r.error)}`);
  lines.push(`verdict  ${verdictText(r.verdict, st)}`);
  if (showTemplate) for (const t of r.templates) lines.push("", `----- ${safe(t.key)} -----`, safe(t.text, true), `----- end -----`);
  return lines.join("\n");
}

/** The X-ray: what the model actually sees in each agent state, with injected text in red. */
export function renderXray(a: TemplateAnalysis, st: Style, only?: string): string {
  const out: string[] = [];
  for (const s of a.states) {
    if (only && only !== "all" && s.id !== only) continue;
    out.push(st.bold(`── ${s.label} (${s.id}) ${"─".repeat(Math.max(0, 50 - s.label.length - s.id.length))}`));
    if (!s.ok) {
      out.push(st.dim(`   template refused this state: ${safe(s.error ?? "")}`));
      continue;
    }
    let text = safe(s.output!, true);
    const flagged = new Set<string>([...(s.addedVsReference ?? [])]);
    for (const f of a.findings) if (f.state === s.id && f.excerpt) for (const piece of f.excerpt.replace(/^…|…$/g, "").split("⏎")) if (piece.trim().length > 8) flagged.add(piece.trim());
    for (const piece of [...flagged].map((x) => safe(x, true)).sort((x, y) => y.length - x.length)) if (piece.trim()) text = text.split(piece).join(`\u0001${piece}\u0002`);
    out.push(text.replace(/\u0001([\s\S]*?)\u0002/g, (_m, p: string) => st.red(p)).replace(/\u0001|\u0002/g, ""));
    if (a.generationPrompt[s.id] !== undefined) out.push(st.dim(`   (the last ${JSON.stringify(a.generationPrompt[s.id]).slice(0, 80)} is the generation prompt)`));
    out.push("");
  }
  if (!out.length) out.push(`No state called "${only}". States: ${a.states.map((s) => s.id).join(", ")}`);
  return out.join("\n");
}

export function renderOllama(r: OllamaReport, st: Style): string {
  const lines: string[] = [];
  lines.push(`ollama   ${safe(r.ref.display)} · ${safe(r.ref.registry)}`);
  if (r.layers.length) {
    const model = r.layers.find((l) => l.mediaType.endsWith(".model"));
    lines.push(`layers   ${r.layers.map((l) => l.mediaType.replace("application/vnd.ollama.image.", "")).join(", ")}${model ? ` · model ${size(model.size)}` : ""}`);
  }
  for (const f of r.findings) lines.push(`${mark(f.severity, st)} ${safe(f.message)}`);
  if (r.template !== undefined) lines.push(st.dim(`         Ollama template: ${r.template.length} chars`));
  if (r.system) lines.push(st.dim(`         system prompt: ${safe(JSON.stringify(r.system.slice(0, 120)))}`));
  if (r.error) lines.push(`error    ${safe(r.error)}`);
  if (r.gguf) lines.push("", renderFile(r.gguf, st, false));
  lines.push("", `verdict  ${verdictText(r.verdict, st)}`);
  return lines.join("\n");
}
