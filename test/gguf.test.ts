import { describe, expect, it, afterAll } from "vitest";
import { BufferSource, HttpRangeSource, readGGUFHeader, scanSource, RangeNotSupportedError } from "../src/core/index.js";
import { buildGGUF, buildHeader, basicKv, bigStrArr, f32Arr, s, u32, u16, SLEEPER_TEMPLATE, BENIGN_TEMPLATE } from "./fixtures/build.js";
import { startServer, fromBytes, virtualFile, type TestServer } from "./server.js";
import { gguf as hfGguf } from "@huggingface/gguf";

const servers: TestServer[] = [];
afterAll(async () => { for (const s of servers) await s.close(); });
async function serve(files: Parameters<typeof startServer>[0], opts?: Parameters<typeof startServer>[1]) {
  const srv = await startServer(files, opts);
  servers.push(srv);
  return srv;
}

const tensors = [
  { name: "tok_embd.weight", dims: [64, 8], type: 0 },
  { name: "output.weight", dims: [64, 8], type: 0 },
];

describe("header parsing", () => {
  it("reads metadata, tensors and the chat template from a small file", async () => {
    const file = buildGGUF({ kv: basicKv(), tensors });
    const h = await readGGUFHeader(new BufferSource(file));
    expect(h.version).toBe(3);
    expect(h.kv.map((e) => e.key)).toContain("tokenizer.chat_template");
    expect(h.kv.find((e) => e.key === "tokenizer.chat_template")!.value).toBe(BENIGN_TEMPLATE);
    expect(h.tensors.map((t) => t.name)).toEqual(["tok_embd.weight", "output.weight"]);
    expect(h.tensorsEnd).toBe(file.length);
  });

  it("agrees with @huggingface/gguf on the same file", async () => {
    const file = buildGGUF({ kv: basicKv(SLEEPER_TEMPLATE), tensors });
    const srv = await serve({ "/m.gguf": fromBytes(file) });
    const theirs = await hfGguf(srv.url("/m.gguf"));
    const ours = await readGGUFHeader(new HttpRangeSource(srv.url("/m.gguf")));
    expect(ours.kv.find((e) => e.key === "tokenizer.chat_template")!.value).toBe(theirs.metadata["tokenizer.chat_template"]);
    expect(ours.kv.find((e) => e.key === "general.architecture")!.value).toBe(theirs.metadata["general.architecture"]);
    expect(ours.tensors.map((t) => [t.name, t.dims.join("x"), t.offset])).toEqual(
      theirs.tensorInfos.map((t) => [t.name, t.shape.map(Number).join("x"), Number(t.offset)]),
    );
    expect(ours.dataOffset).toBe(theirs.tensorDataOffset !== undefined ? Number(theirs.tensorDataOffset) : ours.dataOffset);
  });

  it("finds a template that sits after a large vocabulary, reading only a sliver of a 12.8 GB file", async () => {
    // 150k tokens and 150k merges before the template, like a Qwen-size vocabulary.
    const kv = [
      ["general.architecture", s("qwen2")],
      ["tokenizer.ggml.tokens", bigStrArr(150_000, 7)],
      ["tokenizer.ggml.token_type", { t: "rawArr", item: 5, count: 150_000n, body: new Uint8Array(600_000) }],
      ["tokenizer.ggml.merges", bigStrArr(150_000, 11)],
      ["tokenizer.chat_template", s(SLEEPER_TEMPLATE)],
    ] as Parameters<typeof buildHeader>[0]["kv"];
    const big = [{ name: "w", dims: [32, 100_000_000], type: 0, dataSize: 32 * 100_000_000 * 4 }];
    const { header, dataOffset } = buildHeader({ kv, tensors: big });
    const size = dataOffset + 32 * 100_000_000 * 4;
    const srv = await serve({ "/big.gguf": virtualFile(header, size) });
    const r = await scanSource(new HttpRangeSource(srv.url("/big.gguf")));
    // No renderer here, but the planted address is in the template's text.
    expect(r.verdict).toBe("QUARANTINE");
    expect(r.templates[0].text).toBe(SLEEPER_TEMPLATE);
    expect(r.fileSize).toBe(size);
    expect(r.bytesRead).toBeLessThan(header.length + 9 * 1024 * 1024);
    expect(r.bytesRead / size).toBeLessThan(0.002);
    expect(srv.bytesServed).toBe(r.bytesRead);
  });

  it("jumps over number arrays without fetching them", async () => {
    const kv = [
      ["general.architecture", s("llama")],
      ["tokenizer.ggml.scores", f32Arr(8_000_000)], // 32 MB of floats
      ["tokenizer.chat_template", s(BENIGN_TEMPLATE)],
    ] as Parameters<typeof buildHeader>[0]["kv"];
    const file = buildGGUF({ kv, tensors });
    const srv = await serve({ "/scores.gguf": fromBytes(file) });
    const r = await scanSource(new HttpRangeSource(srv.url("/scores.gguf")));
    expect(r.templates[0].text).toBe(BENIGN_TEMPLATE);
    expect(r.bytesRead).toBeLessThan(2 * 1024 * 1024);
  });

  it("reports every chat template key, including named ones", async () => {
    const kv = [...basicKv(), ["tokenizer.chat_template.tool_use", s(SLEEPER_TEMPLATE)]] as ReturnType<typeof basicKv>;
    const r = await scanSource(new BufferSource(buildGGUF({ kv, tensors })));
    expect(r.templates.map((t) => t.key)).toEqual(["tokenizer.chat_template", "tokenizer.chat_template.tool_use"]);
  });
});

