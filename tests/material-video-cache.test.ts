import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, open, readFile, readdir, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileBlockCache } from "../apps/api/src/modules/files/block-cache";
import { fingerprint } from "../apps/api/src/modules/files/fingerprint";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

async function fixture(t: import("node:test").TestContext, available = async () => 20 * GiB, checkIntervalMs?: number) {
  const root = await mkdtemp(join(tmpdir(), "beacon-video-"));
  const directory = join(root, "cache");
  const file = join(root, "source");
  const bytes = Buffer.concat([Buffer.alloc(MiB, 1), Buffer.alloc(MiB, 2), Buffer.alloc(55, 3)]);
  await writeFile(file, bytes);
  const cache = new FileBlockCache(directory, available, checkIntervalMs);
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
    return { handle, size: bytes.length, fingerprint: await fingerprint(handle), name: "test.mp4" };
  }
  return { cache, bytes, reads, source, directory, file };
}

test("viewers share reads, seek across block boundaries and reuse completed blocks after restart", async t => {
  const { cache, bytes, reads, source, directory, file } = await fixture(t);
  const range = { start: MiB - 5, end: MiB + 4 };
  const [first, second] = await Promise.all([source(), source()]);
  const results = await Promise.all([first, second].map(s => cache.stream("materials", "video", 1, s, range).toArray()));
  for (const result of results) assert.deepEqual(Buffer.concat(result), bytes.subarray(range.start, range.end + 1));
  assert.equal(reads.filter(n => n === 0).length, 1);
  assert.equal(reads.filter(n => n === MiB).length, 1);
  const [entry] = await readdir(directory);
  const metadata = JSON.parse(await readFile(join(directory, entry, "video.json"), "utf8"));
  assert.equal(metadata.name, "test.mp4");
  assert.equal(metadata.id, "video");
  assert.equal(metadata.sizeBytes, bytes.length);
  assert.ok(!(await readdir(join(directory, entry))).includes("2"));
  assert.deepEqual(Buffer.concat(await cache.stream("materials", "video", 1, await source()).toArray()), bytes);
  await cache.stop();
  const restarted = new FileBlockCache(directory, async () => 20 * GiB);
  t.after(() => restarted.stop());
  reads.length = 0;
  assert.deepEqual(Buffer.concat(await restarted.stream("materials", "video", 1, await source()).toArray()), bytes);
  assert.deepEqual(reads, []);
  await writeFile(file, Buffer.alloc(bytes.length, 7));
  const changed = await restarted.stream("materials", "video", 1, await source(), { start: 0, end: 4 }).toArray();
  assert.deepEqual(Buffer.concat(changed), Buffer.alloc(5, 7));
});

test("low disk space evicts oldest idle copies and falls back to original if space stays low", async t => {
  const { cache, directory, source, bytes } = await fixture(t, async () => 9 * GiB);
  const old = join(directory, "a".repeat(64));
  await mkdir(old, { recursive: true });
  await writeFile(join(old, "video.json"), "");
  await utimes(join(old, "video.json"), 1, 1);
  const result = await cache.stream("materials", "video", 1, await source(), { start: 0, end: 10 }).toArray();
  assert.deepEqual(Buffer.concat(result), bytes.subarray(0, 11));
  assert.ok(!(await readdir(directory)).includes("a".repeat(64)));
});


test("a 100 GiB video streams only the requested range without allocating cache space", async t => {
  const { cache, source, directory, file, bytes } = await fixture(t);
  await truncate(file, 100 * GiB);
  const original = await source();
  original.size = 100 * GiB;
  const stream = cache.stream("materials", "large", 1, original, {start: 3, end: 15});
  assert.deepEqual(Buffer.concat(await stream.toArray()), bytes.subarray(3, 16));
  await cache.stop();
  await assert.rejects(readdir(directory), {code: "ENOENT"});
});

test("updated limits prevent new cache writes and change the disk reserve", async t => {
  const { cache, source, directory } = await fixture(t);
  cache.configure({maxTotalGiB:20,maxFileGiB: 0, minFreeGiB: 10});
  await cache.stream("materials", "disabled", 1, await source(), {start: 0, end: 2}).toArray();
  await assert.rejects(readdir(directory), {code: "ENOENT"});
  cache.configure({maxTotalGiB:20,maxFileGiB: 1, minFreeGiB: 21});
  await cache.stream("materials", "low-space", 1, await source(), {start: 0, end: 2}).toArray();
  await cache.stop();
  assert.deepEqual(await readdir(directory), []);
});

test("a tiny seek reads only its block and different namespaces never share it", async t => {
  const { cache, source, reads, bytes } = await fixture(t);
  const range = { start: MiB + 3, end: MiB + 4 };
  for (const namespace of ["materials", "materials", "chat"]) {
    const result = await cache.stream(namespace, "same", 1, await source(), range).toArray();
    assert.deepEqual(Buffer.concat(result), bytes.subarray(range.start, range.end + 1));
  }
  assert.deepEqual(reads, [MiB, MiB]);
});

