import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fingerprint } from "./fingerprint";

const blockSize = 1024 ** 2;
const GiB = 1024 ** 3;
export const defaultLimits = { maxFileGiB: 10, minFreeGiB: 10 };
const cacheKey = /^[0-9a-f]{64}$/;
type Source = { handle: FileHandle; size: number; fingerprint: string; n: { name: string } };
type Entry = Source & {
  key: string;
  id: string;
  revision: number;
  directory: string;
  readers: number;
  filling: boolean;
  lastAccess: number;
  pending: Map<number, Promise<Buffer>>;
};

async function freeBytes(root: string) {
  const fs = await statfs(root);
  return fs.bavail * fs.bsize;
}

// One web process owns the cache volume. Readers share in-flight blocks, never a stream cursor.
export class VideoCache {
  private entries = new Map<string, Entry>();
  private fills = new Set<Promise<void>>();
  private cleaning?: Promise<void>;
  private removing = new Map<string, Promise<void>>();
  private retrySpaceAfter = 0;
  private stopping = false;
  private limits = defaultLimits;

  configure(limits: typeof defaultLimits) {
    this.limits = limits;
    this.retrySpaceAfter = 0;
    // Recheck disk pressure even when no new video is being requested.
    void this.canWrite(0).catch(() => {});
  }

  constructor(private root: string, private available = freeBytes) {}

  stream(id: string, revision: number, source: Source, range?: { start: number; end: number }) {
    if (source.size > this.limits.maxFileGiB * GiB || this.limits.maxFileGiB === 0)
      return source.handle.createReadStream({ start: range?.start, end: range?.end, autoClose: true });
    const key = createHash("sha256").update(JSON.stringify([id, revision, source.fingerprint])).digest("hex");
    let entry = this.entries.get(key);
    if (entry) {
      void source.handle.close().catch(() => {});
    } else {
      entry = { ...source, id, revision, key, directory: join(this.root, key), readers: 0, filling: false,
        lastAccess: 0, pending: new Map() };
      this.entries.set(key, entry);
    }
    entry.readers++;
    const stream = Readable.from(this.blocks(entry, range?.start ?? 0, range?.end ?? entry.size - 1), {
      objectMode: false, highWaterMark: blockSize,
    });
    stream.once("close", () => {
      entry.readers--;
      this.release(entry);
    });
    if (!entry.filling && this.fills.size < 2 && !this.stopping) {
      entry.filling = true;
      const task = this.fill(entry).catch(() => {}).finally(() => {
        entry.filling = false;
        this.fills.delete(task);
        this.release(entry);
      });
      this.fills.add(task);
    }
    return stream;
  }

  private release(entry: Entry) {
    if (entry.readers || entry.filling) return;
    this.entries.delete(entry.key);
    void entry.handle.close().catch(() => {});
  }

  async stop() {
    this.stopping = true;
    await Promise.all(this.fills);
  }

  private async *blocks(entry: Entry, start: number, end: number) {
    for (let offset = start; offset <= end;) {
      const block = await this.block(entry, Math.floor(offset / blockSize));
      const from = offset % blockSize;
      const length = Math.min(end - offset + 1, block.length - from);
      if (length <= 0) throw new Error("Incomplete video block");
      yield block.subarray(from, from + length);
      offset += length;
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
        if (entry.readers) await this.touch(entry);
        return cached;
      }
    } catch { /* Missing or unreadable cache: use the original. */ }

    const buffer = Buffer.allocUnsafe(size);
    let read = 0;
    while (read < size) {
      const { bytesRead } = await entry.handle.read(buffer, read, size - read, offset + read);
      if (!bytesRead) throw new Error("Video truncated during playback");
      read += bytesRead;
    }
    if (await fingerprint(entry.handle) !== entry.fingerprint) throw new Error("Video changed during playback");
    try {
      if (entry.size > this.limits.maxFileGiB * GiB || !await this.canWrite(size)) return buffer;
      await mkdir(entry.directory, { recursive: true, mode: 0o700 });
      const temporary = filename + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temporary, buffer, { flag: "wx", mode: 0o600 });
        await rename(temporary, filename);
      } catch {
        await rm(temporary, { force: true }).catch(() => {});
      }
      if (entry.readers) await this.touch(entry);
    } catch { /* A full or offline cache must never prevent playback. */ }
    return buffer;
  }

  private async touch(entry: Entry) {
    const now = Date.now();
    if (now - entry.lastAccess < 60_000) return;
    entry.lastAccess = now;
    const metadata = {
      name: entry.n.name,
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

  private async fill(entry: Entry) {
    await this.removing.get(entry.key);
    await mkdir(entry.directory, { recursive: true, mode: 0o700 });
    const present = new Set(await readdir(entry.directory));
    for (let index = 0; index * blockSize < entry.size && !this.stopping; index++) {
      if (entry.size > this.limits.maxFileGiB * GiB) return;
      if (present.has(String(index))) continue;
      if (!await this.canWrite(Math.min(blockSize, entry.size - index * blockSize))) return;
      await this.block(entry, index);
      // Limit each background copy to 8 MiB/s. Requested blocks bypass the delay.
      await delay(125);
    }
  }

  private async canWrite(size: number) {
    if (Date.now() < this.retrySpaceAfter) return false;
    if (await this.available(this.root) >= this.limits.minFreeGiB * GiB + size) return true;
    this.cleaning ??= this.removeOldest().finally(() => { this.cleaning = undefined; });
    await this.cleaning;
    if (await this.available(this.root) >= this.limits.minFreeGiB * GiB + size) return true;
    this.retrySpaceAfter = Date.now() + 30_000;
    return false;
  }

  private async removeOldest() {
    const candidates: { key: string; time: number }[] = [];
    for (const item of await readdir(this.root, { withFileTypes: true })) {
      if (!item.isDirectory() || !cacheKey.test(item.name) || this.entries.has(item.name)) continue;
      const directory = join(this.root, item.name);
      const access = await stat(join(directory, "video.json")).catch(() => stat(directory));
      candidates.push({ key: item.name, time: access.mtimeMs });
    }
    candidates.sort((a, b) => a.time - b.time);
    for (const { key } of candidates) {
      if (await this.available(this.root) >= (this.limits.minFreeGiB + 5) * GiB) break;
      if (this.entries.has(key)) continue;
      const removal = rm(join(this.root, key), { recursive: true, force: true })
        .finally(() => this.removing.delete(key));
      this.removing.set(key, removal);
      await removal;
    }
  }
}

export const videoCache = new VideoCache(
  process.env.MATERIAL_CACHE_ROOT ?? join(process.env.MEDIA_ROOT ?? "/data/media", ".beacon-material-cache"),
);
