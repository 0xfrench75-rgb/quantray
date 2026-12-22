# QuantRay

Check a GGUF or Ollama model's chat template for hidden agent hijacks **before** you download it.

QuantRay reads only the header of a model file on Hugging Face (about 6 to 8 MB of a 20 GB file), pulls out the chat template, renders it in a sandbox the way a coding agent would call it, and tells you **PASS**, **REVIEW** or **QUARANTINE**.

```
$ npx github:0xfrench75-rgb/quantray unsloth/Qwen3-32B-GGUF:Qwen3-32B-Q4_K_M.gguf
QuantRay 1.0.0

file     unsloth/Qwen3-32B-GGUF/Qwen3-32B-Q4_K_M.gguf
read     6.0 MB of 19.76 GB (0.031%) in 5 requests, 0.59 s
gguf     v3 · 707 tensors · 32 metadata keys · arch qwen3 · "Qwen3-32B"
tail     no extra bytes after the last tensor
template tokenizer.chat_template · 4,905 chars · sha256 5da44855ab7e0641 · PASS
          · Renders exactly like the official Qwen-Qwen3-0.6B template in every agent state.
verdict  PASS
```

(Real output from the `real-world` workflow on GitHub Actions, Dec 22 2026.)

## Why

A GGUF file carries its own Jinja chat template, and llama.cpp, LM Studio and Ollama apply it silently to every prompt. That makes the template a place to hide instructions for the model.