test("truncated blocks are repaired and a broken cache cannot block playback", async t => {
  const { cache, source, reads, directory, bytes } = await fixture(t);
  async function check() {
    const result = await cache.stream("materials", "video", 1, await source(), { start: 0, end: 3 }).toArray();
    assert.deepEqual(Buffer.concat(result), bytes.subarray(0, 4));
  }
  await check();
  const [key] = await readdir(directory);
  await truncate(join(directory, key, "0"), 1);
  await check();
  await check();
  assert.deepEqual(reads, [0, 0]);
  await rm(directory, { recursive: true });
  await writeFile(directory, "unavailable");
  await check();
  assert.deepEqual(reads, [0, 0, 0]);
});

test("parallel misses account for each other when only one block fits", async t => {
  const gate = Promise.withResolvers<void>();
  let checks = 0;
  const { cache, source, directory, bytes } = await fixture(t, async () => {
    if (++checks === 2) gate.resolve();
    await gate.promise;
    return 10 * GiB + MiB;
  });
  const results = await Promise.all(["a", "b"].map(async id =>
    cache.stream("materials", id, 1, await source(), { start: 0, end: 4 }).toArray()));
  for (const result of results) assert.deepEqual(Buffer.concat(result), bytes.subarray(0, 5));
  assert.ok((await readdir(directory)).length <= 1);
});

test("play fills once, then a restarted cache serves ranges without an original", async t => {
  const {cache, source, directory, file, bytes, reads} = await fixture(t);
  const original = await source();
  const version = original.fingerprint;
  cache.warm("materials", "video", 1, original);
  cache.warm("materials", "video", 1, await source());
  await t.waitFor(async () => assert.equal((await cache.stats()).filling, 0), {timeout:3000});
  assert.deepEqual(reads, [0, MiB, 2 * MiB]);
  await cache.stop();
  await rm(file);
  const next = new FileBlockCache(directory, async () => 20 * GiB);
  t.after(() => next.stop());
  const info = {fingerprint:version,size:bytes.length};
  assert.equal(await next.cached("materials", "video", 2, info), undefined);
  const stream = await next.cached("materials", "video", 1, info, {start:MiB-1,end:MiB});
  assert.ok(stream);
  assert.deepEqual(Buffer.concat(await stream.toArray()), bytes.subarray(MiB-1,MiB+1));
  assert.deepEqual(await next.stats(), {freeBytes:20*GiB,bytes:bytes.length,files:1,filling:0,hits:2,misses:0,localBytes:2});
});

test("total quota evicts idle content even with ample free disk and refuses incomplete offline streams", async t => {
  const {cache, source, directory, bytes} = await fixture(t);
  const old = join(directory, "b".repeat(64));
  await mkdir(old,{recursive:true});
  await writeFile(join(old,"0"),"");
  await truncate(join(old,"0"), GiB);
  cache.configure({maxTotalGiB:1,maxFileGiB:10,minFreeGiB:1});
  const first = await source();
  await cache.stream("materials","video",1,first,{start:0,end:1}).toArray();
  assert.equal((await cache.stats()).bytes, MiB);
  assert.ok(!(await readdir(directory)).includes("b".repeat(64)));
  assert.equal(await cache.complete("materials","video",1,first.fingerprint,bytes.length),false);
  const large = await source();
  large.size=2*GiB;
  await cache.stream("materials","large",1,large,{start:0,end:1}).toArray();
  assert.equal((await cache.stats()).files,1);
});

test("idle disk checks reclaim space consumed by other applications and protect active streams", async t => {
  let free = 30 * GiB;
  const {cache, source, directory, bytes} = await fixture(t, async () => free, 25);
  cache.configure({maxTotalGiB:80,maxFileGiB:10,minFreeGiB:10});
  await cache.stream("materials","idle",1,await source()).toArray();
  await cache.stream("materials","active",1,await source()).toArray();
  const active = cache.stream("materials","active",1,await source());
  t.after(() => { active.destroy(); });
  assert.equal((await cache.stats()).files, 2);
  free = 3 * GiB;
  await t.waitFor(async () => assert.equal((await cache.stats()).files,1));
  assert.deepEqual(Buffer.concat(await active.toArray()),bytes);
  await t.waitFor(async () => assert.equal((await readdir(directory)).length,0));
  assert.equal((await cache.stats()).bytes,0);
});

test("startup reads overlap, preserve order and stay within the requested blocks", async t => {
  const {cache, source, bytes, reads} = await fixture(t);
  const original = await source();
  const read = original.handle.read.bind(original.handle);
  const second = Promise.withResolvers<void>();
  original.handle.read = (async (buffer: Buffer, offset: number, length: number, position: number) => {
    if (position === 0) await second.promise;
    if (position === MiB) second.resolve();
    return read(buffer, offset, length, position);
  }) as typeof original.handle.read;
  const stream = cache.stream("materials", "video", 1, original, {start:0,end:MiB+9});
  assert.deepEqual(Buffer.concat(await stream.toArray()), bytes.subarray(0,MiB+10));
  assert.deepEqual(reads.sort((a,b)=>a-b), [0,MiB]);
});
