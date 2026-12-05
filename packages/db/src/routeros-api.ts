import { createHash } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

export type RouterOsErrorReason =
  | "unreachable"
  | "wrong_port"
  | "bad_credentials"
  | "api_disabled"
  | "command_failed";

export class RouterOsError extends Error {
  constructor(
    public readonly reasonKey: RouterOsErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "RouterOsError";
  }
}

export function encodeRouterOsLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x4000) {
    const v = len | 0x8000;
    return Buffer.from([(v >> 8) & 0xff, v & 0xff]);
  }
  if (len < 0x200000) {
    const v = len | 0xc00000;
    return Buffer.from([(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
  }
  if (len < 0x10000000) {
    const v = len | 0xe0000000;
    return Buffer.from([(v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff]);
  }
  const b = Buffer.allocUnsafe(5);
  b[0] = 0xf0;
  b.writeUInt32BE(len, 1);
  return b;
}

export function decodeRouterOsLength(buf: Buffer, offset: number): { length: number; bytesRead: number } | null {
  if (offset >= buf.length) return null;
  const b0 = buf[offset]!;
  if ((b0 & 0x80) === 0) return { length: b0, bytesRead: 1 };
  if ((b0 & 0xc0) === 0x80) {
    if (offset + 1 >= buf.length) return null;
    return { length: ((b0 & 0x3f) << 8) | buf[offset + 1]!, bytesRead: 2 };
  }
  if ((b0 & 0xe0) === 0xc0) {
    if (offset + 2 >= buf.length) return null;
    return { length: ((b0 & 0x1f) << 16) | (buf[offset + 1]! << 8) | buf[offset + 2]!, bytesRead: 3 };
  }
  if ((b0 & 0xf0) === 0xe0) {
    if (offset + 3 >= buf.length) return null;
    return {
      length: ((b0 & 0x0f) << 24) | (buf[offset + 1]! << 16) | (buf[offset + 2]! << 8) | buf[offset + 3]!,
      bytesRead: 4,
    };
  }
  if (offset + 4 >= buf.length) return null;
  return { length: buf.readUInt32BE(offset + 1), bytesRead: 5 };
}

export function encodeRouterOsSentence(words: string[]): Buffer {
  const parts: Buffer[] = [];
  for (const w of words) {
    const wb = Buffer.from(w, "utf8");
    parts.push(encodeRouterOsLength(wb.length), wb);
  }
  parts.push(Buffer.from([0x00]));
  return Buffer.concat(parts);
}

export interface RouterOsSentence {
  type: "!done" | "!re" | "!trap" | "!fatal" | string;
  attrs: Record<string, string>;
}

export interface RouterConnectOpts {
  host: string;
  port: number;
  username: string;
  password: string;
  useTls?: boolean;
  timeoutMs?: number;
}

export class RouterOsClient {
  private socket: net.Socket | null = null;
  private buffer = Buffer.alloc(0);
  private pendingSentences: RouterOsSentence[] = [];
  private currentWords: string[] = [];
  private waiters: ((err?: Error) => void)[] = [];
  private closed = false;

  async connect(opts: RouterConnectOpts): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 5000;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(() => {
        this.socket?.destroy();
        done(new RouterOsError("unreachable", `Connection timed out to ${opts.host}:${opts.port}`));
      }, timeoutMs);

      const sock = opts.useTls
        ? tls.connect({ host: opts.host, port: opts.port, rejectUnauthorized: false })
        : net.createConnection({ host: opts.host, port: opts.port });

      this.socket = sock;

      sock.on("connect", () => done());
      sock.on("data", (chunk: Buffer) => this.onData(chunk));
      sock.on("error", (err: NodeJS.ErrnoException) => {
        let reason: RouterOsErrorReason = "unreachable";
        if (err.code === "ECONNREFUSED") {
          reason = opts.port === 8728 || opts.port === 8729 ? "api_disabled" : "wrong_port";
        } else if (err.code === "ENOTFOUND" || err.code === "EHOSTUNREACH" || err.code === "ETIMEDOUT") {
          reason = "unreachable";
        }
        const wrapped = new RouterOsError(reason, err.message);
        done(wrapped);
        this.failAllWaiters(wrapped);
      });
      sock.on("close", () => {
        this.closed = true;
        this.failAllWaiters(new RouterOsError("unreachable", "RouterOS connection closed"));
      });
    });

    await this.login(opts.username, opts.password);
  }

  private async login(username: string, password: string): Promise<void> {
    try {
      const res = await this.rawCommand(["/login", `=name=${username}`, `=password=${password}`]);
      const ret = res.find((s) => s.attrs["ret"])?.attrs["ret"];
      if (ret) {
        // Legacy pre-6.43 challenge-response login
        const challenge = Buffer.from(ret, "hex");
        const md5 = createHash("md5")
          .update(Buffer.concat([Buffer.from([0]), Buffer.from(password, "utf8"), challenge]))
          .digest("hex");
        await this.rawCommand(["/login", `=name=${username}`, `=response=00${md5}`]);
      }
    } catch (e) {
      if (e instanceof RouterOsError && e.reasonKey === "command_failed") {
        throw new RouterOsError("bad_credentials", e.message);
      }
      throw e;
    }
  }

  async command(words: string[]): Promise<Record<string, string>[]> {
    const sentences = await this.rawCommand(words);
    return sentences.filter((s) => s.type === "!re").map((s) => s.attrs);
  }

  private async rawCommand(words: string[]): Promise<RouterOsSentence[]> {
    if (!this.socket || this.closed) {
      throw new RouterOsError("unreachable", "Not connected to RouterOS");
    }
    this.socket.write(encodeRouterOsSentence(words));
    const collected: RouterOsSentence[] = [];
    while (true) {
      const sentence = await this.nextSentence();
      collected.push(sentence);
      if (sentence.type === "!trap" || sentence.type === "!fatal") {
        const msg = sentence.attrs["message"] ?? "RouterOS trap";
        throw new RouterOsError("command_failed", msg);
      }
      if (sentence.type === "!done") break;
    }
    return collected;
  }

  private nextSentence(): Promise<RouterOsSentence> {
    if (this.pendingSentences.length > 0) {
      return Promise.resolve(this.pendingSentences.shift()!);
    }
    return new Promise((resolve, reject) => {
      this.waiters.push((err) => {
        if (err) reject(err);
        else resolve(this.pendingSentences.shift()!);
      });
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let offset = 0;
    while (offset < this.buffer.length) {
      const lenInfo = decodeRouterOsLength(this.buffer, offset);
      if (!lenInfo) break;
      const { length, bytesRead } = lenInfo;
      if (offset + bytesRead + length > this.buffer.length) break;

      offset += bytesRead;
      if (length === 0) {
        const [type = "!done", ...rest] = this.currentWords;
        const attrs: Record<string, string> = {};
        for (const w of rest) {
          if (w.startsWith("=")) {
            const idx = w.indexOf("=", 1);
            if (idx > 1) attrs[w.slice(1, idx)] = w.slice(idx + 1);
          }
        }
        this.pendingSentences.push({ type, attrs });
        this.currentWords = [];
        const waiter = this.waiters.shift();
        if (waiter) waiter();
      } else {
        this.currentWords.push(this.buffer.subarray(offset, offset + length).toString("utf8"));
        offset += length;
      }
    }
    if (offset > 0) {
      this.buffer = this.buffer.subarray(offset);
    }
  }

  private failAllWaiters(err: Error): void {
    while (this.waiters.length > 0) {
      const w = this.waiters.shift();
      if (w) w(err);
    }
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
    this.socket = null;
  }
}

export async function withRouterOs<T>(
  opts: RouterConnectOpts,
  fn: (client: RouterOsClient) => Promise<T>,
): Promise<T> {
  const client = new RouterOsClient();
  try {
    await client.connect(opts);
    return await fn(client);
  } finally {
    client.close();
  }
}
