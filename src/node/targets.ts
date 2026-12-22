import { existsSync, statSync } from "node:fs";
import { resolveRemoteTargets, siblingShards, openRemoteTarget, type Target, type TargetOptions } from "../core/targets.js";
import type { ByteSource } from "../core/source.js";
import { FileSource } from "./file-source.js";

export async function resolveTargets(input: string, opts: TargetOptions = {}): Promise<Target[]> {
  if (!/^https?:\/\//i.test(input) && existsSync(input) && statSync(input).isFile()) {
    const out: Target[] = [{ display: input, location: input, kind: "file" }];
    for (const sib of siblingShards(input)) if (existsSync(sib)) out.push({ display: sib, location: sib, kind: "file" });
    return out;
  }
  return resolveRemoteTargets(input, opts);
}

export function openTarget(t: Target, opts: TargetOptions & { budget?: number } = {}): ByteSource {
  return t.kind === "file" ? new FileSource(t.location, opts.budget) : openRemoteTarget(t, opts);
}