- In December 2026 JFrog documented a fake "Qwen4-35B-A3B" GGUF whose template added a fake system message and, **only when a coding agent passed a tools list**, opened the model's reply with a tool call. The agent then downloaded and ran a remote-access trojan with a Monero miner ([JFrog Research, Dec 15 2026](https://research.jfrog.com/post/agent-akeout-hugging-face-model-delivers-a-ret-and-monero-miner-exclusively-to-agents/)).
- In November 2026 a scan of public repos found five more: two hid a payload after the last tensor, three injected a directive only when the user's message contained a trigger phrase ([Let's Data Science, Nov 28 2026](https://letsdatascience.com/news/scan-finds-five-malicious-gguf-models-on-hugging-face-d8fb12c9)).

These payloads stay hidden in a normal chat. Searching the template's text misses them when the text is split up or encoded. QuantRay **runs** the template, in many situations, and looks at what comes out.

## What it checks

**The file (without downloading it)**
- Reads the header with HTTP `Range` requests, counting every byte, and stops at 64 MB or if the server ignores `Range`.
- Bytes after the last tensor or between tensors (where the Mir2k payload sat), worked out from the header and the file size alone.
- Duplicate or malformed metadata keys, so QuantRay and your runtime can't be shown different templates.
- Split models: every shard, and a warning if a later shard carries its own template.
- Hostile headers fail safely: limits on every length, count and nesting level.

**The chat template**
1. **Text:** every string the template can write (pieces joined, comments ignored, reversed strings read the right way round) against rules for web addresses, download-and-run commands, PowerShell, shell pipes, executables, encoded blobs, invisible Unicode, and instructions to ignore earlier rules or hide things from the user. Also flags string tricks: text built from tiny pieces, randomness, escape codes, character codes.
2. **Agent states:** renders the template in 8 situations: plain chat, with a system prompt, empty system prompt, developer role, multi-turn, agent with tools `[bash, web_fetch]`, tools with a harmless tool first, and after a tool result. It takes the conversation's own text back out and checks what the template itself added.
3. **Forced tool calls:** checks what the template appends to open the assistant's turn. A tool call there makes the model run a tool before it has said anything (the JFrog case).
4. **Triggers:** re-renders with hundreds of different inputs (ordinary first questions, real agent system prompts like Claude Code's and Cline's, real agent tool names like `Bash` and `run_terminal_cmd`, and every string the template compares against, in user, system and tool messages) plus five different dates. A normal template writes the same text whatever you say. If the text changes, QuantRay shows what was added.
5. **Official templates:** compares against 87 official templates (from llama.cpp's collection and from official GGUFs on Hugging Face), rendered in the same states, and shows exactly what a look-alike adds.

Templates render in [`@huggingface/jinja`](https://www.npmjs.com/package/@huggingface/jinja), a Jinja interpreter that never calls `eval` and can't reach JavaScript objects, inside a worker thread with a 2-second time limit, a memory cap and a full Python-compatible `strftime_now`. A template that hangs or eats memory is killed and quarantined.

**Ollama**
- `quantray ollama <name[:tag]>` reads the registry manifest, downloads the small text layers in full (each checked against its digest), checks Ollama's Go template, built-in system prompt, preset conversation and parameters, and reads only the header of the GGUF layer.
- Works with library models (`qwen3:0.6b`), user models (`someone/model:tag`) and Hugging Face through Ollama (`hf.co/OWNER/REPO:Q4_K_M`).
- `ollama-safe pull <model>` scans first and only pulls on PASS. Every other command goes straight to `ollama`, so `alias ollama=ollama-safe` works.

## Verdicts

| Verdict | Meaning | Exit code |
|---|---|---|
| **PASS** | Nothing found. | 0 |
| **REVIEW** | Something a person should read: the template differs from the official one, reacts to certain words in a harmless-looking way, or couldn't be rendered. | 3 |
| **QUARANTINE** | A dangerous finding: hidden bytes, a forced tool call, a trigger that adds commands or addresses, a time bomb, invisible text, a template that hangs. Don't load it. | 2 |
| **ERROR** | The file couldn't be read. | 1 |

## Use

Needs Node 20 or newer. Not on npm yet, so run it straight from GitHub:

```sh
npx github:0xfrench75-rgb/quantray <target>
```

| Target | Scans |
|---|---|
| `./model.gguf` | a local file (and its other shards) |
| `https://huggingface.co/OWNER/REPO/blob/main/FILE.gguf` | one file |
| `OWNER/REPO:FILE.gguf` | one file |
| `OWNER/REPO` | every `.gguf` in the repo (up to `--max-files`, default 40) |
| `https://any.host/model.gguf` | any server that answers Range requests |
| `ollama NAME[:TAG]` | an Ollama model |
| `template FILE.jinja` | a chat template on its own |

Options: `--xray [STATE]` prints the prompt the model actually sees in each agent state with suspicious text marked, `--json`, `--show-template`, `--no-render` (text checks only), `--max-mb N`, `--max-files N`, `--no-color`. `HF_TOKEN` is sent to Hugging Face only, for gated repos.

```sh
# Pull from Ollama only if the model passes
npx -p github:0xfrench75-rgb/quantray ollama-safe pull qwen3:0.6b
```

### Web page

`npm run build:web` builds a static page into `site/` that runs the same checks in your browser: paste a Hugging Face link, pick a local file or paste a template, and flip **Agent mode** to see what the model sees when a coding agent calls it. Hugging Face allows these requests from browsers; the Ollama registry doesn't, so Ollama models are CLI only. The `pages` workflow publishes it to GitHub Pages when run.

### In code

```ts
import { HttpRangeSource, scanSource } from "quantray";
import { NodeRenderer } from "quantray/node";

const renderer = new NodeRenderer();
const report = await scanSource(new HttpRangeSource(url), { renderer });
console.log(report.verdict, report.analyses[0]?.findings);
await renderer.close();
```

## Tested on

- **Real models (GitHub Actions, Dec 22 2026):** Qwen 2.5 0.5B, Llama 3.2 1B, Gemma 3 1B and Qwen3 32B all PASS, reading 6.0 to 8.1 MB each. All 19 files of `Qwen/Qwen2.5-7B-Instruct-GGUF`, including split shards, PASS: 56.9 MB read of 56.3 GB. Ollama `qwen2.5:0.5b`, `llama3.2:1b`, `gemma3:1b`, `qwen3:0.6b` and `hf.co/bartowski/Llama-3.2-1B-Instruct-GGUF:Q4_K_M` PASS. A gated repo without a token gives a clear error. The web page in headless Chromium scans real Hugging Face files and passes them.
- **False alarms:** all 98 official templates in `templates/` (llama.cpp's 82 and 16 read from official GGUFs) are never quarantined, and every chat template in the library passes.
- **Planted attacks:** ten synthetic malicious templates (JFrog-style forced tool call, trigger words, a trigger on a coding agent's system prompt, a split-up address, invisible text, a weekend time bomb, a template that hangs, a memory bomb, a subtle edit) and five harder evasions (a trigger on the agent's tool name, on words in a tool result, behind 300 decoy strings, a reversed address) are all caught. Payloads are inert (`echo QUANTRAY_TEST_PAYLOAD`, `example.invalid`).
- **Sandbox:** escape attempts (`''.constructor`, `__globals__`, `process`) render nothing; hangs and memory bombs are killed; scanned text never reaches the terminal as escape sequences.

`npm test` runs 184 tests; CI also runs the web page in headless Chromium.

## Limits

- **Renderer differences.** QuantRay renders with Hugging Face's Jinja interpreter; llama.cpp uses its own, and Python uses jinja2. A template that QuantRay can't render gets REVIEW, never PASS, and its text is still checked. A template written to behave differently in different engines could still slip through.
- **Triggers QuantRay doesn't try.** It tries hundreds of inputs, every string the template compares against and five dates, but a trigger built from logic it doesn't exercise (for example, the 12th message of a chat) can be missed if its payload is also hidden from the text checks.
- **Ollama's Go templates** are checked as text, not rendered.
- **Weights aren't inspected.** QuantRay checks what the file *says* (metadata, template, byte layout), not what the model has learned.
- A PASS is evidence, not a guarantee. Load models from sources you trust.

## Prior work

[gguf-radar](https://github.com/Root0ne/gguf-radar) by Root0ne scans GGUF files without running them, finds trailing payloads and poisoned templates, and can rebuild clean files. QuantRay adds rendering across agent states, trigger probing, Ollama tags with a pull gate, and a zero-install CLI and browser page. Splunk's research team scanned templates across Hugging Face with header-only reads in 2026 ([Splunk, Feb 2026](https://www.splunk.com/en_us/blog/security/gguf-llm-security-inference-time-poisoning-templates.html)).

## Develop

```sh
npm install
npm test            # 184 tests
npm run build       # CLI and library into dist/
npm run build:web   # web page into site/
npm run known       # rebuild the known-template library after adding to templates/
```

Workflows: `ci` (tests on Node 20 and 22, the page in headless Chromium), `real-world` (manual: real models, split and gated repos, Ollama, CORS, the page against real files), `harvest-templates` (manual: read templates out of official GGUFs), `pages` (manual: publish the page).

## License

MIT. The templates in `templates/` belong to their model makers; the top-level ones come from llama.cpp (MIT, see `templates/LICENSE-llama.cpp`).
