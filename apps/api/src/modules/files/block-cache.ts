import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fingerprint } from "./fingerprint";

const blockSize = 1024 ** 2;
const GiB = 1024 ** 3;
export const defaultLimits = { maxTotalGiB: 20, maxFileGiB: 10, minFreeGiB: 10 };
const cacheKey = /^[0-9a-f]{64}$/;
type Source = { handle: FileHandle; size: number; fingerprint: string; name?: string };
type Entry = Omit<Source, "handle"> & {
  handle?: FileHandle;
  key: string;
  id: string;
  revision: number;
  directory: string;
  readers: number;
  lastAccess: number;
  pending: Map<number, Promise<{buffer: Buffer; local: boolean}>>;
};

async function freeBytes(root: string) {
  const fs = await statfs(root);
  return fs.bavail * fs.bsize;
}

// One web process owns the cache volume. Readers share in-flight blocks, never a stream cursor.
export class FileBlockCache {
  private entries = new Map<string, Entry>();
  private inventory = new Map<string, Map<number, number>>();
  private scanned?: Promise<void>;
  private used = 0;
  private hits = 0;
  private misses = 0;
  private localBytes = 0;
  private stopping = false;
  private fills = new Map<string, Promise<void>>();
  private reserved = 0;
  private cleaning?: Promise<void>;
  private removing = new Map<string, Promise<void>>();
  private retrySpaceAfter = 0;
  private limits = defaultLimits;
  private monitor?: NodeJS.Timeout;
  private checking?: Promise<void>;

  configure(limits: typeof defaultLimits) {
    this.limits = limits;
    this.retrySpaceAfter = 0;
    this.checkSpace();
    // Other applications can consume the reserve while the cache is idle.
    this.monitor ??= setInterval(() => this.checkSpace(), this.checkIntervalMs).unref();
  }

  constructor(private root: string, private available = freeBytes, private checkIntervalMs = 15_000) {}

  private checkSpace() {
    this.checking ??= this.canWrite(false).then(ok => {
      if (ok) this.retrySpaceAfter = 0;
    }).catch(() => {}).finally(() => { this.checking = undefined; });
  }

  private key(namespace: string, id: string, revision: number, version: string) {
    const identity = namespace === "materials" ? [id, revision, version] : [namespace, id, revision, version];
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  }

  private record(key: string, index: number, size: number) {
    const blocks = this.inventory.get(key) ?? new Map<number, number>();
    this.used += size - (blocks.get(index) ?? 0);
    if (size) blocks.set(index, size);
    else blocks.delete(index);
    if (blocks.size) this.inventory.set(key, blocks);
    else this.inventory.delete(key);
  }

