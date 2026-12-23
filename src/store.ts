import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface SharedItem {
  id: number;
  title: string;
  content: string;
  /** The app that saved it, such as "Claude". */
  savedBy: string;
  /** Goes up with each edit, so two apps can't silently overwrite each other. */
  version: number;
  updatedAt: string;
}

export type SharedSummary = Omit<SharedItem, "content"> & { snippet: string };

export const DATABASE_FILE = "shared.db";

const COLUMNS =
  "i.id, i.title, i.content, i.saved_by AS savedBy, i.version, i.updated_at AS updatedAt";

/** The space all connected apps share: a SQLite file with full-text search. */
export class SharedStore {
  private readonly db: DatabaseSync;

  /** @param directory Where to keep the database, or ":memory:" for none. */
  constructor(directory: string) {
    if (directory !== ":memory:") mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(
      directory === ":memory:" ? directory : path.join(directory, DATABASE_FILE),
    );
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        saved_by TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS items_fts
        USING fts5(title, content, content='items', content_rowid='id', tokenize='porter unicode61');
      CREATE TRIGGER IF NOT EXISTS items_insert AFTER INSERT ON items BEGIN
        INSERT INTO items_fts(rowid, title, content) VALUES (new.id, new.title, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS items_delete AFTER DELETE ON items BEGIN
        INSERT INTO items_fts(items_fts, rowid, title, content)
          VALUES ('delete', old.id, old.title, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS items_update AFTER UPDATE ON items BEGIN
        INSERT INTO items_fts(items_fts, rowid, title, content)
          VALUES ('delete', old.id, old.title, old.content);
        INSERT INTO items_fts(rowid, title, content) VALUES (new.id, new.title, new.content);
      END;
    `);
  }

  add(item: { title: string; content: string; savedBy: string }): SharedItem {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO items (title, content, saved_by, updated_at) VALUES (?, ?, ?, ?)")
      .run(item.title, item.content, item.savedBy, new Date().toISOString());
    return this.get(Number(lastInsertRowid))!;
  }

  get(id: number): SharedItem | undefined {
    return this.db.prepare(`SELECT ${COLUMNS} FROM items i WHERE i.id = ?`).get(id) as
      | SharedItem
      | undefined;
  }

  /** Best matches first, or the most recent items when there is no query. */
  search(options: { query?: string; savedBy?: string; limit: number }): SharedSummary[] {
    // Quoting each word keeps FTS5 operators in the query from being interpreted.
    const words = options.query?.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (options.query?.trim() && words.length === 0) return [];
    const by = options.savedBy ?? null;
    const rows = (
      words.length > 0
        ? this.db
            .prepare(
              `SELECT ${COLUMNS}, snippet(items_fts, 1, '', '', '…', 30) AS snippet
               FROM items_fts JOIN items i ON i.id = items_fts.rowid
               WHERE items_fts MATCH ? AND (? IS NULL OR i.saved_by = ?)
               ORDER BY bm25(items_fts, 5.0, 1.0) LIMIT ?`,
            )
            .all(words.map((word) => `"${word}"*`).join(" OR "), by, by, options.limit)
        : this.db
            .prepare(
              `SELECT ${COLUMNS}, substr(i.content, 1, 200) AS snippet FROM items i
               WHERE (? IS NULL OR i.saved_by = ?)
               ORDER BY i.updated_at DESC, i.id DESC LIMIT ?`,
            )
            .all(by, by, options.limit)
    ) as unknown as (SharedItem & { snippet: string })[];
    return rows.map(({ content: _content, ...summary }) => summary);
  }

  /** Returns undefined when the item is gone or has changed since that version. */
  update(
    id: number,
    version: number,
    change: { title?: string; content: string; savedBy: string },
  ): SharedItem | undefined {
    const { changes } = this.db
      .prepare(
        `UPDATE items SET title = coalesce(?, title), content = ?, saved_by = ?,
           version = version + 1, updated_at = ? WHERE id = ? AND version = ?`,
      )
      .run(
        change.title ?? null,
        change.content,
        change.savedBy,
        new Date().toISOString(),
        id,
        version,
      );
    return changes ? this.get(id) : undefined;
  }

  delete(id: number): boolean {
    return this.db.prepare("DELETE FROM items WHERE id = ?").run(id).changes > 0;
  }

  close(): void {
    this.db.close();
  }
}
