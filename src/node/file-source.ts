import { CachedSource, MIN_CHUNK, MAX_CHUNK } from "../core/source.js";
import { open, type FileHandle } from "node:fs/promises";

/** Reads a local file in the same way, so local and remote scans report the same numbers. */
export class FileSource extends CachedSource {
  readonly label: string;
  private handle: FileHandle | undefined;

  constructor(public readonly path: string, budget = 64 * 1024 * 1024) {
    super(budget);
    this.label = path;
  }

  protected nextChunkSize(): number {
    return Math.min(MAX_CHUNK, MIN_CHUNK * 2 ** this.requests);
  }

  async init(): Promise<void> {
    if (!this.handle) {
      this.handle = await open(this.path, "r");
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

