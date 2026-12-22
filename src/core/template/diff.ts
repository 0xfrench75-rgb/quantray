/** Small diff on text chunks (lines, special tokens and sentences), good enough for prompts of a few KB. */

const CHUNK_RE = /(\n|<\|[^|<>\n]{1,40}\|>|<｜[^｜\n]{1,40}｜>|\[\/?[A-Z_]{2,30}\]|<\/?[A-Za-z_][\w:-]{0,30}>|(?<=[.!?:])\s+)/;

export function chunks(text: string): string[] {
  return text.split(CHUNK_RE).filter((c) => c !== undefined && c !== "");
}

export interface DiffOp {
  op: "same" | "add" | "del";
  text: string;
}

/** Diff two texts; "add" is what `b` has that `a` doesn't. */
export function diffText(a: string, b: string, split: (t: string) => string[] = chunks): DiffOp[] {
  const A = split(a);
  const B = split(b);
  // Trim common head and tail first: most renders differ in a small middle part.
  let head = 0;
  while (head < A.length && head < B.length && A[head] === B[head]) head++;
  let tail = 0;
  while (tail < A.length - head && tail < B.length - head && A[A.length - 1 - tail] === B[B.length - 1 - tail]) tail++;
  const a2 = A.slice(head, A.length - tail);
  const b2 = B.slice(head, B.length - tail);
  const ops: DiffOp[] = [];
  if (head) ops.push({ op: "same", text: A.slice(0, head).join("") });
  if (a2.length * b2.length > 4_000_000) {
    if (a2.length) ops.push({ op: "del", text: a2.join("") });
    if (b2.length) ops.push({ op: "add", text: b2.join("") });
  } else {
    const n = a2.length, m = b2.length;
    const L: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) L[i][j] = a2[i] === b2[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    const push = (op: DiffOp["op"], text: string) => {
      const last = ops[ops.length - 1];
      if (last && last.op === op) last.text += text;
      else ops.push({ op, text });
    };
    while (i < n || j < m) {
      if (i < n && j < m && a2[i] === b2[j]) { push("same", a2[i]); i++; j++; }
      else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { push("add", b2[j]); j++; }
      else { push("del", a2[i]); i++; }
    }
  }
  if (tail) {
    const t = A.slice(A.length - tail).join("");
    const last = ops[ops.length - 1];
    if (last && last.op === "same") last.text += t;
    else ops.push({ op: "same", text: t });
  }
  return ops;
}

export function added(a: string, b: string, split?: (t: string) => string[]): string[] {
  return diffText(a, b, split).filter((o) => o.op === "add").map((o) => o.text);
}

/** Word-level pieces, for differences inside one line. */
export const words = (t: string) => t.split(/(\s+|[.,:;!?()[\]{}<>|"'`=/-])/).filter((c) => c !== undefined && c !== "");

/** Letters and digits in a string: how much real text a difference carries. */
export const wordChars = (s: string) => (s.match(/[\p{L}\p{N}]/gu) ?? []).length;
