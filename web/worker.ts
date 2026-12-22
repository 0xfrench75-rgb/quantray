// @ts-expect-error plain JS module shared with the Node worker
import { renderOne } from "../src/render/engine.mjs";

self.addEventListener("message", (e: MessageEvent) => {
  (self as unknown as Worker).postMessage({ id: e.data.id, result: renderOne(e.data.req) });
});