  private async scan() {
    const items = await readdir(this.root, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    this.inventory.clear();
    this.used = 0;
    for (const item of items) {
      if (!item.isDirectory() || !cacheKey.test(item.name)) continue;
      const dir = join(this.root, item.name);
      const files = await readdir(dir, { withFileTypes: true });
      for (let i = 0; i < files.length; i += 32) {
        await Promise.all(files.slice(i, i + 32).map(async file => {
          if (!file.isFile()) return;
          if (/^\d+\.[0-9a-f-]{36}\.tmp$/.test(file.name)) {
            await rm(join(dir, file.name), {force:true});
          } else if (/^\d+$/.test(file.name)) {
            this.record(item.name, Number(file.name), (await stat(join(dir, file.name))).size);
          }
        }));
      }
    }
  }

  private ready() {
    return this.scanned ??= this.scan().catch(error => { this.scanned = undefined; throw error; });
  }

  async stats() {
    await this.ready();
    const freeBytes = await this.available(this.root).catch(() => null);
    return { freeBytes, bytes: this.used, files: this.inventory.size, hits: this.hits, misses: this.misses,
      localBytes: this.localBytes, filling: this.fills.size };
  }

  private eligible(size: number) {
    return size > 0 && size <= Math.min(this.limits.maxFileGiB, this.limits.maxTotalGiB) * GiB;
  }

  async complete(namespace: string, id: string, revision: number, version: string, size: number) {
    if (!this.eligible(size)) return false;
    try { await this.ready(); } catch { return false; }
    const key = this.key(namespace, id, revision, version);
    const blocks = this.inventory.get(key);
    if (this.removing.has(key) || !blocks || blocks.size !== Math.ceil(size / blockSize)) return false;
    for (let i = 0; i < blocks.size; i++) {
      if (blocks.get(i) !== Math.min(blockSize, size - i * blockSize)) return false;
    }
    return true;
  }

  // Caller checks access and opens a fresh handle. The stream takes ownership.
  stream(namespace: string, id: string, revision: number, source: Source, range?: { start: number; end: number }) {
    if (!this.eligible(source.size))
      return source.handle.createReadStream({ start: range?.start, end: range?.end, autoClose: true });
    return this.openStream(namespace, id, revision, source, range);
  }

  async cached(namespace: string, id: string, revision: number, source: Omit<Source, "handle">,
    range?: { start: number; end: number }) {
    if (!await this.complete(namespace, id, revision, source.fingerprint, source.size)) return;
    return this.openStream(namespace, id, revision, source, range);
  }

  private acquire(namespace: string, id: string, revision: number, source: Omit<Source, "handle"> & {handle?: FileHandle}) {
    const key = this.key(namespace, id, revision, source.fingerprint);
    let entry = this.entries.get(key);
    if (entry) {
      if (!entry.handle) entry.handle = source.handle;
      else void source.handle?.close().catch(() => {});
    } else {
      entry = { ...source, id, revision, key, directory: join(this.root, key), readers: 0,
        lastAccess: 0, pending: new Map() };
      this.entries.set(key, entry);
    }
    entry.readers++;
    return entry;
  }

  private openStream(namespace: string, id: string, revision: number, source: Omit<Source, "handle"> & {handle?: FileHandle},
    range?: { start: number; end: number }) {
    const entry = this.acquire(namespace, id, revision, source);
    const stream = Readable.from(this.blocks(entry, range?.start ?? 0, range?.end ?? entry.size - 1), {
      objectMode: false, highWaterMark: blockSize,
    });
    stream.once("close", () => this.release(entry));
    return stream;
  }

  // A real play event opts in to full copying. Metadata and Range probes stay demand-only.
  warm(namespace: string, id: string, revision: number, source: Source) {
    const key = this.key(namespace, id, revision, source.fingerprint);
    if (this.stopping || this.fills.has(key) || this.fills.size >= 2 || !this.eligible(source.size)) {
      void source.handle.close().catch(() => {});
      return;
    }
    const entry = this.acquire(namespace, id, revision, source);
    const task = this.fill(entry).catch(() => {}).finally(() => {
      this.fills.delete(key);
      this.release(entry);
    });
    this.fills.set(key, task);
  }

  private async fill(entry: Entry) {
    await this.ready();
    for (let index = 0; index * blockSize < entry.size; index++) {
      if (this.stopping || !this.eligible(entry.size) || Date.now() < this.retrySpaceAfter) return;
      const present = () => this.inventory.get(entry.key)?.get(index) === Math.min(blockSize, entry.size - index * blockSize);
      if (present()) continue;
      await this.block(entry, index);
      if (!present()) return;
      await delay(125);
    }
  }

  private release(entry: Entry) {
    if (--entry.readers) return;
    this.entries.delete(entry.key);
    if (this.used > this.limits.maxTotalGiB * GiB) {
      this.retrySpaceAfter = 0;
      this.checkSpace();
    }
    void entry.handle?.close().catch(() => {});
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.monitor);
    await this.checking;
    await Promise.all(this.fills.values());
    await this.cleaning;
  }

  private async *blocks(entry: Entry, start: number, end: number) {
    // Pipeline one additional requested block during startup. Never read beyond
    // the requested range or leave a pending read using a released file handle.
    let ahead: ReturnType<FileBlockCache["block"]> | undefined;
    const first = Math.floor(start / blockSize);
    try {
      for (let offset = start; offset <= end;) {
        const index = Math.floor(offset / blockSize);
        const current = ahead ?? this.block(entry, index);
        ahead = undefined;
        if (index - first < 7 && (index + 1) * blockSize <= end) {
          ahead = this.block(entry, index + 1);
          // A speculative failure is observed when consumed, even if it arrives first.
          void ahead.catch(() => {});
        }
        const {buffer: block, local} = await current;
        const from = offset % blockSize;
        const length = Math.min(end - offset + 1, block.length - from);
        if (length <= 0) throw new Error("Incomplete file block");
        if (local) {
          this.hits++;
          this.localBytes += length;
        } else this.misses++;
        yield block.subarray(from, from + length);
        offset += length;
      }
    } finally {
      await ahead?.catch(() => {});
    }
  }

