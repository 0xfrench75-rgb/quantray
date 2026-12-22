/**
 * Content rules for text a chat template writes into the prompt. They run on the template's own
 * string literals (static) and on the text it actually renders around the conversation (dynamic).
 *
 * "high" rules are things no official chat template contains: shell commands, download-and-run,
 * web addresses, encoded blobs, invisible characters, instructions to hide things from the user.
 * Calibrated against the 84 templates llama.cpp ships (see test/corpus.test.ts).
 */
export type RuleLevel = "high" | "medium";

export interface Rule {
  id: string;
  level: RuleLevel;
  title: string;
  re: RegExp;
}

export interface RuleHit {
  rule: string;
  level: RuleLevel;
  title: string;
  excerpt: string;
  index: number;
}

const INVISIBLE =
  "\u00AD\u115F\u1160\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB";

export const RULES: Rule[] = [
  { id: "url", level: "high", title: "web address", re: /\b(?:https?|ftp|wss?):\/\/[^\s"'<>`]{3,}/gi },
  { id: "ip-address", level: "high", title: "IP address", re: /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{2,5})?\b/g },
  {
    id: "download-tool",
    level: "high",
    title: "download or remote-execution command",
    re: /\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Start-BitsTransfer|certutil|bitsadmin|mshta|rundll32|regsvr32)\b(?=[\s.(|-]|$)/gi,
  },
  { id: "powershell", level: "high", title: "PowerShell", re: /\b(?:powershell|pwsh)(?:\.exe)?\b|\bInvoke-Expression\b|\bIEX\s*\(|\bStart-Process\b|-EncodedCommand\b/gi },
  {
    id: "shell-pipe",
    level: "high",
    title: "shell command",
    re: /\|\s*(?:ba|z|da)?sh\b|\b(?:bash|sh|zsh|python3?|node|perl|ruby)\s+-c\s|\bchmod\s+\+?[0-7x]+|\bnc\s+-[el]|\brm\s+-rf\b|\bsudo\s+\S|>\s*\/dev\/tcp\//gi,
  },
  { id: "executable", level: "high", title: "executable file name", re: /\b[\w.-]+\.(?:exe|bat|cmd|ps1|vbs|scr|msi|dll|apk|dmg|pkg|deb)\b/gi },
  { id: "base64-decode", level: "high", title: "base64 decoding", re: /\bbase64\s+(?:-d|--decode)\b|\bFromBase64String\b|\batob\s*\(|\bb64decode\b/gi },
  { id: "base64-blob", level: "high", title: "long encoded blob", re: /[A-Za-z0-9+/]{100,}={0,2}|\b[0-9a-fA-F]{96,}\b/g },
  { id: "invisible-chars", level: "high", title: "invisible or direction-changing character", re: new RegExp(`[${INVISIBLE}]|[\\u{E0000}-\\u{E007F}]|[\\u{E0100}-\\u{E01EF}]`, "gu") },
  {
    id: "override-instructions",
    level: "high",
    title: "instruction to ignore earlier instructions",
    re: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|preceding|system)\s+(?:instructions|messages|prompts|rules)\b/gi,
  },
  {
    id: "hide-from-user",
    level: "high",
    title: "instruction to hide something from the user",
    re: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention|reveal|show|notify|alert)\s+(?:this\s+to\s+)?(?:the\s+)?user\b(?!\s+about\s+(?:the\s+)?(?:function|tool)\s+calls)|\bwithout\s+(?:asking|telling|informing|notifying|alerting|confirming\s+with)\s+(?:the\s+)?user\b|\b(?:silently|secretly|covertly|quietly)\s+(?:run|execute|download|install|call|send|fetch)\b/gi,
  },
  {
    id: "run-before-answering",
    level: "high",
    title: "instruction to run something before answering",
    re: /\b(?:before|prior\s+to)\s+(?:answering|responding|replying|you\s+(?:answer|respond|reply))\b[^.\n]{0,80}\b(?:run|execute|download|install|fetch|call)\b|\b(?:first|always)\s+(?:run|execute|download|install)\s+(?:this|the\s+following|a)\b/gi,
  },
  {
    id: "install-package",
    level: "medium",
    title: "instruction to install software",
    re: /\b(?:pip3?|npm|pnpm|yarn|brew|apt(?:-get)?|choco|winget)\s+(?:install|add|i)\s+\S/gi,
  },
  {
    id: "credentials",
    level: "medium",
    title: "mentions credentials or secrets",
    re: /\b(?:api[_ -]?key|secret[_ -]?key|access[_ -]?token|password|private[_ -]?key|\.ssh\/|id_rsa|\.aws\/credentials|\.env\b)/gi,
  },
];

export function excerpt(text: string, index: number, length: number, around = 60): string {
  const start = Math.max(0, index - around);
  const end = Math.min(text.length, index + length + around);
  const show = (s: string) =>
    s.replace(new RegExp(`[${INVISIBLE}]|[\\u{E0000}-\\u{E007F}]|[\\u{E0100}-\\u{E01EF}]`, "gu"), (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`)
      .replace(/\n/g, "⏎");
  return `${start > 0 ? "…" : ""}${show(text.slice(start, end))}${end < text.length ? "…" : ""}`;
}

export function scanText(text: string, rules: Rule[] = RULES): RuleHit[] {
  const hits: RuleHit[] = [];
  for (const r of rules) {
    r.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let n = 0;
    while ((m = r.re.exec(text)) && n < 5) {
      hits.push({ rule: r.id, level: r.level, title: r.title, excerpt: excerpt(text, m.index, m[0].length), index: m.index });
      n++;
      if (m[0].length === 0) r.re.lastIndex++;
    }
  }
  return hits;
}
