// Bundles the web page into site/. No Node built-ins may reach the browser bundle.
import { build } from "esbuild";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
const root = new URL("..", import.meta.url).pathname;
const out = process.argv[2] ?? `${root}site`;
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const common = { bundle: true, format: "esm", platform: "browser", target: "es2022", minify: true, sourcemap: false, logLevel: "warning" };
await build({ ...common, entryPoints: [`${root}web/app.ts`], outfile: `${out}/app.js` });
await build({ ...common, entryPoints: [`${root}web/worker.ts`], outfile: `${out}/worker.js` });
for (const f of ["index.html", "style.css"]) copyFileSync(`${root}web/${f}`, `${out}/${f}`);
console.log(`site built in ${out}`);
