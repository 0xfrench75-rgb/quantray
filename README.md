# QuantRay

X-ray a GGUF model before you download it.

QuantRay reads only the header of a GGUF file on Hugging Face (or any server that answers HTTP `Range` requests), pulls out the chat template and the rest of the metadata, and checks the file's structure for bytes that hide where no runtime looks. A 24 GB model takes a few MB of reading.

```
$ quantray unsloth/Qwen3-32B-GGUF:Qwen3-32B-Q4_K_M.gguf
QuantRay 0.1.0 · header X-ray

file     unsloth/Qwen3-32B-GGUF/Qwen3-32B-Q4_K_M.gguf
read     6.0 MB of 19.76 GB (0.031%) in 5 requests, 1.51 s
gguf     v3 · 707 tensors · 32 metadata keys · arch qwen3 · "Qwen3-32B"
template tokenizer.chat_template · 4,905 chars · sha256 5da44855ab7e0641
tail     no extra bytes after the last tensor
verdict  STRUCTURE OK (template content not checked yet)
```

(Real output from the `real-world` workflow on GitHub Actions, Dec 18 2026.)

> **Status: milestone 1 of 6.** QuantRay checks structure and extracts templates today. It does **not** yet judge what a template says. Don't treat "STRUCTURE OK" as "safe". See the [roadmap](#roadmap).

## Why

Chat templates are code. A GGUF file carries its own Jinja chat template in `tokenizer.chat_template`, and llama.cpp, LM Studio and Ollama apply it silently to every prompt. In December 2026 JFrog documented a fake "Qwen4-35B-A3B" GGUF on Hugging Face whose template inserted a fake system message and, when a coding agent passed a tools list, forced a tool call that downloaded and ran a remote-access trojan with a Monero miner ([JFrog Research, Dec 15 2026](https://research.jfrog.com/post/agent-akeout-hugging-face-model-delivers-a-ret-and-monero-miner-exclusively-to-agents/)). In November, a scan of public repos found five more bad GGUFs, two of them with a payload hidden after the last tensor ([Let's Data Science, Nov 28 2026](https://letsdatascience.com/news/scan-finds-five-malicious-gguf-models-on-hugging-face-d8fb12c9)).

You shouldn't have to download 20 GB to read a 3 KB template.

## What it checks today

- **Chat templates:** every `tokenizer.chat_template*` key, with its length and SHA-256. `--show-template` prints them.
- **Hidden trailing bytes:** compares the file size (from the `Content-Range` header) with where the last tensor ends. Bytes after the weights are never read by a runtime, so they're a hiding place.
- **Hidden gaps** between tensors, and overlapping tensors.
- **Duplicate keys** and **malformed keys** (NUL, control characters, invalid UTF-8). Runtimes can disagree about which duplicate wins, so a scanner and a runtime could see different templates. Both are QUARANTINE.
- **Split models:** given shard 1, it also reads the headers of the other shards.
- **Hostile headers fail safely:** limits on string sizes, array lengths, nesting, tensor counts and total bytes read. A parse failure is reported as an error, never as OK.

## How few bytes it reads

GGUF stores metadata as a table of keys. The chat template is usually written after the vocabulary (`tokenizer.ggml.tokens`) and BPE merges. Arrays of numbers can be jumped over in one step, but GGUF stores each string with its own length, so string arrays have to be walked. Measured on real files: 6.0 MB for Qwen 2.5 and Qwen 3 models, 8.1 MB for Llama 3.2 and Gemma 3. That's 0.03% of a 20 GB model.

QuantRay fetches in chunks that start at 256 KB and grow to 2 MB, counts every byte, and stops at 64 MB (`--max-mb`). If a server ignores `Range` and starts sending the whole file, QuantRay hangs up.

## Use

Not on npm yet. Run it straight from GitHub (needs Node 20+):

```sh
npx github:0xfrench75-rgb/quantray <target>
```

or clone and build:

```sh
git clone https://github.com/0xfrench75-rgb/quantray && cd quantray
npm install && npm run build
node dist/cli/index.js <target>
```

Targets:

| Target | Scans |
|---|---|
| `./model.gguf` | a local file (and its other shards) |
| `https://huggingface.co/OWNER/REPO/blob/main/FILE.gguf` | one file |
| `OWNER/REPO:FILE.gguf` | one file |
| `OWNER/REPO` or `https://huggingface.co/OWNER/REPO` | every `.gguf` in the repo (up to `--max-files`, default 40) |
| `https://any.host/model.gguf` | any server that answers Range requests |

Options: `--json`, `--show-template`, `--max-mb N`, `--max-files N`. `HF_TOKEN` is sent to huggingface.co only, for gated repos.

Exit codes: `0` structure OK, `2` QUARANTINE, `1` error. Each file in a repo can differ, so a repo scan checks every file.

## Roadmap

| Milestone | What | Demo |
|---|---|---|
| **1. Header X-ray** (this) | Range reader, GGUF parser, templates, byte accounting | "6 MB read of 19.8 GB" |
| 2. Static template checks | diff against official templates (Qwen, Llama, Mistral, Gemma, DeepSeek, Phi); flag URLs, shell commands, base64, hidden Unicode, fake system turns, tool-call prefills | injected lines in red |
| 3. Sleeper fuzzing | render each template in a sandboxed Jinja engine across agent states (plain chat, tools on, empty system, developer role, multi-turn, tool results, trigger words) and diff against the official template | flip "Agent mode" and the hidden prompt appears |
| 4. Ollama | scan registry tags (template, system and params layers, plus the GGUF inside); `ollama-safe pull` that only pulls on PASS | a bad tag blocked |
| 5. Web page | the same core in the browser | paste a URL |
| 6. Launch | GitHub Action, npm package | |

## Prior work

[gguf-radar](https://github.com/Root0ne/gguf-radar) by Root0ne scans GGUF files and Hugging Face repos without running them, finds trailing payloads and poisoned templates, and can rebuild clean files. QuantRay differs in rendering templates across agent states (milestone 3), covering Ollama tags (milestone 4), and running with no install in Node or a browser. Splunk's research team scanned templates across Hugging Face with header-only reads in 2026 ([Splunk, Feb 2026](https://www.splunk.com/en_us/blog/security/gguf-llm-security-inference-time-poisoning-templates.html)).

## Develop

```sh
npm install
npm test        # 33 tests: parser, structure checks, hostile headers, HTTP behaviour, CLI
```

Tests build tiny GGUF files in memory and serve them from a local Range server that counts bytes; large "models" are virtual (header plus zeros), so nothing is downloaded. Test payloads are inert strings such as `echo QUANTRAY_TEST_PAYLOAD` and `https://example.invalid/agent.bin`. The parser is cross-checked against [`@huggingface/gguf`](https://www.npmjs.com/package/@huggingface/gguf).

The `real-world` workflow (manual) scans official, known-good public repos to measure real byte counts.

## License

MIT
