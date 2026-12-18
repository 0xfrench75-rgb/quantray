import { resolveTargets, openTarget, type Target, type TargetOptions } from "../core/targets.js";
import { scanSource, type FileReport } from "../core/scan.js";
import { FileSource } from "../core/source.js";

export const VERSION = "0.1.0";

const HELP = `quantray ${VERSION}: X-ray a GGUF model's header before you download it

Usage
  quantray <target> [options]

Targets
  ./model.gguf                                  a local file
  https://huggingface.co/OWNER/REPO/blob/main/FILE.gguf
  https://huggingface.co/OWNER/REPO             every .gguf in the repo
  OWNER/REPO  or  OWNER/REPO:FILE.gguf           same, without the URL
  https://any.host/model.gguf                   any server that answers Range requests

Options
  --json             print the full report as JSON
  --show-template    print the chat template text
  --max-mb N         stop after reading N MB of one file (default 64)
  --max-files N      scan at most N files of a repo (default 40)
  -h, --help         show this help
  -v, --version      show the version

Environment
  HF_TOKEN           sent to huggingface.co only, for gated repos

Exit codes
  0  structure OK      2  QUARANTINE      1  error or unreadable file

Milestone 1 checks the file's structure (hidden bytes, duplicate or malformed keys)
and extracts the chat template. Checking what the template says comes next.`;

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

function mb(n: number | undefined): string {
  if (n === undefined) return "?";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${n} B`;
}

function render(r: FileReport, showTemplate: boolean): string {
  const lines: string[] = [];
  lines.push(`file     ${r.source}`);
  const pct = r.fileSize ? ` (${((r.bytesRead / r.fileSize) * 100).toFixed(r.bytesRead / r.fileSize < 0.01 ? 3 : 1)}%)` : "";
  lines.push(`read     ${mb(r.bytesRead)} of ${mb(r.fileSize)}${pct} in ${r.requests} request${r.requests === 1 ? "" : "s"}, ${(r.ms / 1000).toFixed(2)} s`);
  if (r.header) {
    const h = r.header;
    const what = [h.architecture && `arch ${h.architecture}`, h.name && `"${h.name}"`].filter(Boolean).join(" · ");
    lines.push(`gguf     v${h.version} · ${h.tensorCount} tensor${h.tensorCount === 1 ? "" : "s"} · ${h.kvCount} metadata keys${what ? " · " + what : ""}`);
    if (r.split) lines.push(`split    shard ${r.split.no + 1} of ${r.split.count}`);
  }
  for (const t of r.templates) lines.push(`template ${t.key} · ${t.length.toLocaleString("en-US")} chars · sha256 ${t.sha256.slice(0, 16)}`);
  if (r.trailingBytes !== undefined) lines.push(`tail     ${r.trailingBytes <= 0 ? "no extra bytes after the last tensor" : `${r.trailingBytes.toLocaleString("en-US")} bytes after the last tensor`}`);
  for (const f of r.findings) {
    const tag = f.severity === "quarantine" ? "!!" : f.severity === "warn" ? " !" : "  ";
    lines.push(`${tag} ${f.message}`);
  }
  if (r.error) lines.push(`error    ${r.error}`);
  const verdict = r.verdict === "STRUCTURE_OK" ? "STRUCTURE OK (template content not checked yet)" : r.verdict;
  lines.push(`verdict  ${verdict}`);
  if (showTemplate)
    for (const t of r.templates) lines.push("", `----- ${t.key} -----`, t.text, `----- end -----`);
  return lines.join("\n");
}

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

export async function main(argv: string[], io: Io, opts: TargetOptions = {}): Promise<number> {
  let json = false;
  let showTemplate = false;
  let maxMb = 64;
  let maxFiles = 40;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") { io.out(HELP); return 0; }
    if (a === "-v" || a === "--version") { io.out(VERSION); return 0; }
    if (a === "--json") json = true;
    else if (a === "--show-template") showTemplate = true;
    else if (a === "--max-mb") maxMb = Number(argv[++i]);
    else if (a === "--max-files") maxFiles = Number(argv[++i]);
    else if (a.startsWith("-")) { io.err(`Unknown option ${a}\n\n${HELP}`); return 1; }
    else positional.push(a);
  }
  if (positional.length !== 1 || !(maxMb > 0) || !(maxFiles > 0)) { io.err(HELP); return 1; }

  const tOpts: TargetOptions = { hfToken: opts.hfToken ?? process.env.HF_TOKEN, fetchImpl: opts.fetchImpl, hfEndpoint: opts.hfEndpoint };
  let targets: Target[];
  try {
    targets = await resolveTargets(positional[0], tOpts);
  } catch (e) {
    io.err(`quantray: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  let skipped = 0;
  if (targets.length > maxFiles) {
    skipped = targets.length - maxFiles;
    targets = targets.slice(0, maxFiles);
  }

  const reports = await pool(targets, 3, async (t) => {
    const src = openTarget(t, { ...tOpts, budget: Math.floor(maxMb * 1024 * 1024) });
    const r = await scanSource(src);
    r.source = t.display;
    if (src instanceof FileSource) await src.close();
    return r;
  });

  if (json) {
    io.out(JSON.stringify({ quantray: VERSION, skippedFiles: skipped, reports }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  } else {
    io.out(`QuantRay ${VERSION} · header X-ray\n`);
    io.out(reports.map((r) => render(r, showTemplate)).join("\n\n"));
    if (reports.length > 1) {
      const total = reports.reduce((s, r) => s + r.bytesRead, 0);
      const size = reports.reduce((s, r) => s + (r.fileSize ?? 0), 0);
      const q = reports.filter((r) => r.verdict === "QUARANTINE").length;
      const e = reports.filter((r) => r.verdict === "ERROR").length;
      io.out(`\n${reports.length} files · read ${mb(total)} of ${mb(size)} · ${q} quarantined · ${e} errors`);
    }
    if (skipped) io.out(`${skipped} more files not scanned (raise --max-files)`);
  }
  if (reports.some((r) => r.verdict === "QUARANTINE")) return 2;
  if (reports.some((r) => r.verdict === "ERROR")) return 1;
  return 0;
}
