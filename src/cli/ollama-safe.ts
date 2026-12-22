/**
 * ollama-safe: a drop-in wrapper for the ollama command. `ollama-safe pull <model>` scans the model
 * first and only pulls it when QuantRay passes it. Every other command goes straight to ollama, so
 * `alias ollama=ollama-safe` works.
 */
import { spawn } from "node:child_process";
import { scanOllama, parseOllamaRef } from "../core/ollama.js";
import { NodeRenderer } from "../render/node.js";
import { COLOR, PLAIN, renderOllama } from "./format.js";
import { VERSION } from "./main.js";

const HELP = `ollama-safe ${VERSION}: scan Ollama models with QuantRay before pulling them

Usage
  ollama-safe pull <model[:tag]> [--allow-review] [--force]
  ollama-safe <any other ollama command>     passed to ollama unchanged

  --allow-review   pull models that QuantRay marks REVIEW (default: stop)
  --force          pull even after QUARANTINE or an error

Environment
  OLLAMA_SAFE_OLLAMA   path of the real ollama binary (default: ollama on PATH)`;

export async function run(argv: string[], env = process.env): Promise<number> {
  const bin = env.OLLAMA_SAFE_OLLAMA || "ollama";
  const passthrough = (args: string[]) =>
    new Promise<number>((resolve) => {
      const p = spawn(bin, args, { stdio: "inherit" });
      p.on("error", (e) => {
        console.error(`ollama-safe: couldn't start ${bin}: ${e.message}`);
        resolve(127);
      });
      p.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
  if (argv[0] === "--help" || argv[0] === "-h" || argv.length === 0) return console.log(HELP), 0;
  if (argv[0] !== "pull") return passthrough(argv);

  const allowReview = argv.includes("--allow-review");
  const force = argv.includes("--force");
  const rest = argv.slice(1).filter((a) => a !== "--allow-review" && a !== "--force");
  const model = rest.find((a) => !a.startsWith("-"));
  if (!model) return console.error(HELP), 1;
  const st = process.stdout.isTTY ? COLOR : PLAIN;
  const renderer = new NodeRenderer();
  let ok = false;
  try {
    const r = await scanOllama(parseOllamaRef(model), { renderer, insecure: env.OLLAMA_SAFE_INSECURE_REGISTRY === "1" });
    console.log(renderOllama(r, st));
    ok = r.verdict === "PASS" || (r.verdict === "REVIEW" && allowReview);
    if (!ok && force) {
      console.log(`\nollama-safe: pulling anyway because of --force.`);
      ok = true;
    } else if (!ok) {
      console.error(
        `\nollama-safe: not pulling ${model}.${r.verdict === "REVIEW" ? " Read the warnings above, then run again with --allow-review to pull it." : " Run with --force to pull it anyway."}`,
      );
      return r.verdict === "REVIEW" ? 3 : 2;
    }
  } catch (e) {
    console.error(`ollama-safe: ${(e as Error).message}`);
    if (!force) return 1;
  } finally {
    await renderer.close();
  }
  return passthrough(["pull", ...rest]);
}
