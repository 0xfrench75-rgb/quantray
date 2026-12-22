import { BlobSource, HttpRangeSource, type ByteSource } from "../src/core/source.js";
import { scanSource, type FileReport } from "../src/core/scan.js";
import { resolveRemoteTargets, openRemoteTarget } from "../src/core/targets.js";
import { analyzeTemplate, type TemplateAnalysis } from "../src/core/template/analyze.js";
import { BrowserRenderer } from "../src/render/browser.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const renderer = new BrowserRenderer(new URL("./worker.js", import.meta.url));
const cache = new Map<string, Promise<TemplateAnalysis>>();

/** Every bit of text from a scanned file goes in with textContent, never innerHTML. */
function el(tag: string, attrs: Record<string, string> = {}, ...kids: Array<Node | string | undefined | false>): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  for (const k of kids) if (k !== undefined && k !== false) e.append(k);
  return e;
}

function size(n?: number) {
  if (n === undefined) return "?";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)} KB`;
  return `${n} B`;
}

const status = (s: string) => ($("status").textContent = s);
const VERDICT_TEXT: Record<string, string> = {
  PASS: "PASS",
  REVIEW: "REVIEW: read the warnings",
  QUARANTINE: "QUARANTINE: don't load this model",
  ERROR: "ERROR",
};
const badge = (v: string) => el("span", { class: `verdict v-${v}` }, VERDICT_TEXT[v] ?? v);

function findingsList(items: Array<{ severity: string; message: string; excerpt?: string; id?: string }>) {
  const ul = el("ul", { class: "findings" });
  for (const f of items) {
    if (f.id === "known" || f.id === "state-error") continue;
    ul.append(el("li", { class: f.severity }, f.message, f.excerpt ? el("span", { class: "excerpt" }, f.excerpt) : undefined));
  }
  return ul;
}

/** The prompt the model sees, with injected or flagged text marked. */
function promptView(a: TemplateAnalysis, stateId: string): HTMLElement {
  const s = a.states.find((x) => x.id === stateId)!;
  const pre = el("pre", { class: "prompt" });
  if (!s.ok) {
    pre.textContent = `The template refuses this state: ${s.error}`;
    return pre;
  }
  const marks = new Set<string>(s.addedVsReference ?? []);
  for (const f of a.findings)
    if (f.state === stateId && f.excerpt) for (const p of f.excerpt.replace(/^…|…$/g, "").split("⏎")) if (p.trim().length > 8) marks.add(p.trim());
  const text = s.output!;
  // Find marked ranges, then build text and <mark> nodes.
  const ranges: Array<[number, number]> = [];
  for (const m of marks) {
    let i = text.indexOf(m);
    while (i >= 0 && m) {
      ranges.push([i, i + m.length]);
      i = text.indexOf(m, i + m.length);
    }
  }
  ranges.sort((x, y) => x[0] - y[0]);
  let pos = 0;
  for (const [a0, b0] of ranges) {
    if (a0 < pos) continue;
    pre.append(text.slice(pos, a0), el("mark", {}, text.slice(a0, b0)));
    pos = b0;
  }
  pre.append(text.slice(pos));
  return pre;
}

function analysisCard(a: TemplateAnalysis): HTMLElement {
  const card = el("div", { class: "card" });
  card.append(
    el("div", {}, el("b", {}, a.key), " ", badge(a.verdict)),
    el(
      "div",
      { class: "facts" },
      a.known
        ? a.known.exact
          ? `Matches the official ${a.known.name} template exactly. `
          : `Closest official template: ${a.known.name} (${Math.round(a.known.similarity * 100)}% alike). `
        : "Not a known official template. ",
      `Rendered in ${a.states.filter((s) => s.ok).length} of ${a.states.length} agent states with ${a.probes.count} trigger probes (${a.renders} renders, ${(a.ms / 1000).toFixed(1)} s).`,
    ),
    findingsList(a.findings),
  );
  let current = a.findings.find((f) => f.state && f.severity !== "info")?.state ?? "plain";
  const tabs = el("div", { class: "tabs" });
  const agent = el("input", { type: "checkbox" }) as HTMLInputElement;
  const holder = el("div");
  const show = (id: string) => {
    current = id;
    agent.checked = a.states.find((s) => s.id === id)?.label.startsWith("agent") || id === "tool-result";
    for (const b of tabs.querySelectorAll("button")) b.classList.toggle("on", b.getAttribute("data-id") === id);
    holder.replaceChildren(promptView(a, id));
  };
  for (const s of a.states) {
    const b = el("button", { type: "button", "data-id": s.id }, s.label) as HTMLButtonElement;
    b.onclick = () => show(s.id);
    tabs.append(b);
  }
  agent.onchange = () => show(agent.checked ? "tools" : "plain");
  card.append(el("div", { class: "xray-head" }, el("label", { class: "toggle" }, agent, "Agent mode (tools=[bash, web_fetch])"), tabs), holder);
  show(current);
  return card;
}

function fileCard(r: FileReport): HTMLElement {
  const pct = r.fileSize ? ` (${((r.bytesRead / r.fileSize) * 100).toFixed(r.bytesRead / r.fileSize < 0.01 ? 3 : 1)}%)` : "";
  const facts = el(
    "div",
    { class: "facts" },
    "Read ", el("b", {}, `${size(r.bytesRead)} of ${size(r.fileSize)}`), `${pct} in ${r.requests} requests, ${(r.ms / 1000).toFixed(2)} s.`,
    r.header ? ` GGUF v${r.header.version}, ${r.header.tensorCount} tensors, ${r.header.kvCount} metadata keys${r.header.architecture ? `, ${r.header.architecture}` : ""}.` : "",
    r.trailingBytes !== undefined ? (r.trailingBytes > 0 ? ` ${r.trailingBytes.toLocaleString()} bytes after the last tensor.` : " No extra bytes after the last tensor.") : "",
  );
  const card = el("div", { class: "card" }, el("div", {}, el("b", {}, r.source), " ", badge(r.verdict)), facts);
  const structural = r.findings.filter((f) => f.id !== "no-template" || r.templates.length === 0);
  if (structural.length) card.append(findingsList(structural));
  if (r.error) card.append(el("p", {}, r.error));
  const wrap = el("div", {}, card);
  for (const a of r.analyses) wrap.append(analysisCard(a));
  return wrap;
}

async function scanOne(src: ByteSource, label: string): Promise<FileReport> {
  const timer = setInterval(() => status(`Reading ${label}: ${size(src.bytesFetched)} of ${size(src.size)}…`), 100);
  try {
    const r = await scanSource(src, { renderer, cache });
    r.source = label;
    return r;
  } finally {
    clearInterval(timer);
  }
}

function busy(on: boolean) {
  for (const id of ["scan", "scanPaste"]) ($(id) as HTMLButtonElement).disabled = on;
}

async function scanTarget(input: string) {
  const results = $("results");
  results.replaceChildren();
  busy(true);
  try {
    status("Looking up the file…");
    const targets = (await resolveRemoteTargets(input)).slice(0, 40);
    if (targets.length === 1) {
      const r = await scanOne(openRemoteTarget(targets[0]), targets[0].display);
      status("");
      results.append(fileCard(r));
      return;
    }
    const table = el("table", { class: "files" });
    const detail = el("div");
    results.append(el("div", { class: "card" }, el("b", {}, `${targets.length} GGUF files`), table), detail);
    for (const t of targets) {
      const row = el("tr", {}, el("td", {}, t.display), el("td", {}, t.listedSize ? size(t.listedSize) : ""), el("td", {}, "…"));
      table.append(row);
      const r = await scanOne(openRemoteTarget(t), t.display);
      row.lastElementChild!.replaceChildren(badge(r.verdict));
      row.onclick = () => detail.replaceChildren(fileCard(r));
    }
    status("Pick a file to see its X-ray.");
  } catch (e) {
    status("");
    results.append(
      el(
        "div",
        { class: "card" },
        badge("ERROR"),
        " ",
        String((e as Error).message),
        /Failed to fetch|NetworkError|CORS/i.test(String(e)) ? " The host may not allow browser requests; the command-line version works with any host: npx github:0xfrench75-rgb/quantray <url>" : "",
      ),
    );
  } finally {
    busy(false);
  }
}

$("form").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = ($("target") as HTMLInputElement).value.trim();
  if (v) {
    history.replaceState(null, "", `#${encodeURIComponent(v)}`);
    void scanTarget(v);
  }
});

$("file").addEventListener("change", async () => {
  const f = ($("file") as HTMLInputElement).files?.[0];
  if (!f) return;
  $("results").replaceChildren();
  busy(true);
  const r = await scanOne(new BlobSource(f, f.name), f.name);
  busy(false);
  status("");
  $("results").append(fileCard(r));
});

$("pasteToggle").addEventListener("click", () => ($("pasteBox").hidden = !$("pasteBox").hidden));
$("scanPaste").addEventListener("click", async () => {
  const t = ($("paste") as HTMLTextAreaElement).value;
  if (!t.trim()) return;
  busy(true);
  status("Rendering the template in every agent state…");
  const a = await analyzeTemplate("pasted template", t, { renderer });
  busy(false);
  status("");
  $("results").replaceChildren(analysisCard(a));
});

// Deep links: page.html#OWNER/REPO:FILE.gguf
if (location.hash.length > 1) {
  const v = decodeURIComponent(location.hash.slice(1));
  ($("target") as HTMLInputElement).value = v;
  void scanTarget(v);
}

// Exposed for the end-to-end test.
(window as unknown as { quantray: unknown }).quantray = { HttpRangeSource };
