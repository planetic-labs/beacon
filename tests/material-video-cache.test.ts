import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, open, readFile, readdir, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VideoCache } from "../apps/api/src/modules/materials/video-cache";
import { fingerprint } from "../apps/api/src/modules/materials/fingerprint";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

async function fixture(t: import("node:test").TestContext, available = async () => 20 * GiB) {
  const root = await mkdtemp(join(tmpdir(), "beacon-video-"));
  const directory = join(root, "cache");
  const file = join(root, "source");
  const bytes = Buffer.concat([Buffer.alloc(MiB, 1), Buffer.alloc(MiB, 2), Buffer.alloc(55, 3)]);
  await writeFile(file, bytes);
  const cache = new VideoCache(directory, available);
  t.after(async () => {
    await cache.stop();
    await rm(root, { recursive: true, force: true });
  });
  const reads: number[] = [];
  async function source() {
    const handle = await open(file, "r");
    const read = handle.read.bind(handle);
    handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
      reads.push(position);
      return read(buffer, offset, length, position);
    }) as typeof handle.read;
    return { handle, size: bytes.length, fingerprint: await fingerprint(handle), n: { name: "test.mp4" } };
  }
  return { cache, bytes, reads, source, directory, file };
}

test("viewers share reads, seek across block boundaries and reuse completed blocks after restart", async t => {
  const { cache, bytes, reads, source, directory, file } = await fixture(t);
  const range = { start: MiB - 5, end: MiB + 4 };
  const [first, second] = await Promise.all([source(), source()]);
  const results = await Promise.all([first, second].map(s => cache.stream("video", 1, s, range).toArray()));
  for (const result of results) assert.deepEqual(Buffer.concat(result), bytes.subarray(range.start, range.end + 1));
  assert.equal(reads.filter(n => n === 0).length, 1);
  assert.equal(reads.filter(n => n === MiB).length, 1);
  const [entry] = await readdir(directory);
  const metadata = JSON.parse(await readFile(join(directory, entry, "video.json"), "utf8"));
  assert.equal(metadata.name, "test.mp4");
  assert.equal(metadata.id, "video");
  assert.equal(metadata.sizeBytes, bytes.length);
  await t.waitFor(async () => assert.ok((await readdir(join(directory, entry))).includes("2")), { timeout: 3000 });
  await cache.stop();
  const restarted = new VideoCache(directory, async () => 20 * GiB);
  t.after(() => restarted.stop());
  reads.length = 0;
  assert.deepEqual(Buffer.concat(await restarted.stream("video", 1, await source()).toArray()), bytes);
  assert.deepEqual(reads, []);
  await writeFile(file, Buffer.alloc(bytes.length, 7));
  const changed = await restarted.stream("video", 1, await source(), { start: 0, end: 4 }).toArray();
  assert.deepEqual(Buffer.concat(changed), Buffer.alloc(5, 7));
});

test("low disk space evicts oldest idle copies and falls back to original if space stays low", async t => {
  const { cache, directory, source, bytes } = await fixture(t, async () => 9 * GiB);
  const old = join(directory, "a".repeat(64));
  await mkdir(old, { recursive: true });
  await writeFile(join(old, "video.json"), "");
  await utimes(join(old, "video.json"), 1, 1);
  const result = await cache.stream("video", 1, await source(), { start: 0, end: 10 }).toArray();
  assert.deepEqual(Buffer.concat(result), bytes.subarray(0, 11));
  assert.ok(!(await readdir(directory)).includes("a".repeat(64)));
});


test("a 100 GiB video streams only the requested range without allocating cache space", async t => {
  const { cache, source, directory, file, bytes } = await fixture(t);
  await truncate(file, 100 * GiB);
  const original = await source();
  original.size = 100 * GiB;
  const stream = cache.stream("large", 1, original, {start: 3, end: 15});
  assert.deepEqual(Buffer.concat(await stream.toArray()), bytes.subarray(3, 16));
  await cache.stop();
  await assert.rejects(readdir(directory), {code: "ENOENT"});
});

test("updated limits prevent new cache writes and change the disk reserve", async t => {
  const { cache, source, directory } = await fixture(t);
  cache.configure({maxFileGiB: 0, minFreeGiB: 10});
  await cache.stream("disabled", 1, await source(), {start: 0, end: 2}).toArray();
  await assert.rejects(readdir(directory), {code: "ENOENT"});
  cache.configure({maxFileGiB: 1, minFreeGiB: 21});
  await cache.stream("low-space", 1, await source(), {start: 0, end: 2}).toArray();
  await cache.stop();
  const [entry] = await readdir(directory);
  assert.deepEqual(await readdir(join(directory, entry)), []);
});
