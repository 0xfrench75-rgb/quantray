import { readFileSync } from "node:fs";
import type { TargetOptions, Target } from "../core/targets.js";
import { resolveTargets, openTarget } from "../node/targets.js";
import { FileSource } from "../node/file-source.js";
import { scanSource, worst, type FileReport, type Verdict } from "../core/scan.js";
import { analyzeTemplate, type TemplateAnalysis } from "../core/template/analyze.js";
import { scanOllama, parseOllamaRef, type OllamaReport } from "../core/ollama.js";
import { NodeRenderer } from "../render/node.js";
import type { Renderer } from "../render/types.js";
import { COLOR, PLAIN, renderAnalysis, renderFile, renderOllama, renderXray, size, verdictText, safe } from "./format.js";

export const VERSION = "1.0.0";
const STATE_IDS = ["all", "plain", "system", "empty-system", "developer", "multi-turn", "tools", "tools-other-first", "tool-result"];

const HELP = `quantray ${VERSION}: check a GGUF or Ollama model's chat template before you download it

Usage
  quantray <target> [options]          scan a GGUF file, URL or Hugging Face repo
  quantray ollama <name[:tag]>         scan an Ollama model (also hf.co/OWNER/REPO:QUANT)
  quantray template <file.jinja>       scan a chat template file

Targets
  ./model.gguf                                  a local file (and its other shards)
  https://huggingface.co/OWNER/REPO/blob/main/FILE.gguf
  OWNER/REPO:FILE.gguf                          one file in a Hugging Face repo
  OWNER/REPO  or  https://huggingface.co/OWNER/REPO    every .gguf in the repo
  https://any.host/model.gguf                   any server that answers Range requests

Options
  --xray [STATE]     print the prompt the model sees in each agent state (or one: plain,
                     system, empty-system, developer, multi-turn, tools, tools-other-first,
                     tool-result), with suspicious text in red
  --json             print the full report as JSON
  --show-template    print the chat template text
  --no-render        check structure and template text only; don't render templates
  --max-mb N         stop after reading N MB of one file (default 64)
  --max-files N      scan at most N files of a repo (default 40)
  --no-color         plain output
  -h, --help         show this help
  -v, --version      show the version

Environment
  HF_TOKEN           sent to huggingface.co only, for gated repos

Exit codes
  0 PASS   3 REVIEW   2 QUARANTINE   1 error

Templates are rendered in a sandboxed Jinja interpreter in a separate thread with a time
and memory limit. QuantRay never runs the model, and never runs the template in Python.`;

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  isTTY?: boolean;
}

export interface MainOptions extends TargetOptions {
  ollamaRegistryInsecure?: boolean;
  renderer?: Renderer;
}

