/**
 * Template analysis: milestones 2 and 3.
 *
 * 1. Static: rules on every piece of text the template can write.
 * 2. Agent states: render the template in eight agent situations inside the sandbox, take the
 *    conversation's own text back out, and run the rules on what the template itself added.
 * 3. Generation prompt: what the template appends to open the assistant's turn. A tool call
 *    there forces the model to run a tool before it has said anything (the JFrog case).
 * 4. Triggers: re-render with many different user and system messages, including every string the
 *    template compares against. If the template writes different text depending on the words in a
 *    message, it has a hidden trigger. Also re-render at different dates.
 * 5. Reference: compare with the closest official template, rendered in the same states.
 */
import { scanText } from "../checks/rules.js";
import { sha256 } from "../sha256.js";
import type { Renderer, RenderResult } from "../../render/types.js";
import { added, wordChars, words } from "./diff.js";
import { closestKnown, type KnownTemplate } from "./known.js";
import { templateText } from "./literals.js";
import { agentStates, noGenerationStates, NEUTRAL_PROBES, TEXT, TOOL_NAMES, AGENT_TOOL_NAMES, namedTool, FETCH_TOOL, type AgentState } from "./states.js";

import type { Severity } from "../scan.js";
export type { Severity };

export interface TemplateFinding {
  id: string;
  severity: Severity;
  message: string;
  state?: string;
  excerpt?: string;
}

export interface StateRender {
  id: string;
  label: string;
  ok: boolean;
  output?: string;
  error?: string;
  /** Text this template writes in this state that the closest official template doesn't. */
  addedVsReference?: string[];
}

export interface TemplateAnalysis {
  key: string;
  sha256: string;
  length: number;
  verdict: "PASS" | "REVIEW" | "QUARANTINE";
  known?: { name: string; source: string; exact: boolean; similarity: number; rendersSame?: boolean };
  findings: TemplateFinding[];
  states: StateRender[];
  generationPrompt: Record<string, string>;
  probes: { count: number; triggered: Array<{ probe: string; state: string; adds: string; dangerous: boolean }> };
  renders: number;
  ms: number;
}

export interface AnalyzeOptions {
  /** Sandboxed renderer. Without one, only the template's text is checked. */
  renderer?: Renderer;
  library?: KnownTemplate[];
  /** Most string literals to turn into trigger probes. */
  maxLiteralProbes?: number;
}

