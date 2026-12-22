// tsc doesn't copy plain .mjs files; the render worker is one.
import { copyFileSync, mkdirSync, readdirSync, chmodSync } from "node:fs";
const root = new URL("..", import.meta.url).pathname;
mkdirSync(`${root}dist/render`, { recursive: true });
for (const f of readdirSync(`${root}src/render`)) if (f.endsWith(".mjs")) copyFileSync(`${root}src/render/${f}`, `${root}dist/render/${f}`);
for (const f of ["dist/cli/index.js", "dist/cli/ollama-safe-bin.js"]) chmodSync(`${root}${f}`, 0o755);
