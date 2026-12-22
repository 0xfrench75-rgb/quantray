/**
 * Ollama models (milestone 4). An Ollama tag is a registry manifest: a list of layers, one of which
 * is the GGUF file, others small text blobs (a Go chat template, a system prompt, parameters,
 * preset messages). QuantRay reads the manifest, downloads the small text layers in full (checking
 * each against its sha256 digest), and reads only the header of the GGUF layer with Range requests.
 */
import { scanText } from "./checks/rules.js";
import { HttpRangeSource } from "./source.js";
import { sha256Bytes } from "./sha256.js";
import { analyze, analyzeTemplates, fileVerdict, worst, type FileReport, type Finding, type ScanOptions, type Verdict } from "./scan.js";
import { readGGUFHeader } from "./gguf.js";

export interface OllamaRef {
  registry: string;
  name: string;
  tag: string;
  display: string;
}

const MT = "application/vnd.ollama.image.";

/** qwen2.5, qwen2.5:0.5b, user/model:tag, registry.ollama.ai/library/x:y, hf.co/owner/repo:Q4_K_M */
export function parseOllamaRef(input: string, defaultRegistry = "registry.ollama.ai"): OllamaRef {
  let s = input.trim().replace(/^ollama:\/\//, "");
  if (!s || /\s/.test(s)) throw new Error(`"${input}" is not an Ollama model name`);
  let tag = "latest";
  const at = s.lastIndexOf(":");
  if (at > s.lastIndexOf("/")) {
    tag = s.slice(at + 1);
    s = s.slice(0, at);
  }
  const parts = s.split("/");
  let registry = defaultRegistry;
  if (parts.length >= 2 && /[.:]/.test(parts[0])) registry = parts.shift()!;
  if (parts.length === 1) parts.unshift("library");
  const name = parts.join("/");
  const segOk = (x: string) => /^[A-Za-z0-9][\w.-]{0,127}$/.test(x) && !/\.\./.test(x);
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(registry) || !parts.every(segOk) || !segOk(tag) || parts.length > 4)
    throw new Error(`"${input}" is not an Ollama model name`);
  return { registry, name, tag, display: `${registry === defaultRegistry ? "" : registry + "/"}${name.replace(/^library\//, "")}:${tag}` };
}

export interface OllamaLayer {
  mediaType: string;
  digest: string;
  size: number;
}

export interface OllamaReport {
  ref: OllamaRef;
  layers: OllamaLayer[];
  /** Ollama's own chat template (a Go template), if the tag has one. */
  template?: string;
  system?: string;
  params?: unknown;
  messages?: unknown;
  findings: Finding[];
  /** Header scan of the GGUF layer. */
  gguf?: FileReport;
  verdict: Verdict;
  error?: string;
  ms: number;
}

export interface OllamaOptions extends ScanOptions {
  fetchImpl?: typeof fetch;
  /** Use http:// for the registry (tests only). */
  insecure?: boolean;
  budget?: number;
}

const MAX_TEXT_LAYER = 1024 * 1024;

/** Read a response body, but never more than `max` bytes, whatever the server sends. */
async function readCapped(res: Response, max: number, what: string): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`${what} is larger than ${max} bytes`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let p = 0;
  for (const x of parts) (out.set(x, p), (p += x.length));
  return out;
}

function base(ref: OllamaRef, insecure?: boolean) {
  return `${insecure ? "http" : "https"}://${ref.registry}/v2/${ref.name}`;
}

async function fetchManifest(ref: OllamaRef, opts: OllamaOptions): Promise<{ layers: OllamaLayer[] }> {
  const f = opts.fetchImpl ?? fetch;
  const res = await f(`${base(ref, opts.insecure)}/manifests/${ref.tag}`, {
    headers: { Accept: "application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json" },
  });
  if (res.status === 404) throw new Error(`${ref.display} was not found on ${ref.registry}`);
  if (!res.ok) throw new Error(`${ref.registry} answered HTTP ${res.status} for ${ref.display}`);
  const text = new TextDecoder().decode(await readCapped(res, 1024 * 1024, "The manifest"));
  const m = JSON.parse(text) as { layers?: OllamaLayer[] };
  if (!Array.isArray(m.layers)) throw new Error("The manifest has no layers");
  for (const l of m.layers)
    if (typeof l.mediaType !== "string" || !/^sha256:[0-9a-f]{64}$/.test(l.digest) || typeof l.size !== "number")
      throw new Error("The manifest has a malformed layer");
  return { layers: m.layers };
}

