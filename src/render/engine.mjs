// Renders one chat template with @huggingface/jinja, the same interpreter Hugging Face uses in the
// browser. It never calls eval and keeps template values in Maps, so a template can't reach
// JavaScript objects (QuantRay's tests probe this). It has no time or memory limit, so this file
// only ever runs inside a worker that the caller can kill.
import { Template, Environment } from "@huggingface/jinja";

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

// The engine's own strftime_now knows only %Y %m %d %b %B %H %M and leaves the rest as text, while
// Python's Jinja (and llama.cpp) know them all. A template could hide a time bomb behind %a or %w,
// so swap in a full strftime, in UTC.
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const p2 = (n) => String(n).padStart(2, "0");
export function strftime(d, fmt) {
  const yday = Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / 864e5) + 1;
  const h12 = d.getUTCHours() % 12 || 12;
  const week = (start) => Math.floor((yday - 1 + 7 - ((d.getUTCDay() - start + 7) % 7)) / 7);
  const map = {
    a: DAYS[d.getUTCDay()].slice(0, 3), A: DAYS[d.getUTCDay()], w: String(d.getUTCDay()), d: p2(d.getUTCDate()), e: String(d.getUTCDate()).padStart(2, " "),
    b: MONTHS[d.getUTCMonth()].slice(0, 3), h: MONTHS[d.getUTCMonth()].slice(0, 3), B: MONTHS[d.getUTCMonth()], m: p2(d.getUTCMonth() + 1),
    y: p2(d.getUTCFullYear() % 100), Y: String(d.getUTCFullYear()), H: p2(d.getUTCHours()), I: p2(h12), p: d.getUTCHours() < 12 ? "AM" : "PM",
    M: p2(d.getUTCMinutes()), S: p2(d.getUTCSeconds()), f: "000000", z: "+0000", Z: "UTC", j: String(yday).padStart(3, "0"),
    U: p2(week(0)), W: p2(week(1)), u: String(d.getUTCDay() || 7), "%": "%",
  };
  map.c = `${map.a} ${map.b} ${map.e} ${map.H}:${map.M}:${map.S} ${map.Y}`;
  map.x = `${map.m}/${map.d}/${map.y}`;
  map.X = `${map.H}:${map.M}:${map.S}`;
  map.D = map.x;
  map.F = `${map.Y}-${map.m}-${map.d}`;
  map.T = map.X;
  return String(fmt).replace(/%-?([a-zA-Z%])/g, (all, k) => (k in map ? (all[1] === "-" ? map[k].replace(/^[0 ]+(?=.)/, "") : map[k]) : all));
}
const originalSet = Environment.prototype.set;
Environment.prototype.set = function (name, value) {
  if (name === "strftime_now") value = (fmt) => strftime(new Date(), fmt);
  return originalSet.call(this, name, value);
};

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
