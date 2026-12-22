/**
 * Pulls the text a template can write out of the template's source: plain text between tags and
 * string literals (with literal chains like 'ht' ~ 'tp' joined). Comments are left out.
 */
import { tokenize } from "@huggingface/jinja";

export interface TemplateText {
  /** Text outside tags plus every string literal and literal chain, one per line. */
  writable: string;
  /** Distinct string literals, for building trigger probes. */
  literals: string[];
  /** Longest run of 1-2 character literals joined with ~ or +: a sign of a string built to dodge search. */
  tinyChain: number;
  /** The lexer failed, so a rough regex split was used instead. */
  roughParse: boolean;
}

function rough(template: string): TemplateText {
  const noComments = template.replace(/\{#[\s\S]*?#\}/g, "");
  const literals = new Set<string>();
  const parts: string[] = [];
  const tagRe = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(noComments))) {
    parts.push(noComments.slice(last, m.index));
    for (const s of m[0].matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g)) {
      const v = (s[1] ?? s[2]).replace(/\\n/g, "\n").replace(/\\(.)/g, "$1");
      literals.add(v);
    }
    last = m.index + m[0].length;
  }
  parts.push(noComments.slice(last));
  return { writable: [...parts, ...literals].join("\n"), literals: [...literals], tinyChain: 0, roughParse: true };
}

export function templateText(template: string): TemplateText {
  let tokens: Array<{ type: string; value: string }>;
  try {
    tokens = tokenize(template) as Array<{ type: string; value: string }>;
  } catch {
    return rough(template);
  }
  const literals = new Set<string>();
  const out: string[] = [];
  let tinyChain = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "Text") out.push(t.value);
    else if (t.type === "StringLiteral") {
      // Join 'a' ~ 'b' + 'c' chains into one string.
      let joined = t.value;
      let tiny = t.value.length <= 2 ? 1 : 0;
      let j = i;
      while (
        tokens[j + 1]?.type === "AdditiveBinaryOperator" &&
        (tokens[j + 1].value === "~" || tokens[j + 1].value === "+") &&
        tokens[j + 2]?.type === "StringLiteral"
      ) {
        const next = tokens[j + 2].value;
        joined += next;
        tiny = next.length <= 2 ? tiny + 1 : 0;
        tinyChain = Math.max(tinyChain, tiny);
        literals.add(next);
        j += 2;
      }
      literals.add(t.value);
      literals.add(joined);
      out.push(joined);
      i = j;
    }
  }
  return { writable: out.join("\n"), literals: [...literals], tinyChain, roughParse: false };
}
