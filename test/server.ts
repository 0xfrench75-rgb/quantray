import http from "node:http";
import type { AddressInfo } from "node:net";

export interface VirtualFile {
  size: number;
  /** Return bytes [start, end) of the file. */
  read(start: number, end: number): Uint8Array;
}

export function fromBytes(b: Uint8Array): VirtualFile {
  return { size: b.length, read: (s, e) => b.subarray(s, e) };
}

/** A file whose first bytes are `head` and the rest zeros: lets tests serve a "12 GB" model. */
export function virtualFile(head: Uint8Array, size: number): VirtualFile {
  return {
    size,
    read(s, e) {
      const out = new Uint8Array(e - s);
      if (s < head.length) out.set(head.subarray(s, Math.min(e, head.length)), 0);
      return out;
    },
  };
}

export interface TestServer {
  url(path: string): string;
  bytesServed: number;
  close(): Promise<void>;
}

/** Serves files with Range support and counts the bytes it sends. `ignoreRange` paths answer 200. */
export async function startServer(files: Record<string, VirtualFile>, opts: { ignoreRange?: boolean } = {}): Promise<TestServer> {
  const state = { bytesServed: 0 };
  const server = http.createServer((req, res) => {
    const f = files[decodeURIComponent((req.url ?? "").split("?")[0])];
    if (!f) { res.statusCode = 404; res.end(); return; }
    const range = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
    if (!range || opts.ignoreRange) {
      res.writeHead(200, { "Content-Length": f.size });
      // Stream in small pieces so a client can hang up early.
      let pos = 0;
      const pump = () => {
        while (pos < f.size) {
          const end = Math.min(f.size, pos + 65536);
          const chunk = f.read(pos, end);
          state.bytesServed += chunk.length;
          pos = end;
          if (!res.write(chunk)) { res.once("drain", pump); return; }
        }
        res.end();
      };
      res.on("close", () => { pos = f.size; });
      pump();
      return;
    }
    const start = Number(range[1]);
    if (start >= f.size) { res.writeHead(416, { "Content-Range": `bytes */${f.size}` }); res.end(); return; }
    const end = Math.min(f.size - 1, range[2] ? Number(range[2]) : f.size - 1);
    const body = f.read(start, end + 1);
    state.bytesServed += body.length;
    res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${f.size}`, "Content-Length": body.length });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: (p) => `http://127.0.0.1:${port}${p}`,
    get bytesServed() { return state.bytesServed; },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