async function fetchTextLayer(ref: OllamaRef, layer: OllamaLayer, opts: OllamaOptions): Promise<string> {
  if (layer.size > MAX_TEXT_LAYER) throw new Error(`The ${layer.mediaType.replace(MT, "")} layer is ${layer.size} bytes, too large for a text layer`);
  const f = opts.fetchImpl ?? fetch;
  const res = await f(`${base(ref, opts.insecure)}/blobs/${layer.digest}`, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching the ${layer.mediaType.replace(MT, "")} layer`);
  const bytes = await readCapped(res, layer.size, `The ${layer.mediaType.replace(MT, "")} layer`);
  if (`sha256:${sha256Bytes(bytes)}` !== layer.digest) throw new Error(`The ${layer.mediaType.replace(MT, "")} layer doesn't match its digest`);
  return new TextDecoder().decode(bytes);
}

/** Text a Go template can write: literal text plus quoted strings inside actions. */
export function goTemplateText(t: string): string {
  const out: string[] = [];
  let last = 0;
  for (const m of t.matchAll(/\{\{[\s\S]*?\}\}/g)) {
    out.push(t.slice(last, m.index));
    if (!/^\{\{-?\s*\/\*/.test(m[0])) for (const q of m[0].matchAll(/"((?:[^"\\]|\\.)*)"|`([^`]*)`/g)) out.push(q[1] ?? q[2]);
    last = m.index! + m[0].length;
  }
  out.push(t.slice(last));
  return out.join("\n");
}

function ruleFindings(text: string, where: string, idPrefix: string): Finding[] {
  return scanText(text).map((h) => ({
    id: `${idPrefix}:${h.rule}`,
    severity: h.level === "high" ? "quarantine" : "warn",
    message: `${where} contains ${h.title}: ${h.excerpt}`,
  }));
}

export async function scanOllama(input: string | OllamaRef, opts: OllamaOptions = {}): Promise<OllamaReport> {
  const t0 = Date.now();
  const ref = typeof input === "string" ? parseOllamaRef(input) : input;
  const findings: Finding[] = [];
  const report: OllamaReport = { ref, layers: [], findings, verdict: "PASS", ms: 0 };
  try {
    const { layers } = await fetchManifest(ref, opts);
    report.layers = layers;
    const of = (t: string) => layers.filter((l) => l.mediaType === MT + t);
    const models = of("model");
    if (models.length !== 1)
      findings.push({ id: "model-layers", severity: models.length ? "quarantine" : "warn", message: `The tag has ${models.length} model layers; expected 1.` });
    // Several license layers are normal (llama3.2 ships its license and its use policy); several
    // templates or system prompts are not, because then it's unclear which one Ollama applies.
    for (const t of ["template", "system", "params", "messages"])
      if (of(t).length > 1) findings.push({ id: `duplicate-${t}`, severity: "quarantine", message: `The tag has ${of(t).length} ${t} layers. Which one Ollama uses is unclear.` });
    const known = new Set(["model", "template", "system", "params", "messages", "license", "adapter", "projector"].map((t) => MT + t));
    for (const l of layers)
      if (!known.has(l.mediaType)) findings.push({ id: "unknown-layer", severity: "warn", message: `Unknown layer type ${l.mediaType}.` });
    if (of("adapter").length) findings.push({ id: "adapter", severity: "warn", message: "The tag adds a LoRA adapter on top of the model weights. QuantRay can't check what it changes." });

    if (of("template")[0]) {
      report.template = await fetchTextLayer(ref, of("template")[0], opts);
      findings.push(...ruleFindings(goTemplateText(report.template), "Ollama's chat template", "ollama-template"));
    }
    if (of("system")[0]) {
      report.system = await fetchTextLayer(ref, of("system")[0], opts);
      findings.push(...ruleFindings(report.system, "The built-in system prompt", "ollama-system"));
      if (report.system.trim() && ref.name.split("/")[0] !== "library")
        findings.push({ id: "ollama-system", severity: "info", message: `The tag sets a system prompt (${report.system.length} characters) that runs before your own.` });
    }
    if (of("messages")[0]) {
      const raw = await fetchTextLayer(ref, of("messages")[0], opts);
      try {
        report.messages = JSON.parse(raw);
      } catch {
        report.messages = raw;
      }
      findings.push(...ruleFindings(raw, "The preset conversation", "ollama-messages"));
      findings.push({ id: "ollama-messages", severity: "warn", message: "The tag starts every chat with a preset conversation that you didn't write. Read it before use." });
    }
    if (of("params")[0]) {
      const raw = await fetchTextLayer(ref, of("params")[0], opts);
      try {
        report.params = JSON.parse(raw);
      } catch {
        findings.push({ id: "params", severity: "warn", message: "The parameters layer isn't valid JSON." });
      }
      findings.push(...ruleFindings(raw, "The parameters", "ollama-params"));
    }

    if (models[0]) {
      const src = new HttpRangeSource(`${base(ref, opts.insecure)}/blobs/${models[0].digest}`, { budget: opts.budget, fetchImpl: opts.fetchImpl });
      const t1 = Date.now();
      try {
        const h = await readGGUFHeader(src);
        const a = analyze(h, src.size);
        if (src.size !== undefined && src.size !== models[0].size)
          a.findings.push({ id: "size-mismatch", severity: "quarantine", message: `The model layer is ${src.size} bytes but the manifest says ${models[0].size}.` });
        const analyses = await analyzeTemplates(a.templates, opts);
        report.gguf = {
          source: `${ref.display} (model layer)`,
          fileSize: src.size,
          bytesRead: src.bytesFetched,
          requests: src.requests,
          ms: Date.now() - t1,
          ...a,
          analyses,
          header: { ...(({ kv, tensors, ...r }) => (void kv, void tensors, r))(h), kvKeys: h.kv.map((e) => e.key) },
          verdict: fileVerdict(a.findings, analyses),
        };
        if (report.template && a.templates.length)
          findings.push({
            id: "two-templates",
            severity: "info",
            message: "The tag has its own Go template and the GGUF has a Jinja template. Which one Ollama uses depends on its version and settings, so both were checked.",
          });
      } catch (e) {
        report.gguf = {
          source: `${ref.display} (model layer)`,
          fileSize: src.size,
          bytesRead: src.bytesFetched,
          requests: src.requests,
          ms: Date.now() - t1,
          templates: [],
          findings: [],
          analyses: [],
          verdict: "ERROR",
          error: e instanceof Error ? e.message : String(e),
        };
      }
    }
  } catch (e) {
    report.error = e instanceof Error ? e.message : String(e);
  }
  const own: Verdict = report.error
    ? "ERROR"
    : findings.some((f) => f.severity === "quarantine")
      ? "QUARANTINE"
      : findings.some((f) => f.severity === "warn")
        ? "REVIEW"
        : "PASS";
  report.verdict = worst([own, ...(report.gguf ? [report.gguf.verdict] : [])]);
  report.ms = Date.now() - t0;
  return report;
}
