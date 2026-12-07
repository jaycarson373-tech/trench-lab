// Records every raw stream message, from day one, as gzip JSONL split by UTC hour:
//   <RECORD_DIR>/2026-12-07/14.jsonl.gz   one line per message: {"t":<received ms>,"m":<the raw message>}
// Files are opened in append mode; a restart inside the same hour adds a new gzip member, which zcat and
// readRecording() both read as one stream. The backtester replays these files.
import { createReadStream, createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import { createGunzip, createGzip, type Gzip } from "node:zlib";
import { createInterface } from "node:readline";

export const hourPath = (dir: string, t: number) => {
  const iso = new Date(t).toISOString();
  return join(dir, iso.slice(0, 10), `${iso.slice(11, 13)}.jsonl.gz`);
};

export class Recorder {
  private gz: Gzip | null = null;
  private file: WriteStream | null = null;
  private path = "";
  lines = 0;
  bytes = 0;
  constructor(private dir: string) {}

  /** `raw` is the message exactly as received (a JSON string). */
  write(raw: string, at: number) {
    const p = hourPath(this.dir, at);
    if (p !== this.path) this.rotate(p);
    const line = `{"t":${at},"m":${raw}}\n`;
    this.gz?.write(line);
    this.lines++; this.bytes += line.length;
  }

  private rotate(p: string) {
    this.closeCurrent();
    mkdirSync(join(p, ".."), { recursive: true });
    this.file = createWriteStream(p, { flags: "a" });
    this.gz = createGzip({ level: 6 });
    this.gz.pipe(this.file);
    this.path = p;
  }
  private closeCurrent(): Promise<void> {
    const gz = this.gz, file = this.file;
    this.gz = null; this.file = null; this.path = "";
    if (!gz || !file) return Promise.resolve();
    return new Promise((res) => { file.on("close", () => res()); gz.end(); });
  }
  close() { return this.closeCurrent(); }
}

/** Replays a recording file: yields each message with the time it was received. */
export async function* readRecording(path: string): AsyncGenerator<{ t: number; m: unknown }> {
  const rl = createInterface({ input: createReadStream(path).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    try { const v = JSON.parse(line) as { t: number; m: unknown }; if (typeof v.t === "number") yield v; } catch { /* torn last line after a crash */ }
  }
}
