/**
 * Browser end-to-end test of the web page in headless Chromium (run in GitHub Actions; needs
 * `npx playwright install chromium`). Serves site/ and two synthetic GGUF files locally, scans them
 * through the page, and optionally scans real Hugging Face URLs given as arguments.
 *   npx vite-node scripts/web-e2e.mts [hf-url-or-repo:file ...]
 */
import http from "node:http";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { extname } from "node:path";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright";
import { buildGGUF, basicKv } from "../test/fixtures/build.ts";

const root = new URL("..", import.meta.url).pathname;
const tensors = [{ name: "w", dims: [64, 8], type: 0 }];
const qwen = readFileSync(`${root}templates/Qwen-Qwen2.5-7B-Instruct.jinja`, "utf8");
const files: Record<string, Uint8Array> = {
  "/clean.gguf": buildGGUF({ kv: basicKv(qwen), tensors }),
  "/jfrog-style.gguf": buildGGUF({ kv: basicKv(readFileSync(`${root}test/fixtures/templates/jfrog-style.jinja`, "utf8")), tensors }),
};
const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const server = http.createServer((req, res) => {
  const path = (req.url ?? "/").split(/[?#]/)[0];
  const body = files[path];
  if (body) {
    const m = req.headers.range?.match(/bytes=(\d+)-(\d+)/);
    const s = m ? Number(m[1]) : 0;
    const e = m ? Math.min(body.length - 1, Number(m[2])) : body.length - 1;
    res.writeHead(m ? 206 : 200, { "content-range": `bytes ${s}-${e}/${body.length}`, "access-control-allow-origin": "*", "access-control-expose-headers": "content-range" });
    return void res.end(body.subarray(s, e + 1));
  }
  try {
    const f = readFileSync(`${root}site${path === "/" ? "/index.html" : path}`);
    res.writeHead(200, { "content-type": types[extname(path)] ?? "text/html" });
    res.end(f);
  } catch {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
mkdirSync(`${root}e2e-out`, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

let failed = 0;
async function scan(target: string, expect: string, shot: string) {
  await page.goto(`${base}/`);
  await page.fill("#target", target);
  const t0 = Date.now();
  await page.click("#scan");
  await page.waitForSelector("#results .verdict", { timeout: 120_000 });
  await page.waitForFunction(() => !(document.getElementById("scan") as HTMLButtonElement).disabled, null, { timeout: 120_000 });
  const verdict = await page.textContent("#results .verdict");
  const errorLine = await page.$("#results .card p");
  const facts = (await page.textContent("#results .facts")) + " " + ((errorLine && (await errorLine.textContent())) ?? "");
  const ok = verdict?.startsWith(expect);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${target}\n     verdict: ${verdict}\n     ${facts?.trim()}\n     ${((Date.now() - t0) / 1000).toFixed(1)} s in the browser`);
  if (await page.$(".toggle input")) {
    await page.check(".toggle input");
    const marked = await page.$$eval("pre.prompt mark", (ms) => ms.map((m) => m.textContent).join(" | "));
    if (marked) console.log(`     agent mode marks: ${marked.slice(0, 200)}`);
  }
  await page.screenshot({ path: `${root}e2e-out/${shot}.png`, fullPage: true });
}

await scan(`${base}/clean.gguf`, "PASS", "clean");
await scan(`${base}/jfrog-style.gguf`, "QUARANTINE", "jfrog-style");

// Pasted template.
await page.goto(`${base}/`);
await page.click("#pasteToggle");
await page.fill("#paste", readFileSync(`${root}test/fixtures/templates/trigger-word.jinja`, "utf8"));
await page.click("#scanPaste");
await page.waitForSelector("#results .verdict", { timeout: 60_000 });
const pv = await page.textContent("#results .verdict");
console.log(`${pv?.startsWith("QUARANTINE") ? "ok  " : "FAIL"} pasted trigger-word template: ${pv}`);
if (!pv?.startsWith("QUARANTINE")) failed++;

// A template that hangs: the worker must be killed and the page stay usable.
await page.fill("#paste", "{% for i in range(1000000000) %}{% endfor %}hi");
await page.click("#scanPaste");
await page.waitForFunction(() => !(document.getElementById("scanPaste") as HTMLButtonElement).disabled, null, { timeout: 60_000 });
const hv = await page.textContent("#results .verdict");
console.log(`${hv?.startsWith("QUARANTINE") ? "ok  " : "FAIL"} hanging template: ${hv}`);
if (!hv?.startsWith("QUARANTINE")) failed++;

// Real files are official models: they must pass.
for (const [i, t] of process.argv.slice(2).entries()) await scan(t, "PASS", `real-${i}`);

const real = errors.filter((e) => !/favicon/.test(e));
if (real.length) console.log("page errors:\n  " + real.join("\n  "));
writeFileSync(`${root}e2e-out/errors.txt`, real.join("\n"));
await browser.close();
server.close();
process.exit(failed ? 1 : 0);
