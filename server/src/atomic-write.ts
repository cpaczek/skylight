// Atomic file write helper: writes to a temporary sibling file in the same
// directory and renames it into place so a power cut or SIGKILL mid-write
// never leaves a truncated config or cache file behind.

import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

let seq = 0;

export async function atomicWriteFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${++seq}.tmp`;
  try {
    await writeFile(tmp, content, "utf8");
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}
