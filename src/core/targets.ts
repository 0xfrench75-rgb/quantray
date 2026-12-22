/**
 * Turns what the user typed into files to scan: a local path, a Hugging Face file URL,
 * a Hugging Face repo (every .gguf in it), or any other https URL that answers Range requests.
 */
import { HttpRangeSource, type ByteSource } from "./source.js";

export interface Target {
  /** What to show the user. */
  display: string;
  /** Local path or URL. */
  location: string;
  kind: "file" | "url";
  /** Size from the repo listing, if known. */
  listedSize?: number;
}

export interface TargetOptions {
  hfToken?: string;
  fetchImpl?: typeof fetch;
  hfEndpoint?: string;
}

const SPLIT_RE = /-(\d{5})-of-(\d{5})\.gguf$/i;

export function splitInfo(name: string): { no: number; count: number } | undefined {
  const m = name.match(SPLIT_RE);
  return m ? { no: Number(m[1]), count: Number(m[2]) } : undefined;
}

/** Names of the other shards of a split GGUF, given shard 1's name. */
export function siblingShards(name: string): string[] {
  const s = splitInfo(name);
  if (!s || s.no !== 1) return [];
  const out: string[] = [];
  for (let i = 2; i <= s.count; i++) out.push(name.replace(SPLIT_RE, `-${String(i).padStart(5, "0")}-of-${String(s.count).padStart(5, "0")}.gguf`));
  return out;
}

const HF_HOSTS = new Set(["huggingface.co", "hf.co"]);
const REPO_RE = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;

function hfFileUrl(endpoint: string, repo: string, rev: string, path: string) {
  return `${endpoint}/${repo}/resolve/${encodeURIComponent(rev)}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

async function listRepoGGUF(repo: string, rev: string, opts: TargetOptions): Promise<Array<{ path: string; size?: number }>> {
  const endpoint = opts.hfEndpoint ?? "https://huggingface.co";
  const f = opts.fetchImpl ?? fetch;
  const headers: Record<string, string> = opts.hfToken ? { Authorization: `Bearer ${opts.hfToken}` } : {};
  let url: string | undefined = `${endpoint}/api/models/${repo}/tree/${encodeURIComponent(rev)}?recursive=true`;
  const files: Array<{ path: string; size?: number }> = [];
  for (let page = 0; url && page < 50; page++) {
    const res: Response = await f(url, { headers });
    if (res.status === 401 || res.status === 403)
      throw new Error(`Hugging Face answered HTTP ${res.status} for ${repo}: the repo is gated or private. Accept its terms on huggingface.co, then set HF_TOKEN.`);
    if (res.status === 404) throw new Error(`${repo} was not found on Hugging Face`);
    if (!res.ok) throw new Error(`Hugging Face listing for ${repo} answered HTTP ${res.status}`);
    const items = (await res.json()) as Array<{ type: string; path: string; size?: number; lfs?: { size?: number } }>;
    for (const it of items)
      if (it.type === "file" && it.path.toLowerCase().endsWith(".gguf")) files.push({ path: it.path, size: it.lfs?.size ?? it.size });
    const link = res.headers.get("link");
    const next = link?.match(/<([^>]+)>;\s*rel="next"/);
    url = next ? next[1] : undefined;
  }
  return files;
}

/**
 * Resolve a URL or Hugging Face repo id. Local paths are handled by the CLI (src/node/targets.ts)
 * so this file stays free of Node imports and runs in a browser.
 */
export async function resolveRemoteTargets(input: string, opts: TargetOptions = {}): Promise<Target[]> {
  if (!/^https?:\/\//i.test(input)) {
    // owner/repo or owner/repo:path/to/file.gguf
    const i = input.indexOf(":");
    const repo = i < 0 ? input : input.slice(0, i);
    const file = i < 0 ? undefined : input.slice(i + 1);
    if (!REPO_RE.test(repo)) throw new Error(`"${input}" is not a file, a URL or a Hugging Face repo id`);
    return repoTargets(repo, "main", file || undefined, opts);
  }
  const url = new URL(input);
  if (HF_HOSTS.has(url.hostname)) {
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    // /owner/repo, /owner/repo/tree/rev, /owner/repo/blob/rev/path, /owner/repo/resolve/rev/path
    if (parts.length >= 2 && !["api", "datasets", "spaces"].includes(parts[0])) {
      const repo = `${parts[0]}/${parts[1]}`;
      const mode = parts[2];
      const rev = parts[3] ?? "main";
      if (!mode) return repoTargets(repo, "main", undefined, opts);
      if (mode === "tree") return repoTargets(repo, rev, undefined, opts);
      if ((mode === "blob" || mode === "resolve") && parts.length >= 5) return repoTargets(repo, rev, parts.slice(4).join("/"), opts);
    }
  }
  const out: Target[] = [{ display: input, location: input, kind: "url" }];
  for (const sib of siblingShards(url.pathname)) {
    const u = new URL(input);
    u.pathname = sib;
    out.push({ display: u.toString(), location: u.toString(), kind: "url" });
  }
  return out;
}

async function repoTargets(repo: string, rev: string, file: string | undefined, opts: TargetOptions): Promise<Target[]> {
  const endpoint = opts.hfEndpoint ?? "https://huggingface.co";
  if (file) {
    const names = [file, ...siblingShards(file)];
    return names.map((p) => ({ display: `${repo}/${p}`, location: hfFileUrl(endpoint, repo, rev, p), kind: "url" as const }));
  }
  const files = await listRepoGGUF(repo, rev, opts);
  if (files.length === 0) throw new Error(`No .gguf files found in ${repo}`);
  return files.map((f) => ({ display: `${repo}/${f.path}`, location: hfFileUrl(endpoint, repo, rev, f.path), kind: "url" as const, listedSize: f.size }));
}

export function openRemoteTarget(t: Target, opts: TargetOptions & { budget?: number } = {}): ByteSource {
  const host = new URL(t.location).hostname;
  // Only send a Hugging Face token to Hugging Face itself. fetch drops it on cross-origin redirects.
  const headers = opts.hfToken && (HF_HOSTS.has(host) || host.endsWith(".huggingface.co")) ? { Authorization: `Bearer ${opts.hfToken}` } : undefined;
  return new HttpRangeSource(t.location, { budget: opts.budget, headers, fetchImpl: opts.fetchImpl });
}
