import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BlobPreconditionFailedError, get, put } from "@vercel/blob";
import { DATABASE_FILE, SharedStore } from "./store.js";

/** Where the shared store lives between tool calls. */
export interface SharedSpace {
  read<T>(use: (store: SharedStore) => T): Promise<T>;
  /** `change` may run again if another app saved first. A falsy result means nothing changed. */
  write<T>(change: (store: SharedStore) => T): Promise<T>;
  close(): void;
}

/** A store that stays open, for hosts with their own disk. */
export function localSpace(store: SharedStore): SharedSpace {
  return {
    read: async (use) => use(store),
    write: async (change) => change(store),
    close: () => store.close(),
  };
}

/** A single remote file that can only be replaced by someone who has seen its latest version. */
export interface RemoteFile {
  /** Undefined when the file doesn't exist, "unchanged" when `known` is still the latest. */
  read(known?: string): Promise<{ bytes: Uint8Array; etag: string } | "unchanged" | undefined>;
  /** False when the file is no longer at `known`, or exists although `known` is undefined. */
  write(bytes: Uint8Array, known?: string): Promise<boolean>;
}

const MAX_ATTEMPTS = 6;

/**
 * Keeps the whole database in one remote file, for hosts without a disk.
 * That suits one person's notes; it is not meant for heavy use.
 */
export function remoteSpace(file: RemoteFile): SharedSpace {
  let cached: { bytes: Uint8Array; etag: string } | undefined;

  async function latest() {
    const result = await file.read(cached?.etag);
    if (result !== "unchanged") cached = result;
    return cached;
  }

  async function open<T>(
    bytes: Uint8Array | undefined,
    use: (store: SharedStore) => T,
  ): Promise<{ result: T; bytes: Uint8Array }> {
    const directory = await mkdtemp(path.join(tmpdir(), "hub-"));
    try {
      const database = path.join(directory, DATABASE_FILE);
      if (bytes) await writeFile(database, bytes);
      const store = new SharedStore(directory);
      let result: T;
      try {
        result = use(store);
      } finally {
        // Closing also moves everything from the write-ahead log into the file.
        store.close();
      }
      return { result, bytes: await readFile(database) };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  return {
    async read(use) {
      return (await open((await latest())?.bytes, use)).result;
    },
    async write(change) {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const base = await latest();
        const { result, bytes } = await open(base?.bytes, change);
        if (!result || (await file.write(bytes, base?.etag))) return result;
        await new Promise((done) => setTimeout(done, Math.random() * 100 * attempt));
      }
      throw new Error("The shared space is busy. Try again.");
    },
    close() {},
  };
}

/** The remote file in a private Vercel Blob store. Credentials come from the environment. */
export function vercelBlobFile(pathname = "shared.db"): RemoteFile {
  const read: RemoteFile["read"] = async (known) => {
    const found = await get(pathname, { access: "private", useCache: false, ifNoneMatch: known });
    if (!found) return undefined;
    if (found.statusCode === 304) return "unchanged";
    const bytes = new Uint8Array(await new Response(found.stream).arrayBuffer());
    return { bytes, etag: found.blob.etag };
  };
  return {
    read,
    async write(bytes, known) {
      try {
        await put(pathname, Buffer.from(bytes), {
          access: "private",
          contentType: "application/vnd.sqlite3",
          // Without ifMatch, the upload is refused if the file already exists.
          ...(known === undefined ? {} : { ifMatch: known, allowOverwrite: true }),
        });
        return true;
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) return false;
        // The first save has no dedicated error for losing the race, so look.
        if (known === undefined && (await read())) return false;
        throw error;
      }
    },
  };
}
