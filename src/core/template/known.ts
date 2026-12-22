import { sha256 } from "../sha256.js";
import { KNOWN_TEMPLATES } from "./known-data.js";

export interface KnownTemplate {
  name: string;
  source: string;
  sha256: string;
  text: string;
}

export interface KnownMatch {
  known: KnownTemplate;
  /** 1 for the same text, else how much of the template's structure they share (0 to 1). */
  similarity: number;
  exact: boolean;
}

/** Tags and text runs, whitespace and trim markers ignored, so formatting changes don't count. */
function segments(t: string): string[] {
  return t
    .split(/(\{%-?[\s\S]*?-?%\}|\{\{-?[\s\S]*?-?\}\}|\{#[\s\S]*?#\})/)
    .filter((s) => !s.startsWith("{#"))
    .map((s) => s.replace(/^\{([%{])-?/, "{$1").replace(/-?([%}])\}$/, "$1}").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

const segCache = new Map<string, Map<string, number>>();
function bag(t: string): Map<string, number> {
  let b = segCache.get(t);
  if (!b) {
    b = new Map();
    for (const s of segments(t)) b.set(s, (b.get(s) ?? 0) + 1);
    segCache.set(t, b);
  }
  return b;
}

/** Dice coefficient on the two templates' multisets of segments. */
export function similarity(a: string, b: string): number {
  const A = bag(a), B = bag(b);
  let inter = 0, na = 0, nb = 0;
  for (const v of A.values()) na += v;
  for (const v of B.values()) nb += v;
  for (const [k, v] of A) inter += Math.min(v, B.get(k) ?? 0);
  return na + nb === 0 ? 0 : (2 * inter) / (na + nb);
}

export function closestKnown(template: string, library: KnownTemplate[] = KNOWN_TEMPLATES): KnownMatch | undefined {
  const h = sha256(template);
  const trimmed = template.trim();
  for (const k of library) if (k.sha256 === h || k.text.trim() === trimmed) return { known: k, similarity: 1, exact: true };
  let best: KnownMatch | undefined;
  for (const k of library) {
    const s = similarity(template, k.text);
    if (!best || s > best.similarity) best = { known: k, similarity: s, exact: false };
  }
  return best;
}

export { KNOWN_TEMPLATES };
