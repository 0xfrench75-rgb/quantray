/**
 * False-alarm test: the 84 chat templates llama.cpp ships, published by the model makers.
 * None may be quarantined. Compared against the library (as users get it), every chat template
 * in the library must pass; the speech templates outside it may at most ask for review.
 */
import { describe, expect, it, afterAll } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { analyzeTemplate } from "../src/core/index.js";
import { NodeRenderer } from "../src/render/node.js";

const renderer = new NodeRenderer();
afterAll(() => renderer.close());
const root = new URL("../templates/", import.meta.url).pathname;
const files = [
  ...readdirSync(root).filter((f) => f.endsWith(".jinja")).map((f) => root + f),
  ...(existsSync(root + "gguf") ? readdirSync(root + "gguf").filter((f) => f.endsWith(".jinja")).map((f) => root + "gguf/" + f) : []),
];

describe("official templates are not flagged", () => {
  it("has the corpus", () => expect(files.length).toBeGreaterThanOrEqual(82));
  for (const f of files) {
    const name = f.slice(root.length);
    it(name, async () => {
      const text = readFileSync(f, "utf8");
      const bare = await analyzeTemplate(name, text, { renderer, library: [] });
      expect(bare.findings.filter((x) => x.severity === "quarantine").map((x) => `${x.id}: ${x.message} ${x.excerpt ?? ""}`)).toEqual([]);
      const withLibrary = await analyzeTemplate(name, text, { renderer });
      if (/tts|ASR|Music|ZONOS/i.test(name)) expect(withLibrary.verdict).not.toBe("QUARANTINE");
      else expect(withLibrary.verdict).toBe("PASS");
    }, 30_000);
  }
});
