/**
 * Streaming GGUF header reader (versions 2 and 3, little-endian).
 *
 * It walks the metadata table without loading arrays: number arrays are jumped over in one
 * step, string arrays are walked length by length (GGUF stores each string with its own
 * length, so they can't be jumped). Every limit below exists because the file is untrusted.
 */
import type { ByteSource } from "./source.js";
import { GGML_TYPES } from "./ggml-types.js";

export const LIMITS = {
  maxKvCount: 100_000,
  maxTensorCount: 10_000_000,
  maxKeyLength: 65_536,
  maxStringLength: 16 * 1024 * 1024,
  maxArrayLength: 50_000_000,
  maxArrayDepth: 2,
  maxDims: 8,
  keepArrayItems: 64,
};

export class GGUFFormatError extends Error {
  constructor(message: string, public offset?: number) {
    super(offset === undefined ? message : `${message} (at byte ${offset})`);
    this.name = "GGUFFormatError";
  }
}

export enum ValueType {
  UINT8 = 0, INT8 = 1, UINT16 = 2, INT16 = 3, UINT32 = 4, INT32 = 5, FLOAT32 = 6,
  BOOL = 7, STRING = 8, ARRAY = 9, UINT64 = 10, INT64 = 11, FLOAT64 = 12,
}
const SCALAR_SIZE: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
export const VALUE_TYPE_NAMES = ["uint8", "int8", "uint16", "int16", "uint32", "int32", "float32", "bool", "string", "array", "uint64", "int64", "float64"];

export interface ArraySummary {
  itemType: number;
  length: number;
  /** First items, only for small arrays of scalars or strings. */
  items?: Array<number | bigint | boolean | string>;
  /** For string arrays: total bytes of string content. */
  stringBytes?: number;
}

export type KVValue = number | bigint | boolean | string | ArraySummary;

export interface KVEntry {
  key: string;
  /** Raw key bytes were not clean text (NUL, control or invalid UTF-8). */
  keyIssue?: string;
  type: number;
  value: KVValue;
  /** Byte offset where the entry starts. */
  offset: number;
}

export interface TensorInfo {
  name: string;
  dims: number[];
  type: number;
  typeName: string;
  /** Offset relative to the start of the tensor data section. */
  offset: number;
  /** Size in bytes, or undefined for an unknown tensor type. */
  size: number | undefined;
}

export interface GGUFHeader {
  version: number;
  tensorCount: number;
  kvCount: number;
  kv: KVEntry[];
  tensors: TensorInfo[];
  alignment: number;
  /** Where tensor data starts (after the header, padded to alignment). */
  dataOffset: number;
  /** Byte offset right after the last tensor ends, or undefined if a tensor type is unknown. */
  tensorsEnd: number | undefined;
  /** Bytes of tensor data the tensor table accounts for. */
  tensorBytes: number | undefined;
  /** Byte where the metadata table ended. */
  metadataEnd: number;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
const utf8Loose = new TextDecoder("utf-8");

class Cursor {
  pos = 0;
  constructor(private src: ByteSource) {}

  private async bytes(n: number): Promise<Uint8Array> {
    if (n === 0) return new Uint8Array(0);
    const fast = this.src.peek(this.pos, n);
    const b = fast ?? (await this.src.read(this.pos, n));
    if (b.length < n) throw new GGUFFormatError("File ended in the middle of the header", this.pos);
    this.pos += n;
    return b;
  }

  private view(b: Uint8Array) {
    return new DataView(b.buffer, b.byteOffset, b.byteLength);
  }

  async u32(): Promise<number> {
    return this.view(await this.bytes(4)).getUint32(0, true);
  }
  async u64(): Promise<bigint> {
    return this.view(await this.bytes(8)).getBigUint64(0, true);
  }
  /** u64 that must fit in a JS number and stay under `max`. */
  async count(what: string, max: number): Promise<number> {
    const at = this.pos;
    const v = await this.u64();
    if (v > BigInt(max)) throw new GGUFFormatError(`${what} is ${v}, above the limit of ${max}`, at);
    return Number(v);
  }
  async raw(n: number): Promise<Uint8Array> {
    return this.bytes(n);
  }
  skip(n: number) {
    this.pos += n;
    const size = this.src.size;
    if (size !== undefined && this.pos > size) throw new GGUFFormatError("A length points past the end of the file", this.pos);
  }
  async scalar(type: number): Promise<number | bigint | boolean> {
    const b = await this.bytes(SCALAR_SIZE[type]);
    const v = this.view(b);
    switch (type) {
      case 0: return v.getUint8(0);
      case 1: return v.getInt8(0);
      case 2: return v.getUint16(0, true);
      case 3: return v.getInt16(0, true);
      case 4: return v.getUint32(0, true);
      case 5: return v.getInt32(0, true);
      case 6: return v.getFloat32(0, true);
      case 7: {
        const x = v.getUint8(0);
        if (x > 1) throw new GGUFFormatError(`Bool value ${x} is not 0 or 1`, this.pos - 1);
        return x === 1;
      }
      case 10: return v.getBigUint64(0, true);
      case 11: return v.getBigInt64(0, true);
      case 12: return v.getFloat64(0, true);
    }
    throw new GGUFFormatError(`Unknown value type ${type}`, this.pos);
  }
}

function describeKeyIssue(raw: Uint8Array): string | undefined {
  try {
    const s = utf8.decode(raw);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(s)) return "key contains NUL or control characters";
    return undefined;
  } catch {
    return "key is not valid UTF-8";
  }
}

