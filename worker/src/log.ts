// Structured JSON logs. Anything that looks like a secret is redacted before it is written: base58 strings long enough
// to be a secret key (87-88 chars), JSON byte arrays of key length, and any field whose name says key/secret/token.
type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_FIELD = /key|secret|token|password|private|seed/i;

export function redact(v: unknown, depth = 0): unknown {
  if (depth > 6) return "[deep]";
  if (typeof v === "string") return v.replace(/[1-9A-HJ-NP-Za-km-z]{80,90}/g, "[redacted]").replace(/\[\s*(\d{1,3}\s*,\s*){60,}\d{1,3}\s*\]/g, "[redacted]");
  if (Array.isArray(v)) return v.length >= 60 && v.every((x) => Number.isInteger(x) && x >= 0 && x < 256) ? "[redacted]" : v.map((x) => redact(x, depth + 1));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_FIELD.test(k) && k !== "publicKey" && k !== "pubkey" ? "[redacted]" : redact(x, depth + 1)]));
  return v;
}

export function makeLogger(level: Level = "info", write: (line: string) => void = (l) => process.stdout.write(l + "\n")) {
  const at = (l: Level) => (msg: string, data?: Record<string, unknown>) => {
    if (ORDER[l] < ORDER[level]) return;
    write(JSON.stringify({ t: new Date().toISOString(), level: l, msg: redact(msg), ...(data ? (redact(data) as object) : {}) }));
  };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}
export type Logger = ReturnType<typeof makeLogger>;
