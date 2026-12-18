/**
 * Byte sources. A source hands out byte ranges and counts every byte it had to fetch,
 * so QuantRay can report exactly how much of a remote file it read.
 */

export class BudgetError extends Error {
  constructor(public budget: number) {
    super(`Read budget of ${budget} bytes exceeded before the metadata ended. The header is unusually large; raise --max-mb to read further.`);
    this.name = "BudgetError";
  }
}

export class RangeNotSupportedError extends Error {
  constructor(url: string, status: number) {
    super(`The server answered ${status} instead of 206 Partial Content for ${url}. It ignored the Range request, so QuantRay stopped instead of downloading the whole file.`);
    this.name = "RangeNotSupportedError";
  }
}

export interface ByteSource {
  /** Human-readable name of the source. */
  readonly label: string;
  /** Total size in bytes, once known. */
  size: number | undefined;
  /** Bytes actually fetched from the network or disk so far. */
  bytesFetched: number;
  /** Number of fetches made so far. */
  requests: number;
  /** Make sure the size is known (fetches the first chunk for HTTP sources). */
  init(): Promise<void>;
  /** Return `length` bytes at `offset`. Fewer bytes are returned only at end of file. */
  read(offset: number, length: number): Promise<Uint8Array>;
  /** Fast path: return the bytes if they are already in memory. */
  peek(offset: number, length: number): Uint8Array | undefined;
}

interface Segment {
  start: number;
  data: Uint8Array;
}

/** Shared cache logic: remembers every fetched segment. */
abstract class CachedSource implements ByteSource {
  abstract readonly label: string;
  size: number | undefined;
  bytesFetched = 0;
  requests = 0;
  protected segments: Segment[] = [];
  protected last: Segment | undefined;

  constructor(protected budget: number) {}

  abstract init(): Promise<void>;
  protected abstract fetchRange(start: number, length: number): Promise<Uint8Array>;
  protected abstract nextChunkSize(): number;

  peek(offset: number, length: number): Uint8Array | undefined {
    const hit = (s: Segment | undefined) =>
      s && offset >= s.start && offset + length <= s.start + s.data.length
        ? s.data.subarray(offset - s.start, offset - s.start + length)
        : undefined;
    const fast = hit(this.last);
    if (fast) return fast;
    for (const s of this.segments) {
      const r = hit(s);
      if (r) {
        this.last = s;
        return r;
      }
    }
    return undefined;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    const cached = this.peek(offset, length);
    if (cached) return cached;
    if (this.size !== undefined && offset >= this.size) return new Uint8Array(0);
    let want = Math.max(length, this.nextChunkSize());
    if (this.size !== undefined) want = Math.min(want, this.size - offset);
    if (this.bytesFetched + want > this.budget) {
      // Fetch only what is strictly needed if that still fits.
      if (this.bytesFetched + length > this.budget) throw new BudgetError(this.budget);
      want = Math.min(want, this.budget - this.bytesFetched);
    }
    const data = await this.fetchRange(offset, want);
    this.requests += 1;
    this.bytesFetched += data.length;
    const seg = { start: offset, data };
    this.segments.push(seg);
    this.last = seg;
    return data.subarray(0, Math.min(length, data.length));
  }
}

const MIN_CHUNK = 256 * 1024;
const MAX_CHUNK = 2 * 1024 * 1024;

export interface HttpSourceOptions {
  /** Maximum bytes to fetch in total. */
  budget?: number;
  /** Extra headers, such as Authorization for gated Hugging Face repos. */
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

/** Reads a remote file with HTTP Range requests. Chunks start at 256 KB and double up to 2 MB. */
export class HttpRangeSource extends CachedSource {
  readonly label: string;
  private fetchImpl: typeof fetch;
  private headers: Record<string, string>;

  constructor(public readonly url: string, opts: HttpSourceOptions = {}) {
    super(opts.budget ?? 64 * 1024 * 1024);
    this.label = url;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.headers = opts.headers ?? {};
  }

  protected nextChunkSize(): number {
    return Math.min(MAX_CHUNK, MIN_CHUNK * 2 ** this.requests);
  }

  async init(): Promise<void> {
    if (this.requests === 0) await this.read(0, 1);
  }

  protected async fetchRange(start: number, length: number): Promise<Uint8Array> {
    const end = start + length - 1;
    const res = await this.fetchImpl(this.url, {
      headers: { ...this.headers, Range: `bytes=${start}-${end}`, "Accept-Encoding": "identity" },
      redirect: "follow",
    });
    if (res.status === 416) return new Uint8Array(0);
    if (res.status !== 206) {
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 200) throw new RangeNotSupportedError(this.url, res.status);
      throw new Error(`HTTP ${res.status} ${res.statusText} for ${this.url}`);
    }
    const cr = res.headers.get("content-range");
    const m = cr?.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
    if (m) {
      if (Number(m[1]) !== start) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`Server returned bytes from ${m[1]} instead of ${start} for ${this.url}`);
      }
      if (m[3] !== "*") this.size = Number(m[3]);
    }
    // Read the body ourselves so a server that sends more than asked can't blow the budget.
    const reader = res.body?.getReader();
    if (!reader) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      if (got > length) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    const out = new Uint8Array(Math.min(got, length));
    let pos = 0;
    for (const c of chunks) {
      const take = Math.min(c.length, out.length - pos);
      out.set(c.subarray(0, take), pos);
      pos += take;
      if (pos >= out.length) break;
    }
    return out;
  }
}

/** Reads a local file in the same way, so local and remote scans report the same numbers. */
export class FileSource extends CachedSource {
  readonly label: string;
  private handle: import("node:fs/promises").FileHandle | undefined;

  constructor(public readonly path: string, budget = 64 * 1024 * 1024) {
    super(budget);
    this.label = path;
  }

  protected nextChunkSize(): number {
    return Math.min(MAX_CHUNK, MIN_CHUNK * 2 ** this.requests);
  }

  async init(): Promise<void> {
    if (!this.handle) {
      const fs = await import("node:fs/promises");
      this.handle = await fs.open(this.path, "r");
      this.size = (await this.handle.stat()).size;
    }
  }

  protected async fetchRange(start: number, length: number): Promise<Uint8Array> {
    await this.init();
    const buf = new Uint8Array(length);
    const { bytesRead } = await this.handle!.read(buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  }

  async close(): Promise<void> {
    await this.handle?.close();
    this.handle = undefined;
  }
}

/** In-memory source, used by tests and the web page. */
export class BufferSource extends CachedSource {
  readonly label: string;
  constructor(private bytes: Uint8Array, label = "buffer", budget = 64 * 1024 * 1024) {
    super(budget);
    this.label = label;
    this.size = bytes.length;
  }
  protected nextChunkSize(): number {
    return Math.min(MAX_CHUNK, MIN_CHUNK * 2 ** this.requests);
  }
  async init(): Promise<void> {}
  protected async fetchRange(start: number, length: number): Promise<Uint8Array> {
    return this.bytes.subarray(start, start + length);
  }
}