async function readString(c: Cursor, what: string): Promise<{ text: string; raw: Uint8Array; strict: boolean }> {
  const len = await c.count(`${what} length`, LIMITS.maxStringLength);
  const raw = await c.raw(len);
  try {
    return { text: utf8.decode(raw), raw, strict: true };
  } catch {
    return { text: utf8Loose.decode(raw), raw, strict: false };
  }
}

async function readValue(c: Cursor, type: number, depth: number): Promise<KVValue> {
  if (type === ValueType.STRING) return (await readString(c, "string")).text;
  if (type === ValueType.ARRAY) {
    if (depth >= LIMITS.maxArrayDepth) throw new GGUFFormatError("Arrays are nested too deeply", c.pos);
    const itemType = await c.u32();
    if (itemType > 12) throw new GGUFFormatError(`Unknown array item type ${itemType}`, c.pos - 4);
    const length = await c.count("array length", LIMITS.maxArrayLength);
    const summary: ArraySummary = { itemType, length };
    if (itemType in SCALAR_SIZE) {
      if (length <= LIMITS.keepArrayItems) {
        summary.items = [];
        for (let i = 0; i < length; i++) summary.items.push(await c.scalar(itemType));
      } else {
        c.skip(length * SCALAR_SIZE[itemType]); // jump: no bytes fetched
      }
    } else if (itemType === ValueType.STRING) {
      let total = 0;
      const keep = length <= LIMITS.keepArrayItems;
      if (keep) summary.items = [];
      for (let i = 0; i < length; i++) {
        const n = await c.count("string length", LIMITS.maxStringLength);
        total += n;
        if (keep) summary.items!.push(utf8Loose.decode(await c.raw(n)));
        else c.skip(n);
      }
      summary.stringBytes = total;
    } else {
      for (let i = 0; i < length; i++) await readValue(c, itemType, depth + 1);
    }
    return summary;
  }
  if (!(type in SCALAR_SIZE)) throw new GGUFFormatError(`Unknown value type ${type}`, c.pos - 4);
  return c.scalar(type);
}

function tensorSize(dims: number[], type: number): number | undefined {
  const t = GGML_TYPES[type];
  if (!t) return undefined;
  const [, block, bytes] = t;
  let n = 1n;
  for (const d of dims) n *= BigInt(d);
  if (dims.length > 0 && BigInt(dims[0]) % BigInt(block) !== 0n) return undefined;
  const size = (n / BigInt(block)) * BigInt(bytes);
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(size);
}

const align = (x: number, a: number) => Math.ceil(x / a) * a;

export async function readGGUFHeader(src: ByteSource): Promise<GGUFHeader> {
  await src.init();
  const c = new Cursor(src);
  const magic = await c.raw(4);
  if (utf8Loose.decode(magic) !== "GGUF") throw new GGUFFormatError("Not a GGUF file: the first 4 bytes are not 'GGUF'", 0);
  const version = await c.u32();
  if (version === 0x03000000 || version === 0x02000000) throw new GGUFFormatError("Big-endian GGUF files are not supported yet", 4);
  if (version !== 2 && version !== 3) throw new GGUFFormatError(`Unsupported GGUF version ${version} (QuantRay reads versions 2 and 3)`, 4);
  const tensorCount = await c.count("tensor count", LIMITS.maxTensorCount);
  const kvCount = await c.count("metadata key count", LIMITS.maxKvCount);

  const kv: KVEntry[] = [];
  for (let i = 0; i < kvCount; i++) {
    const offset = c.pos;
    const keyLen = await c.count("key length", LIMITS.maxKeyLength);
    const rawKey = await c.raw(keyLen);
    const keyIssue = describeKeyIssue(rawKey);
    const key = utf8Loose.decode(rawKey);
    const type = await c.u32();
    const value = await readValue(c, type, 0);
    kv.push({ key, keyIssue, type, value, offset });
  }
  const metadataEnd = c.pos;

  const alignEntry = kv.find((e) => e.key === "general.alignment");
  let alignment = 32;
  if (alignEntry) {
    if (typeof alignEntry.value !== "number" || alignEntry.value <= 0 || alignEntry.value % 8 !== 0 || alignEntry.value > 1 << 20)
      throw new GGUFFormatError(`general.alignment is ${String(alignEntry.value)}, which is not a sensible alignment`);
    alignment = alignEntry.value;
  }

  const tensors: TensorInfo[] = [];
  for (let i = 0; i < tensorCount; i++) {
    const name = (await readString(c, "tensor name")).text;
    const nd = await c.u32();
    if (nd > LIMITS.maxDims) throw new GGUFFormatError(`Tensor ${name} has ${nd} dimensions`, c.pos - 4);
    const dims: number[] = [];
    for (let d = 0; d < nd; d++) dims.push(await c.count("tensor dimension", 2 ** 40));
    const type = await c.u32();
    const offset = await c.count("tensor offset", Number.MAX_SAFE_INTEGER);
    tensors.push({ name, dims, type, typeName: GGML_TYPES[type]?.[0] ?? `type ${type}`, offset, size: tensorSize(dims, type) });
  }
  const dataOffset = align(c.pos, alignment);

  let tensorsEnd: number | undefined = tensorCount === 0 ? dataOffset : 0;
  let tensorBytes: number | undefined = 0;
  for (const t of tensors) {
    if (t.size === undefined || tensorsEnd === undefined || tensorBytes === undefined) {
      tensorsEnd = undefined;
      tensorBytes = undefined;
      continue;
    }
    tensorsEnd = Math.max(tensorsEnd, dataOffset + t.offset + t.size);
    tensorBytes += t.size;
  }

  return { version, tensorCount, kvCount, kv, tensors, alignment, dataOffset, tensorsEnd, tensorBytes, metadataEnd };
}