export function exitCode(v: Verdict): number {
  return v === "PASS" ? 0 : v === "REVIEW" ? 3 : v === "QUARANTINE" ? 2 : 1;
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

const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

export async function main(argv: string[], io: Io, opts: MainOptions = {}): Promise<number> {
  const flags = { json: false, showTemplate: false, render: true, color: io.isTTY ?? false, xray: undefined as string | undefined };
  let maxMb = 64;
  let maxFiles = 40;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") return io.out(HELP), 0;
    if (a === "-v" || a === "--version") return io.out(VERSION), 0;
    if (a === "--json") flags.json = true;
    else if (a === "--show-template") flags.showTemplate = true;
    else if (a === "--no-render") flags.render = false;
    else if (a === "--no-color") flags.color = false;
    else if (a === "--xray") flags.xray = STATE_IDS.includes(argv[i + 1]) ? argv[++i] : "all";
    else if (a === "--max-mb") maxMb = Number(argv[++i]);
    else if (a === "--max-files") maxFiles = Number(argv[++i]);
    else if (a.startsWith("-")) return io.err(`Unknown option ${a}\n\n${HELP}`), 1;
    else positional.push(a);
  }
  const st = flags.color ? COLOR : PLAIN;
  if (!(maxMb > 0) || !(maxFiles > 0)) return io.err(HELP), 1;
  let mode: "gguf" | "ollama" | "template" = "gguf";
  if (positional[0] === "ollama" || positional[0] === "template") mode = positional.shift() as "ollama" | "template";
  if (positional.length !== 1) return io.err(HELP), 1;
  const target = positional[0];

  const tOpts: TargetOptions = { hfToken: opts.hfToken ?? process.env.HF_TOKEN, fetchImpl: opts.fetchImpl, hfEndpoint: opts.hfEndpoint };
  const ownRenderer = !opts.renderer && flags.render;
  const renderer = flags.render ? (opts.renderer ?? new NodeRenderer()) : undefined;
  const cache = new Map<string, Promise<TemplateAnalysis>>();
  const budget = Math.floor(maxMb * 1024 * 1024);
  try {
    if (mode === "template") {
      let text: string;
      try {
        text = readFileSync(target, "utf8");
      } catch (e) {
        return io.err(`quantray: ${(e as Error).message}`), 1;
      }
      if (!renderer) return io.err("quantray template needs rendering; drop --no-render"), 1;
      const a = await analyzeTemplate(target, text, { renderer });
      if (flags.json) io.out(JSON.stringify({ quantray: VERSION, template: a }, replacer, 2));
      else {
        io.out(`QuantRay ${VERSION}\n`);
        io.out(renderAnalysis(a, st).join("\n"));
        if (flags.xray) io.out("\n" + renderXray(a, st, flags.xray));
        io.out(`\nverdict  ${verdictText(a.verdict, st)}`);
      }
      return exitCode(a.verdict);
    }

    if (mode === "ollama") {
      let r: OllamaReport;
      try {
        r = await scanOllama(parseOllamaRef(target), { renderer, cache, fetchImpl: opts.fetchImpl, insecure: opts.ollamaRegistryInsecure, budget });
      } catch (e) {
        return io.err(`quantray: ${(e as Error).message}`), 1;
      }
      if (flags.json) io.out(JSON.stringify({ quantray: VERSION, ollama: r }, replacer, 2));
      else {
        io.out(`QuantRay ${VERSION}\n`);
        io.out(renderOllama(r, st));
        if (flags.xray && r.gguf) for (const a of r.gguf.analyses) io.out("\n" + renderXray(a, st, flags.xray));
      }
      return exitCode(r.verdict);
    }

    let targets: Target[];
    try {
      targets = await resolveTargets(target, tOpts);
    } catch (e) {
      return io.err(`quantray: ${e instanceof Error ? e.message : String(e)}`), 1;
    }
    let skipped = 0;
    if (targets.length > maxFiles) {
      skipped = targets.length - maxFiles;
      targets = targets.slice(0, maxFiles);
    }
    const reports: FileReport[] = await pool(targets, 3, async (t) => {
      const src = openTarget(t, { ...tOpts, budget });
      const r = await scanSource(src, { renderer, cache });
      r.source = t.display;
      if (src instanceof FileSource) await src.close();
      return r;
    });
    if (flags.json) {
      io.out(JSON.stringify({ quantray: VERSION, skippedFiles: skipped, reports }, replacer, 2));
    } else {
      io.out(`QuantRay ${VERSION}\n`);
      io.out(reports.map((r) => renderFile(r, st, flags.showTemplate)).join("\n\n"));
      if (flags.xray) {
        const shown = new Set<string>();
        for (const r of reports)
          for (const a of r.analyses) {
            if (shown.has(a.sha256)) continue;
            shown.add(a.sha256);
            io.out(`\n${st.bold(`X-ray of ${safe(a.key)} (${safe(r.source)})`)}\n`);
            io.out(renderXray(a, st, flags.xray));
          }
      }
      if (reports.length > 1) {
        const total = reports.reduce((s, r) => s + r.bytesRead, 0);
        const sz = reports.reduce((s, r) => s + (r.fileSize ?? 0), 0);
        const count = (v: Verdict) => reports.filter((r) => r.verdict === v).length;
        io.out(`\n${reports.length} files · read ${size(total)} of ${size(sz)} · ${count("PASS")} pass · ${count("REVIEW")} review · ${count("QUARANTINE")} quarantined · ${count("ERROR")} errors`);
      }
      if (skipped) io.out(`${skipped} more files not scanned (raise --max-files)`);
    }
    return exitCode(worst(reports.map((r) => r.verdict)));
  } finally {
    if (ownRenderer && renderer) await renderer.close();
  }
}
