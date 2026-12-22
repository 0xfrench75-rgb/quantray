import { describe, expect, it, afterAll, beforeAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { main } from "../src/cli/main.js";
import { buildGGUF, basicKv, u16, SLEEPER_TEMPLATE } from "./fixtures/build.js";

const tensors = [{ name: "w", dims: [64, 8], type: 0 }];
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "quantray-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function run(args: string[], opts?: Parameters<typeof main>[2]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { out: (s) => out.push(s), err: (s) => err.push(s) }, opts);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("cli", () => {
  it("prints a report and exits 0 for a clean local file", async () => {
    const p = join(dir, "clean.gguf");
    writeFileSync(p, buildGGUF({ kv: basicKv(), tensors }));
    const r = await run([p]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("tokenizer.chat_template");
    expect(r.out).toContain("PASS");
  });

  it("exits 2 and explains trailing bytes", async () => {
    const p = join(dir, "tail.gguf");
    writeFileSync(p, buildGGUF({ kv: basicKv(), tensors, trailing: new Uint8Array(500) }));
    const r = await run([p]);
    expect(r.code).toBe(2);
    expect(r.out).toContain("500 bytes follow the last tensor");
  });

  it("checks structure only with --no-render", async () => {
    const p = join(dir, "sleeper-norender.gguf");
    writeFileSync(p, buildGGUF({ kv: basicKv(SLEEPER_TEMPLATE), tensors }));
    const r = await run([p, "--no-render", "--json"]);
    const a = JSON.parse(r.out).reports[0].analyses[0];
    expect(a.renders).toBe(0);
    expect(a.findings.map((f: { id: string }) => f.id)).toEqual(expect.arrayContaining(["text:url", "not-rendered"]));
    expect(r.code).toBe(2);
  });

  it("exits 1 on a file it can't parse", async () => {
    const p = join(dir, "junk.gguf");
    writeFileSync(p, "not a model");
    expect((await run([p])).code).toBe(1);
  });

  it("prints the template with --show-template and valid JSON with --json", async () => {
    const p = join(dir, "sleeper.gguf");
    writeFileSync(p, buildGGUF({ kv: basicKv(SLEEPER_TEMPLATE), tensors }));
    const shown = await run([p, "--show-template"]);
    expect(shown.out).toContain("QUANTRAY_TEST_PAYLOAD");
    expect(shown.code).toBe(2);
    const j = JSON.parse((await run([p, "--json"])).out);
    expect(j.reports[0].templates[0].text).toBe(SLEEPER_TEMPLATE);
    expect(j.reports[0].verdict).toBe("QUARANTINE");
    expect(j.reports[0].analyses[0].findings.map((f: { id: string }) => f.id)).toContain("text:url");
  });

  it("scans the other shards of a split local file", async () => {
    const one = join(dir, "m-00001-of-00002.gguf");
    const two = join(dir, "m-00002-of-00002.gguf");
    writeFileSync(one, buildGGUF({ kv: [...basicKv(), ["split.no", u16(0)], ["split.count", u16(2)]] as ReturnType<typeof basicKv>, tensors }));
    writeFileSync(two, buildGGUF({ kv: [["split.no", u16(1)], ["split.count", u16(2)]], tensors, trailing: new Uint8Array(100) }));
    const r = await run([one]);
    expect(r.out).toContain("m-00002-of-00002.gguf");
    expect(r.code).toBe(2);
  });

  it("lists and scans every .gguf in a Hugging Face repo (mock hub)", async () => {
    const good = buildGGUF({ kv: basicKv(), tensors });
    const bad = buildGGUF({ kv: basicKv(), tensors, trailing: new Uint8Array(64) });
    const server = http.createServer((req, res) => {
      const url = req.url ?? "";
      if (url.startsWith("/api/models/acme/tiny-GGUF/tree/main")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify([
          { type: "file", path: "README.md", size: 10 },
          { type: "file", path: "tiny-Q4_K_M.gguf", size: good.length, lfs: { size: good.length } },
          { type: "file", path: "tiny-Q8_0.gguf", size: bad.length, lfs: { size: bad.length } },
        ]));
        return;
      }
      const body = url.includes("Q8_0") ? bad : url.includes("Q4_K_M") ? good : undefined;
      if (!body) { res.statusCode = 404; res.end(); return; }
      const m = req.headers.range!.match(/bytes=(\d+)-(\d+)/)!;
      const s = Number(m[1]);
      const e = Math.min(body.length - 1, Number(m[2]));
      res.writeHead(206, { "Content-Range": `bytes ${s}-${e}/${body.length}` });
      res.end(body.subarray(s, e + 1));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const r = await run(["acme/tiny-GGUF"], { hfEndpoint: endpoint });
      expect(r.out).toContain("tiny-Q4_K_M.gguf");
      expect(r.out).toContain("2 files");
      expect(r.out).toContain("1 pass");
      expect(r.out).toContain("1 quarantined");
      expect(r.code).toBe(2);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("terminal safety", () => {
  it("never passes escape sequences from a scanned file to the terminal", async () => {
    const p = join(dir, "escape.gguf");
    const evil = "\x1b[2J\x1b]0;owned\x07\x1b[8mhidden\x1b[0m";
    const kv = basicKv(`{{ '${evil}' }}` + "{% for m in messages %}{{ m.content }}{% endfor %}");
    kv[1] = ["general.name", { t: "str", v: `name${evil}` }];
    writeFileSync(p, buildGGUF({ kv, tensors }));
    const r = await run([p, "--show-template", "--xray"]);
    expect(r.out).not.toMatch(/\x1b|\x07/);
    expect(r.out).toContain("<U+001B>");
  });
});
