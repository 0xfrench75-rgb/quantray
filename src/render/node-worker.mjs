import { parentPort } from "node:worker_threads";
import { renderOne } from "./engine.mjs";

parentPort.on("message", (msg) => {
  parentPort.postMessage({ id: msg.id, result: renderOne(msg.req) });
});
