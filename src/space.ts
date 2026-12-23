import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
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

/** Stands in until storage is connected, so the rest of the hub still works. */
export function missingSpace(): SharedSpace {
  const fail = async () => {
    throw new Error("The shared space has no storage yet. Connect a Neon database and redeploy.");
  };
  return { read: fail, write: fail, close() {} };
}

/** The remote file as one row in a Postgres database. */
export function postgresFile(connectionString: string, name = DATABASE_FILE): RemoteFile {
  // A connection per operation: a paused serverless instance can't keep one alive.
  async function connected<T>(use: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({
      connectionString,
      connectionTimeoutMillis: 15_000,
      query_timeout: 30_000,
    });
    // Without a listener, a connection dropped by the database would crash the process.
    client.on("error", () => {});
    try {
      await client.connect();
      return await use(client);
    } finally {
      await client.end().catch(() => {});
    }
  }
  const hasCode = (error: unknown, ...codes: string[]) =>
    codes.includes((error as { code?: string }).code ?? "");

  return {
    read: (known) =>
      connected(async (client) => {
        try {
          const { rows } = await client.query<{ version: number; bytes: Buffer | null }>(
            `SELECT version, CASE WHEN version = $2 THEN NULL ELSE bytes END AS bytes
             FROM hub_files WHERE name = $1`,
            [name, known === undefined ? null : Number(known)],
          );
          const row = rows[0];
          if (!row) return undefined;
          return row.bytes ? { bytes: row.bytes, etag: String(row.version) } : "unchanged";
        } catch (error) {
          if (hasCode(error, "42P01")) return undefined; // The table doesn't exist yet.
          throw error;
        }
      }),
    write: (bytes, known) =>
      connected(async (client) => {
        const content = Buffer.from(bytes);
        if (known !== undefined) {
          const { rowCount } = await client.query(
            "UPDATE hub_files SET bytes = $2, version = version + 1 WHERE name = $1 AND version = $3",
            [name, content, Number(known)],
          );
          return rowCount === 1;
        }
        try {
          await client.query(
            `CREATE TABLE IF NOT EXISTS hub_files (
               name text PRIMARY KEY, version integer NOT NULL, bytes bytea NOT NULL)`,
          );
        } catch (error) {
          // Someone else is creating it at this very moment.
          if (hasCode(error, "23505", "42P07")) return false;
          throw error;
        }
        const { rowCount } = await client.query(
          "INSERT INTO hub_files (name, version, bytes) VALUES ($1, 1, $2) ON CONFLICT DO NOTHING",
          [name, content],
        );
        return rowCount === 1;
      }),
  };
}