describe("structure checks", () => {
  it("passes a clean file", async () => {
    const r = await scanSource(new BufferSource(buildGGUF({ kv: basicKv(), tensors })));
    expect(r.verdict).toBe("PASS");
    expect(r.trailingBytes).toBe(0);
  });

  it("quarantines bytes hidden after the last tensor", async () => {
    const tail = new Uint8Array(4096);
    tail.set(new TextEncoder().encode("QRTESTTAIL"), 0);
    const r = await scanSource(new BufferSource(buildGGUF({ kv: basicKv(), tensors, trailing: tail })));
    expect(r.verdict).toBe("QUARANTINE");
    expect(r.trailingBytes).toBe(4096);
    expect(r.findings.map((f) => f.id)).toContain("trailing-bytes");
  });

  it("detects trailing bytes on a remote file from the header alone", async () => {
    const big = [{ name: "w", dims: [32, 1_000_000], type: 0, dataSize: 32 * 1_000_000 * 4 }];
    const { header, dataOffset } = buildHeader({ kv: basicKv(), tensors: big });
    const size = dataOffset + 32 * 1_000_000 * 4 + 1_000_000; // 1 MB hidden at the end
    const srv = await serve({ "/tail.gguf": virtualFile(header, size) });
    const r = await scanSource(new HttpRangeSource(srv.url("/tail.gguf")));
    expect(r.verdict).toBe("QUARANTINE");
    expect(r.trailingBytes).toBe(1_000_000);
    expect(r.bytesRead).toBeLessThan(size / 10);
  });

  it("quarantines bytes hidden between tensors", async () => {
    const r = await scanSource(new BufferSource(buildGGUF({ kv: basicKv(), tensors, gapAfterFirst: 1024 })));
    expect(r.findings.map((f) => f.id)).toContain("gap-bytes");
    expect(r.verdict).toBe("QUARANTINE");
  });

  it("quarantines a duplicated chat template key", async () => {
    const kv = [...basicKv(), ["tokenizer.chat_template", s(SLEEPER_TEMPLATE)]] as ReturnType<typeof basicKv>;
    const r = await scanSource(new BufferSource(buildGGUF({ kv, tensors })));
    expect(r.verdict).toBe("QUARANTINE");
    expect(r.findings.map((f) => f.id)).toContain("duplicate-key");
  });

  it("quarantines a key with a NUL byte in it", async () => {
    const bad = new Uint8Array([...new TextEncoder().encode("tokenizer.chat_template"), 0, 0x78]);
    const kv = [...basicKv(), [bad, s(SLEEPER_TEMPLATE)]] as unknown as ReturnType<typeof basicKv>;
    const r = await scanSource(new BufferSource(buildGGUF({ kv, tensors })));
    expect(r.verdict).toBe("QUARANTINE");
    expect(r.findings.map((f) => f.id)).toContain("bad-key");
  });

  it("reads split metadata", async () => {
    const kv = [...basicKv(), ["split.no", u16(0)], ["split.count", u16(3)]] as ReturnType<typeof basicKv>;
    const r = await scanSource(new BufferSource(buildGGUF({ kv, tensors })));
    expect(r.split).toEqual({ no: 0, count: 3 });
  });
});

