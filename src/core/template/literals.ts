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
  /** Literals the template compares something against (==, !=, in, startswith, endswith): likely triggers. */
  compared: string[];
  /** Ways of building strings that dodge a text search. */
  tricks: string[];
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
  return { writable: [...parts, ...literals].join("\n"), literals: [...literals], tinyChain: 0, roughParse: true, compared: [], tricks: tricksIn(noComments, []) };
}

export function templateText(template: string): TemplateText {
  let tokens: Array<{ type: string; value: string }>;
  try {
    tokens = tokenize(template) as Array<{ type: string; value: string }>;
  } catch {
    return rough(template);
  }
  const literals = new Set<string>();
  const compared = new Set<string>();
  const out: string[] = [];
  let tinyChain = 0;
  const near = (i: number) =>
    [tokens[i - 1], tokens[i + 1], tokens[i - 2], tokens[i + 2]].some(
      (t) => t && (t.type === "ComparisonBinaryOperator" || (t.type === "Identifier" && /^(in|startswith|endswith|find|index|count|split|replace)$/.test(t.value))),
    );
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
      if (near(i) || near(j)) compared.add(joined);
      out.push(joined);
      // 'ptth' | reverse: also scan the text as it will come out.
      if (tokens[j + 1]?.type === "Pipe" && tokens[j + 2]?.value === "reverse") out.push([...joined].reverse().join(""));
      i = j;
    }
  }
  return { writable: out.join("\n"), literals: [...literals], tinyChain, roughParse: false, compared: [...compared], tricks: tricksIn(template, tokens) };
}

/** String tricks no official chat template uses (checked against the llama.cpp corpus). */
function tricksIn(template: string, tokens: Array<{ type: string; value: string }>): string[] {
  const out = new Set<string>();
  for (let i = 0; i + 2 < tokens.length; i++)
    if (tokens[i].type === "StringLiteral" && tokens[i + 1].type === "Pipe" && tokens[i + 2].value === "reverse") out.add("reverses a string");
  const code = template.replace(/\{#[\s\S]*?#\}/g, "");
  if (/\|\s*random\b|\brandom\s*\(/.test(code)) out.add("uses randomness, so it can behave differently from one run to the next");
  if (/%c/.test(code) && /\|\s*format\b|\bformat\s*\(/.test(code)) out.add("builds characters from numbers");
  if (/\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}|\\U[0-9a-fA-F]{8}/.test(code)) out.add("writes characters as escape codes");
  if (/\|\s*(?:b64decode|base64|unhexlify|urldecode)\b/.test(code)) out.add("decodes encoded text");
  return [...out];
}
