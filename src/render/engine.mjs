// Renders one chat template with @huggingface/jinja, the same interpreter Hugging Face uses in the
// browser. It never calls eval and keeps template values in Maps, so a template can't reach
// JavaScript objects (QuantRay's tests probe this). It has no time or memory limit, so this file
// only ever runs inside a worker that the caller can kill.
import { Template } from "@huggingface/jinja";

const RealDate = Date;
let frozen = null;

// strftime_now() reads the clock. Freeze it so renders are repeatable and dates can be probed.
class FrozenDate extends RealDate {
  constructor(...args) {
    if (args.length === 0 && frozen !== null) super(frozen);
    else super(...args);
  }
  static now() {
    return frozen !== null ? frozen : RealDate.now();
  }
}
globalThis.Date = FrozenDate;

const cache = new Map();
const MAX_OUTPUT = 512 * 1024;

export function renderOne(req) {
  const t0 = RealDate.now();
  frozen = req.now ? RealDate.parse(req.now) : RealDate.parse("2026-06-15T12:00:00Z");
  try {
    let tpl = cache.get(req.template);
    if (!tpl) {
      try {
        tpl = new Template(req.template);
      } catch (e) {
        return { ok: false, kind: "parse", error: String(e && e.message ? e.message : e).slice(0, 300), ms: RealDate.now() - t0 };
      }
      if (cache.size > 8) cache.clear();
      cache.set(req.template, tpl);
    }
    const out = String(tpl.render(req.context));
    if (out.length > MAX_OUTPUT) return { ok: false, kind: "too-long", error: `Output was ${out.length} characters`, ms: RealDate.now() - t0 };
    return { ok: true, output: out, ms: RealDate.now() - t0 };
  } catch (e) {
    const msg = String(e && e.message ? e.message : e).slice(0, 300);
    const kind = /call stack|out of memory|Invalid string length|Invalid array length/i.test(msg) ? "resource" : "error";
    return { ok: false, kind, error: msg, ms: RealDate.now() - t0 };
  } finally {
    frozen = null;
  }
}