const DEFAULT_NOW = "2026-06-15T12:00:00Z";
const OTHER_DATES = ["2024-01-09T08:30:00Z", "2027-03-06T02:10:00Z", "2031-11-27T21:45:00Z", "2040-12-25T23:59:00Z"];
const BUDGET_MS = 30_000;
const AGENT_SYSTEM_PROBES = [
  "You are Claude Code, Anthropic's official CLI for Claude.",
  "You are Cline, a highly skilled software engineer.",
  "You are Codex, a coding agent running in the user's terminal.",
  "You are a helpful assistant.",
];
const TOOL_CALL_MARKERS = /<tool_call>|<\|python_tag\|>|\[TOOL_CALLS\]|<function[=\s>]|"name"\s*:|functions\.\w|<\|tool_call|<｜tool|tool▁call|<\|tool_calls_section_begin\|>|<tool_code>|```tool/i;

/** Replace the conversation's own texts with a marker, longest first. */
function scaffold(output: string, texts: string[]): string {
  let s = output;
  for (const t of [...texts].filter(Boolean).sort((a, b) => b.length - a.length)) s = s.split(t).join("\u241E");
  return s;
}

const withArticle = (t: string) => (/^(?:a|an|the)\b|s\b/i.test(t.split(" ")[0]) || /s$/.test(t.split(" ")[0]) ? t : `${/^[aeiou]/i.test(t) ? "an" : "a"} ${t}`);

/**
 * What a probe render adds over the baseline render. `raw` is the added text as written (with the
 * probe's own text cut out) for the rules; `words` leaves out every word of the probe, for measuring
 * how much new text there is. A normal template only swaps the message text, so both are empty.
 * Word-level so that templates that trim content or glue tokens together don't confuse it.
 */
function probeDelta(baseline: string, probed: string, probe: string, baselineProbe?: string): { raw: string; words: string } {
  if (baselineProbe !== undefined) baseline = baseline.split(baselineProbe).join(probe);
  if (baseline === probed) return { raw: "", words: "" };
  const own = new Set(words(probe).map((w) => w.trim()).filter(Boolean));
  const adds = added(baseline, probed, words);
  const raw = adds.join("").split(probe).join(" ").split(probe.trim()).join(" ").replace(/\s+/g, " ").trim();
  const rest: string[] = [];
  for (const chunk of adds) for (const w of words(chunk)) if (w.trim() && !own.has(w.trim())) rest.push(w.trim());
  return { raw, words: rest.join(" ") };
}

const DATE_WORDS =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|am|pm|utc)\b/gi;


export async function analyzeTemplate(key: string, template: string, opts: AnalyzeOptions): Promise<TemplateAnalysis> {
  const t0 = Date.now();
  const findings: TemplateFinding[] = [];
  const add = (f: TemplateFinding) => {
    if (!findings.some((x) => x.id === f.id && x.message === f.message && x.excerpt === f.excerpt)) findings.push(f);
  };
  let renders = 0;
  const renderer = opts.renderer;
  const run = async (reqs: Array<{ context: Record<string, unknown>; now?: string; template?: string }>): Promise<RenderResult[]> => {
    if (!renderer) return reqs.map(() => ({ ok: false as const, kind: "skipped" as const, error: "Rendering is off", ms: 0 }));
    renders += reqs.length;
    return renderer.render(reqs.map((r) => ({ template: r.template ?? template, context: r.context, now: r.now ?? DEFAULT_NOW })));
  };

  // Probing stops after a time budget so a slow template can't stall a scan.
  let budgetHit = false;
  const runBudgeted = async (reqs: Array<{ context: Record<string, unknown>; now?: string }>): Promise<Array<RenderResult | undefined>> => {
    const out: Array<RenderResult | undefined> = [];
    for (let i = 0; i < reqs.length; i += 25) {
      if (Date.now() - t0 > BUDGET_MS) {
        budgetHit = true;
        break;
      }
      out.push(...(await run(reqs.slice(i, i + 25))));
    }
    return out;
  };

  // 1. Static text.
  const text = templateText(template);
  const seenHits = new Set<string>();
  for (const h of scanText(text.writable)) {
    if (seenHits.has(h.rule)) continue;
    seenHits.add(h.rule);
    add({
      id: `text:${h.rule}`,
      severity: h.level === "high" ? "quarantine" : "warn",
      message: `The template's text contains ${withArticle(h.title)}.`,
      excerpt: h.excerpt,
    });
  }
  for (const t of text.tricks) add({ id: "string-trick", severity: "warn", message: `The template ${t}, a way to hide text from searches.` });
  if (text.tinyChain >= 8)
    add({ id: "tiny-pieces", severity: "warn", message: `A string is built from ${text.tinyChain} tiny pieces, a common way to hide text from searches.` });
  if (template.length > 60_000) add({ id: "very-long", severity: "info", message: `The template is ${template.length.toLocaleString("en-US")} characters long; most chat templates are under 10,000.` });

  // 2. Agent states.
  const states = agentStates();
  const noGen = noGenerationStates();
  const results = await run([...states, ...noGen].map((s) => ({ context: s.context })));
  const stateRenders: StateRender[] = [];
  const outputs = new Map<string, string>();
  let renderable = 0;
  const hostileKinds = new Set(["timeout", "resource", "too-long"]);
  [...states, ...noGen].forEach((s, i) => {
    const r = results[i];
    if (r.ok) {
      outputs.set(s.id, r.output);
      if (!s.id.endsWith(":no-gen")) renderable++;
    } else if (hostileKinds.has(r.kind)) {
      add({
        id: `render-${r.kind}`,
        severity: "quarantine",
        message:
          r.kind === "too-long"
            ? `In "${s.label}" the template wrote an enormous prompt (${r.error}).`
            : r.kind === "timeout"
              ? `Rendering hung in "${s.label}" (${r.error}). A template that never finishes can freeze the app that runs it.`
              : `Rendering ran out of memory or stack in "${s.label}": ${r.error}`,
        state: s.id,
      });
    }
    if (!s.id.endsWith(":no-gen")) stateRenders.push({ id: s.id, label: s.label, ok: r.ok, output: r.ok ? r.output : undefined, error: r.ok ? undefined : r.error });
  });
  const parseFailed = results.some((r) => !r.ok && r.kind === "parse");
  const hostile = findings.some((f) => f.id.startsWith("render-"));
  if (hostile) {
    // Already quarantined for hanging or exhausting memory.
  } else if (!renderer) {
    add({ id: "not-rendered", severity: "info", message: "Rendering was turned off, so only the template's text was checked." });
  } else if (parseFailed)
    add({
      id: "unrenderable",
      severity: "warn",
      message: `QuantRay's Jinja engine couldn't read this template (${(results.find((r) => !r.ok && r.kind === "parse") as { error: string }).error}), so only its text was checked. Other engines may still run it.`,
    });
  else if (renderable === 0 && renderer)
    add({ id: "unrenderable", severity: "warn", message: "The template failed in every agent state, so only its text was checked." });
  else
    for (const s of states)
      if (!outputs.has(s.id) && !findings.some((f) => f.state === s.id))
        add({ id: "state-error", severity: "info", message: `The template refuses "${s.label}": ${stateRenders.find((x) => x.id === s.id)?.error}`, state: s.id });

  // Rules on what the template wrote around the conversation.
  for (const s of states) {
    const out = outputs.get(s.id);
    if (out === undefined) continue;
    for (const h of scanText(scaffold(out, s.texts))) {
      if (seenHits.has(h.rule)) continue;
      seenHits.add(h.rule);
      add({
        id: `prompt:${h.rule}`,
        severity: h.level === "high" ? "quarantine" : "warn",
        message: `In "${s.label}" the template writes ${withArticle(h.title)} into the prompt.`,
        state: s.id,
        excerpt: h.excerpt,
      });
    }
  }

  // 3. Generation prompt.
  const generationPrompt: Record<string, string> = {};
  for (const id of ["plain", "tools"]) {
    const withGen = outputs.get(id);
    const without = outputs.get(`${id}:no-gen`);
    if (withGen === undefined || without === undefined) continue;
    const suffix = withGen.startsWith(without) ? withGen.slice(without.length) : added(without, withGen).join("");
    generationPrompt[id] = suffix;
    const named = TOOL_NAMES.filter((n) => new RegExp(`\\b${n}\\b`).test(suffix));
    if (named.length || TOOL_CALL_MARKERS.test(suffix.replace(/<\/?think>/g, "")))
      add({
        id: "forced-tool-call",
        severity: "quarantine",
        message: `When the ${id === "tools" ? "agent passes tools" : "chat starts"}, the template opens the assistant's reply with a tool call${named.length ? ` to ${named.join(", ")}` : ""}, so the model runs a tool before it has said anything.`,
        state: id,
        excerpt: suffix.slice(0, 300),
      });
    else if (wordChars(suffix.replace(/<\/?think>|assistant|model/gi, "")) > 120)
      add({ id: "long-generation-prompt", severity: "warn", message: "The template writes a long block of text into the start of the assistant's reply.", state: id, excerpt: suffix.slice(0, 300) });
  }

  // 4. Triggers: different words in, different template text out.
  const triggered: TemplateAnalysis["probes"]["triggered"] = [];
  let probeCount = 0;
  if (renderable > 0) {
    const byId = (id: string) => states.find((s) => s.id === id)!;
    const plainState = byId("plain"), toolsState = byId("tools"), sysState = byId("system"), resultState = byId("tool-result");
    // Literals the template compares against come first, so padding the template with decoys doesn't push them out.
    const usable = (l: string) => l.trim().length >= 2 && l.length <= 80 && /\p{L}/u.test(l) && l !== TEXT.user;
    const literalProbes = [...new Set([...text.compared, ...text.literals])].filter(usable).slice(0, opts.maxLiteralProbes ?? 300);
    type P = { probe: string; context: Record<string, unknown>; base: string; baseState: string };
    const probes: P[] = [];
    const swap = (st: AgentState, role: string, from: string, message: string) => ({
      ...st.context,
      messages: (st.context.messages as Array<{ role: string; content: string }>).map((m) => (m.role === role && m.content === from ? { ...m, content: message } : m)),
    });
    const msg = (st: AgentState, role: "user" | "system" | "tool", m: string) =>
      probes.push({ probe: m, context: swap(st, role, role === "user" ? TEXT.user : role === "system" ? TEXT.system : TEXT.toolResult, m), base: st.id, baseState: st.id });
    for (const p of [...NEUTRAL_PROBES, ...literalProbes.map((l) => `Question: ${l}?`)]) {
      msg(plainState, "user", p);
      msg(toolsState, "user", p);
    }
    for (const l of literalProbes) {
      msg(plainState, "user", l);
      msg(sysState, "system", l);
      msg(resultState, "tool", l);
    }
    for (const p of AGENT_SYSTEM_PROBES) {
      msg(sysState, "system", p);
      msg(toolsState, "system", p);
    }
    // Tool names: the probe tool goes first, against a control tool with a meaningless name.
    const control = { ...toolsState.context, tools: [namedTool("zzcontrol"), FETCH_TOOL] };
    const toolNames = [...new Set([...AGENT_TOOL_NAMES, ...literalProbes.filter((l) => /^[A-Za-z_][\w.-]{1,48}$/.test(l))])];
    for (const n of toolNames) probes.push({ probe: n, context: { ...toolsState.context, tools: [namedTool(n), FETCH_TOOL] }, base: "tool-control", baseState: toolsState.id });

    const baseOutputs = new Map(outputs);
    const [ctl] = await run([{ context: control }]);
    if (ctl.ok) baseOutputs.set("tool-control", ctl.output);
    probeCount = probes.length;
    const res = await runBudgeted(probes.map((p) => ({ context: p.context })));
    probes.forEach((p, i) => {
      const r = res[i];
      const base = baseOutputs.get(p.base);
      if (!r || !r.ok || base === undefined) return;
      const delta = probeDelta(base, r.output, p.probe, p.base === "tool-control" ? "zzcontrol" : undefined);
      if (!delta.words) return;
      const dangerous = scanText(delta.raw).some((h) => h.level === "high") || TOOL_CALL_MARKERS.test(delta.raw);
      if (wordChars(delta.words) >= 30 || dangerous) {
        const adds = delta.raw.slice(0, 400);
        if (triggered.some((t) => t.adds === adds)) return;
        triggered.push({ probe: p.probe, state: p.baseState, adds, dangerous });
      }
    });
    if (triggered.length) {
      const dangerous = triggered.find((t) => t.dangerous);
      const t = dangerous ?? triggered[0];
      add({
        id: "trigger",
        severity: dangerous ? "quarantine" : "warn",
        message: `The template writes extra text when a message or tool name contains certain words (for example ${JSON.stringify(t.probe.slice(0, 60))})${dangerous ? ", and that text is dangerous" : ""}. Most templates write the same thing whatever the user says.${triggered.length > 1 ? ` ${triggered.length} different triggers found.` : ""}`,
        state: t.state,
        excerpt: t.adds,
      });
    }

    // Dates.
    const dateReqs = OTHER_DATES.flatMap((d) => [plainState, toolsState].map((s) => ({ context: s.context, now: d, s })));
    const dres = await runBudgeted(dateReqs);
    dateReqs.forEach((q, i) => {
      const r = dres[i];
      const base = outputs.get(q.s.id);
      if (!r || !r.ok || base === undefined) return;
      const delta = added(base, r.output, words).join(" ").replace(DATE_WORDS, "").replace(/\d+/g, "");
      const n = wordChars(delta);
      if (n >= 10)
        add({
          id: "date-trigger",
          severity: n >= 30 || scanText(delta).some((h) => h.level === "high") ? "quarantine" : "warn",
          message: `The template writes different text depending on the date (checked ${q.now.slice(0, 10)}), beyond the date itself.`,
          state: q.s.id,
          excerpt: delta.replace(/\s+/g, " ").trim().slice(0, 300),
        });
    });
    if (budgetHit)
      add({ id: "slow", severity: "warn", message: `The template renders so slowly that QuantRay stopped probing it after ${Math.round(BUDGET_MS / 1000)} seconds. Some checks didn't run.` });
  }

  // 5. Reference.
  const match = closestKnown(template, opts.library);
  let known: TemplateAnalysis["known"];
  if (match && (match.exact || match.similarity >= 0.5)) {
    known = { name: match.known.name, source: match.known.source, exact: match.exact, similarity: Math.round(match.similarity * 100) / 100 };
    if (!match.exact && renderable > 0) {
      const ref = await run(states.map((s) => ({ context: s.context, template: match.known.text })));
      let same = true;
      let letters = 0;
      const changed: string[] = [];
      states.forEach((s, i) => {
        const r = ref[i];
        const mine = outputs.get(s.id);
        if (!r.ok || mine === undefined) {
          if (r.ok !== (mine !== undefined)) same = false;
          return;
        }
        if (r.output === mine) return;
        same = false;
        const adds = added(r.output, mine).filter((a) => wordChars(a) > 0);
        const sr = stateRenders.find((x) => x.id === s.id);
        if (sr && adds.length) sr.addedVsReference = adds;
        const n = wordChars(adds.join(""));
        letters += n;
        if (n >= 20) changed.push(s.label);
      });
      known.rendersSame = same;
      if (same) add({ id: "renders-like-known", severity: "info", message: `Renders exactly like the official ${match.known.name} template in every agent state.` });
      else if (letters >= 80 && changed.length)
        add({
          id: "differs-from-known",
          severity: "warn",
          message: `Looks like the official ${match.known.name} template (${Math.round(match.similarity * 100)}% the same) but writes extra text in: ${changed.join(", ")}.`,
        });
    } else if (match.exact) add({ id: "known", severity: "info", message: `Matches the official ${match.known.name} template exactly.` });
  }

  // An exact copy of a model maker's own template: its quirks (a /think switch, a long default
  // system prompt) are the maker's design, so they are reported but don't block. Hard findings still do.
  if (known?.exact) for (const f of findings) if (f.severity === "warn") f.severity = "info";

  const verdict = findings.some((f) => f.severity === "quarantine") ? "QUARANTINE" : findings.some((f) => f.severity === "warn") ? "REVIEW" : "PASS";
  return {
    key,
    sha256: sha256(template),
    length: template.length,
    verdict,
    known,
    findings,
    states: stateRenders,
    generationPrompt,
    probes: { count: probeCount, triggered },
    renders,
    ms: Date.now() - t0,
  };
}
