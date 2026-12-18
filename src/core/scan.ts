/**
 * Milestone 1 checks: structure only. Template content checks come in milestone 2,
 * agent-state rendering in milestone 3.
 */
import { createHash } from "node:crypto";
import { readGGUFHeader, type GGUFHeader, type KVEntry } from "./gguf.js";
import type { ByteSource } from "./source.js";

export type Severity = "quarantine" | "warn" | "info";
export interface Finding {
  id: string;
  severity: Severity;
  message: string;
}

export interface TemplateInfo {
  key: string;
  length: number;
  sha256: string;
  text: string;
}

export interface FileReport {
  source: string;
  fileSize: number | undefined;
  bytesRead: number;
  requests: number;
  ms: number;
  header?: Omit<GGUFHeader, "kv" | "tensors"> & { kvKeys: string[]; architecture?: string; name?: string };
  templates: TemplateInfo[];
  trailingBytes?: number;
  gapBytes?: number;
  split?: { no: number; count: number };
  findings: Finding[];
  /** STRUCTURE_OK, QUARANTINE or ERROR. Template content is not judged in milestone 1. */
  verdict: "STRUCTURE_OK" | "QUARANTINE" | "ERROR";
  error?: string;
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function str(kv: KVEntry[], key: string): string | undefined {
  const e = kv.find((x) => x.key === key);
  return typeof e?.value === "string" ? e.value : undefined;
}
function num(kv: KVEntry[], key: string): number | undefined {
  const e = kv.find((x) => x.key === key);
  return typeof e?.value === "number" ? e.value : undefined;
}

export function analyze(h: GGUFHeader, fileSize: number | undefined): Pick<FileReport, "templates" | "trailingBytes" | "gapBytes" | "split" | "findings"> {
  const findings: Finding[] = [];

  // Keys that appear twice: runtimes disagree on which copy wins, so a scanner and a runtime could read different templates.
  const seen = new Map<string, number>();
  for (const e of h.kv) seen.set(e.key, (seen.get(e.key) ?? 0) + 1);
  for (const [key, n] of seen)
    if (n > 1) findings.push({ id: "duplicate-key", severity: "quarantine", message: `Metadata key "${key}" appears ${n} times. Different runtimes may use different copies.` });

  for (const e of h.kv)
    if (e.keyIssue) findings.push({ id: "bad-key", severity: "quarantine", message: `A metadata key is malformed (${e.keyIssue}): ${JSON.stringify(e.key)}` });

  const templates: TemplateInfo[] = [];
  for (const e of h.kv) {
    if (!e.key.startsWith("tokenizer.chat_template")) continue;
    if (typeof e.value !== "string") {
      findings.push({ id: "template-not-string", severity: "quarantine", message: `${e.key} is not a string.` });
      continue;
    }
    templates.push({ key: e.key, length: e.value.length, sha256: sha256(e.value), text: e.value });
  }
  if (templates.length === 0) findings.push({ id: "no-template", severity: "info", message: "No chat template in the file. Runtimes will fall back to their own." });
  if (templates.length > 1) findings.push({ id: "named-templates", severity: "info", message: `${templates.length} chat templates: ${templates.map((t) => t.key).join(", ")}. All of them are reported.` });

  const splitNo = num(h.kv, "split.no");
  const splitCount = num(h.kv, "split.count");
  const split = splitCount !== undefined ? { no: splitNo ?? 0, count: splitCount } : undefined;

  // Byte accounting: everything after the header should be tensor data plus alignment padding.
  let trailingBytes: number | undefined;
  let gapBytes: number | undefined;
  if (h.tensorsEnd === undefined) {
    findings.push({ id: "unknown-tensor-type", severity: "warn", message: "A tensor uses a type QuantRay doesn't know, so it can't check for hidden bytes." });
  } else {
    // Overlaps and gaps between tensors.
    const sorted = h.tensors.map((t) => ({ start: t.offset, end: t.offset + (t.size ?? 0), name: t.name })).sort((a, b) => a.start - b.start);
    let cursor = 0;
    let gaps = 0;
    for (const t of sorted) {
      if (t.start % h.alignment !== 0) findings.push({ id: "unaligned-tensor", severity: "warn", message: `Tensor ${t.name} starts at an unaligned offset.` });
      if (t.start < cursor) {
        findings.push({ id: "overlapping-tensors", severity: "quarantine", message: `Tensor ${t.name} overlaps the tensor before it.` });
      } else {
        const gap = t.start - Math.ceil(cursor / h.alignment) * h.alignment;
        if (gap > 0) gaps += gap;
      }
      cursor = Math.max(cursor, t.end);
    }
    gapBytes = gaps;
    if (gaps > 0) findings.push({ id: "gap-bytes", severity: "quarantine", message: `${gaps.toLocaleString("en-US")} bytes sit between tensors that no tensor uses.` });

    if (fileSize !== undefined) {
      const expectedEnd = h.tensorsEnd;
      trailingBytes = fileSize - expectedEnd;
      if (trailingBytes < 0)
        findings.push({ id: "truncated", severity: "warn", message: `The file is ${(-trailingBytes).toLocaleString("en-US")} bytes shorter than its tensor table says. It may be cut off.` });
      else if (trailingBytes >= h.alignment)
        findings.push({ id: "trailing-bytes", severity: "quarantine", message: `${trailingBytes.toLocaleString("en-US")} bytes follow the last tensor. Runtimes never read them, which is where payloads like the Mir2k RAT were hidden.` });
    }
  }
  return { templates, trailingBytes, gapBytes, split, findings };
}

export async function scanSource(src: ByteSource): Promise<FileReport> {
  const t0 = Date.now();
  const base = { source: src.label, templates: [], findings: [] as Finding[] };
  try {
    const h = await readGGUFHeader(src);
    const a = analyze(h, src.size);
    const { kv, tensors, ...rest } = h;
    void tensors;
    const verdict = a.findings.some((f) => f.severity === "quarantine") ? "QUARANTINE" : "STRUCTURE_OK";
    return {
      ...base,
      ...a,
      fileSize: src.size,
      bytesRead: src.bytesFetched,
      requests: src.requests,
      ms: Date.now() - t0,
      header: { ...rest, kvKeys: kv.map((e) => e.key), architecture: str(kv, "general.architecture"), name: str(kv, "general.name") },
      verdict,
    };
  } catch (err) {
    return {
      ...base,
      fileSize: src.size,
      bytesRead: src.bytesFetched,
      requests: src.requests,
      ms: Date.now() - t0,
      verdict: "ERROR",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