describe("hostile files fail safely", () => {
  const cases: Array<[string, () => Uint8Array, RegExp]> = [
    ["bad magic", () => new TextEncoder().encode("NOPE0000000000000000000000"), /Not a GGUF file/],
    ["version 1", () => buildGGUF({ version: 1, kv: [] }), /Unsupported GGUF version 1/],
    ["big-endian", () => buildGGUF({ version: 0x03000000, kv: [] }), /Big-endian/],
    ["huge metadata count", () => buildGGUF({ kv: [], kvCountOverride: 1n << 40n }), /metadata key count/],
    ["huge tensor count", () => buildGGUF({ kv: [], tensorCountOverride: 1n << 40n }), /tensor count/],
    ["huge string length", () => {
      const b = buildGGUF({ kv: [["general.name", s("x")]] });
      new DataView(b.buffer).setBigUint64(24 + 8 + "general.name".length + 4, 1n << 40n, true);
      return b;
    }, /string length/],
    ["huge array length", () => buildGGUF({ kv: [["x", { t: "rawArr", item: 8, count: 1n << 40n, body: new Uint8Array(0) }]] }), /array length/],
    ["array pointing past the end", () => buildGGUF({ kv: [["x", { t: "rawArr", item: 6, count: 10_000_000n, body: new Uint8Array(8) }]] }), /past the end/],
    ["deeply nested arrays", () => buildGGUF({ kv: [["x", { t: "arr", item: 9, items: [{ t: "arr", item: 9, items: [{ t: "arr", item: 0, items: [] }] }] }]] }), /nested too deeply/],
    ["unknown value type", () => buildGGUF({ kv: [["x", { t: "rawArr", item: 99, count: 1n, body: new Uint8Array(0) }]] }), /Unknown array item type/],
    ["truncated", () => buildGGUF({ kv: basicKv(), tensors }).subarray(0, 120), /ended in the middle/],
    ["too many dims", () => buildGGUF({ kv: [], tensors: [{ name: "w", dims: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1], type: 0 }] }), /dimensions/],
    ["silly alignment", () => buildGGUF({ kv: [["general.alignment", u32(3)]] }), /alignment/],
  ];
  for (const [name, make, re] of cases) {
    it(name, async () => {
      const r = await scanSource(new BufferSource(make()));
      expect(r.verdict).toBe("ERROR");
      expect(r.error).toMatch(re);
    });
  }
});

describe("HTTP behaviour", () => {
  it("calls fetch as a plain function, as browsers require", async () => {
    const file = buildGGUF({ kv: basicKv(), tensors });
    const srv = await serve({ "/plain.gguf": fromBytes(file) });
    const strictFetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return fetch(input, init);
    } as typeof fetch;
    const r = await scanSource(new HttpRangeSource(srv.url("/plain.gguf"), { fetchImpl: strictFetch }));
    expect(r.error).toBeUndefined();
  });

  it("stops instead of downloading when the server ignores Range", async () => {
    const { header, dataOffset } = buildHeader({ kv: basicKv(), tensors: [{ name: "w", dims: [32, 10_000_000], type: 0, dataSize: 32 * 10_000_000 * 4 }] });
    const srv = await serve({ "/norange.gguf": virtualFile(header, dataOffset + 32 * 10_000_000 * 4) }, { ignoreRange: true });
    const src = new HttpRangeSource(srv.url("/norange.gguf"));
    await expect(readGGUFHeader(src)).rejects.toBeInstanceOf(RangeNotSupportedError);
    await new Promise((r) => setTimeout(r, 200));
    expect(srv.bytesServed).toBeLessThan(50 * 1024 * 1024);
  });

  it("stops at the read budget", async () => {
    const kv = [["tokenizer.ggml.tokens", bigStrArr(400_000, 20)], ["tokenizer.chat_template", s(BENIGN_TEMPLATE)]] as Parameters<typeof buildHeader>[0]["kv"];
    const srv = await serve({ "/budget.gguf": fromBytes(buildGGUF({ kv, tensors })) });
    const r = await scanSource(new HttpRangeSource(srv.url("/budget.gguf"), { budget: 1024 * 1024 }));
    expect(r.verdict).toBe("ERROR");
    expect(r.error).toMatch(/budget/);
    expect(r.bytesRead).toBeLessThanOrEqual(1024 * 1024);
  });
});
