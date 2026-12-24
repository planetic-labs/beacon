import type { FileHandle } from "node:fs/promises";

export function fileFingerprint(s: import("node:fs").BigIntStats) {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

export async function fingerprint(handle: FileHandle) {
  return fileFingerprint(await handle.stat({ bigint: true }));
}