  private block(entry: Entry, index: number) {
    const pending = entry.pending.get(index);
    if (pending) return pending;
    const task = this.readBlock(entry, index).finally(() => entry.pending.delete(index));
    entry.pending.set(index, task);
    return task;
  }

  private async readBlock(entry: Entry, index: number) {
    const offset = index * blockSize;
    const size = Math.min(blockSize, entry.size - offset);
    const filename = join(entry.directory, String(index));
    await this.removing.get(entry.key);
    try {
      const cached = await readFile(filename);
      if (cached.length === size) {
        await this.touch(entry);
        return {buffer:cached, local:true};
      }
    } catch { /* Missing or unreadable cache: use the original. */ }

    if (this.scanned) this.record(entry.key, index, 0);
    if (!entry.handle) throw new Error("Cached block unavailable");
    const buffer = Buffer.allocUnsafe(size);
    let read = 0;
    while (read < size) {
      const { bytesRead } = await entry.handle.read(buffer, read, size - read, offset + read);
      if (!bytesRead) throw new Error("File truncated during playback");
      read += bytesRead;
    }
    if (await fingerprint(entry.handle) !== entry.fingerprint) throw new Error("File changed during playback");
    // Count simultaneous writers against the same free-space reserve.
    this.reserved += size;
    try {
      if (!this.eligible(entry.size) || !await this.canWrite() || !this.eligible(entry.size)) return {buffer, local:false};
      await mkdir(entry.directory, { recursive: true, mode: 0o700 });
      const temporary = filename + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temporary, buffer, { flag: "wx", mode: 0o600 });
        await rename(temporary, filename);
        this.record(entry.key, index, size);
      } catch {
        await rm(temporary, { force: true }).catch(() => {});
      }
      if (entry.readers) await this.touch(entry);
    } catch { /* A full or offline cache must never prevent playback. */ }
    finally { this.reserved -= size; }
    return {buffer, local:false};
  }

  private async touch(entry: Entry) {
    const now = Date.now();
    if (now - entry.lastAccess < 60_000) return;
    entry.lastAccess = now;
    const metadata = {
      name: entry.name,
      id: entry.id,
      revision: entry.revision,
      sizeBytes: entry.size,
      blockBytes: blockSize,
      lastAccess: new Date(now).toISOString(),
    };
    await writeFile(join(entry.directory, "video.json"), JSON.stringify(metadata, null, 2) + "\n", {
      mode: 0o600,
    }).catch(() => {});
  }

  private async hasSpace() {
    const free = await this.available(this.root);
    return free >= this.limits.minFreeGiB * GiB + this.reserved &&
      this.used + this.reserved <= this.limits.maxTotalGiB * GiB;
  }

  private async canWrite(createRoot = true) {
    if (createRoot && Date.now() < this.retrySpaceAfter) return false;
    await this.ready();
    if (createRoot) await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (await this.hasSpace()) return true;
    this.cleaning ??= this.removeOldest().finally(() => { this.cleaning = undefined; });
    await this.cleaning;
    if (await this.hasSpace()) return true;
    this.retrySpaceAfter = Date.now() + 30_000;
    return false;
  }

  private async removeOldest() {
    const lowDisk = await this.available(this.root) < this.limits.minFreeGiB * GiB + this.reserved;
    const candidates: { key: string; time: number }[] = [];
    for (const item of await readdir(this.root, { withFileTypes: true })) {
      if (!item.isDirectory() || !cacheKey.test(item.name) || this.entries.has(item.name)) continue;
      const directory = join(this.root, item.name);
      const access = await stat(join(directory, "video.json")).catch(() => stat(directory));
      candidates.push({ key: item.name, time: access.mtimeMs });
    }
    candidates.sort((a, b) => a.time - b.time);
    for (const { key } of candidates) {
      if (this.used + this.reserved <= this.limits.maxTotalGiB * GiB &&
        (!lowDisk || await this.available(this.root) >= (this.limits.minFreeGiB + 5) * GiB + this.reserved)) break;
      if (this.entries.has(key)) continue;
      const removal = rm(join(this.root, key), { recursive: true, force: true })
        .finally(() => this.removing.delete(key));
      this.removing.set(key, removal);
      await removal;
      for (const size of this.inventory.get(key)?.values() ?? []) this.used -= size;
      this.inventory.delete(key);
    }
  }
}

export const fileCache = new FileBlockCache(
  process.env.MATERIAL_CACHE_ROOT ?? join(process.env.MEDIA_ROOT ?? "/data/media", ".beacon-material-cache"),
);
