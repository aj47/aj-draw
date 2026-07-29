import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { EncryptedSecretPersistence } from "../providers/index.js";

/** Persists only safeStorage ciphertext. Secret names never become filenames. */
export class FileSecretPersistence implements EncryptedSecretPersistence {
  constructor(private readonly directory: string) {}

  async read(key: string): Promise<Uint8Array | null> {
    try {
      return await readFile(this.pathFor(key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async write(key: string, value: Uint8Array): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const destination = this.pathFor(key);
    const temporary = `${destination}.${process.pid}.tmp`;
    await writeFile(temporary, value, { mode: 0o600, flag: "w" });
    await rename(temporary, destination);
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }

  private pathFor(key: string): string {
    const digest = createHash("sha256").update(key).digest("hex");
    return join(this.directory, `${digest}.bin`);
  }
}
