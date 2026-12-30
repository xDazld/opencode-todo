import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Database } from "bun:sqlite"

/** Synchronous SQLite surface used by the plugin, backed by Bun's built-in bun:sqlite. */
export interface SqlStatement {
  all(...params: unknown[]): unknown[]
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
}

export interface SqlDatabase {
  exec(sql: string): void
  prepare(sql: string): SqlStatement
  close(): void
}

/**
 * Exact schema of Copilot CLI's session database todo tables.
 */
export const TODO_SCHEMA = `
CREATE TABLE IF NOT EXISTS todos (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT,
    status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'in_progress', 'done', 'blocked')),
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS todo_deps (
    todo_id TEXT NOT NULL,
    depends_on TEXT NOT NULL,
    PRIMARY KEY (todo_id, depends_on),
    FOREIGN KEY (todo_id) REFERENCES todos(id),
    FOREIGN KEY (depends_on) REFERENCES todos(id)
);
`

/**
 * Internal tables that let a session rewind its todo list with the rest of the
 * conversation. `__opencode_todo_history` stores the todo state after each
 * mutating message, and `__opencode_todo_meta` stores the baseline state from
 * before the first tracked mutation.
 */
export const TODO_HISTORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS __opencode_todo_history (
    message_id TEXT PRIMARY KEY,
    snapshot TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS __opencode_todo_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS __opencode_todo_prompt_reminders (
    message_id TEXT PRIMARY KEY,
    reminder TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
);
`

export function ensureTodoSchema(db: SqlDatabase): void {
  db.exec(TODO_SCHEMA)
  db.exec(TODO_HISTORY_SCHEMA)
}

/**
 * Resolves where per-session todo databases live.
 * Priority: plugin option `dataDir` → OPENCODE_TODO_DATA_DIR / OPENCODE_TODO_DIR → XDG data dir.
 */
export function resolveTodoDataDir(
  options?: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): string {
  const fromOptions = typeof options?.dataDir === "string" ? options.dataDir.trim() : ""
  const fromEnv = (env.OPENCODE_TODO_DATA_DIR || env.OPENCODE_TODO_DIR || "").trim()
  if (fromOptions) return path.resolve(fromOptions)
  if (fromEnv) return path.resolve(fromEnv)
  const base = env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode", "opencode-todo")
}

export function sanitizeSessionID(sessionID: string): string {
  const cleaned = sessionID.replace(/[^A-Za-z0-9_-]/g, "_")
  return cleaned.length > 0 ? cleaned.slice(0, 180) : "default"
}

export function sessionDatabasePath(dataDir: string, sessionID: string): string {
  return path.join(path.resolve(dataDir), "sessions", `${sanitizeSessionID(sessionID)}.db`)
}

/**
 * Owns one SQLite database per OpenCode session, mirroring Copilot CLI's
 * `~/.copilot/session-state/<session-id>/session.db` todo tables.
 */
export class SessionDatabaseManager {
  readonly dataDir: string

  private readonly connections = new Map<string, SqlDatabase>()

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir)
  }

  pathFor(sessionID: string): string {
    return sessionDatabasePath(this.dataDir, sessionID)
  }

  async get(sessionID: string): Promise<SqlDatabase> {
    const cached = this.connections.get(sessionID)
    if (cached) return cached

    const file = this.pathFor(sessionID)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const db = new Database(file) as unknown as SqlDatabase
    try {
      db.exec("PRAGMA foreign_keys = ON")
      db.exec("PRAGMA busy_timeout = 5000")
      ensureTodoSchema(db)
    } catch (error) {
      db.close()
      throw error
    }
    this.connections.set(sessionID, db)
    return db
  }

  close(sessionID: string): void {
    const db = this.connections.get(sessionID)
    if (!db) return
    this.connections.delete(sessionID)
    try {
      db.close()
    } catch {
      // closing a already-closed or broken handle must not fail cleanup
    }
  }

  closeAll(): void {
    for (const sessionID of [...this.connections.keys()]) this.close(sessionID)
  }

  /**
   * Copies a session database when OpenCode forks a session, preserving todos
   * and dependencies (Copilot: "Forked sessions keep SQL todo lists and dependencies").
   */
  copy(sourceSessionID: string, targetSessionID: string): boolean {
    const source = this.pathFor(sourceSessionID)
    const target = this.pathFor(targetSessionID)
    if (source === target || !fs.existsSync(source)) return false

    this.close(targetSessionID)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const temp = `${target}.${process.pid}.copying`
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${temp}${suffix}`, { force: true })
      fs.rmSync(`${target}${suffix}`, { force: true })
    }
    fs.copyFileSync(source, temp)
    for (const suffix of ["-wal", "-shm"]) {
      const sourceSidecar = `${source}${suffix}`
      if (fs.existsSync(sourceSidecar)) fs.copyFileSync(sourceSidecar, `${temp}${suffix}`)
    }
    fs.renameSync(temp, target)
    // SQLite sidecar names must match the destination filename.
    for (const suffix of ["-wal", "-shm"]) {
      const tempSidecar = `${temp}${suffix}`
      if (fs.existsSync(tempSidecar)) fs.renameSync(tempSidecar, `${target}${suffix}`)
    }
    return true
  }

  remove(sessionID: string): void {
    this.close(sessionID)
    const file = this.pathFor(sessionID)
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.rmSync(`${file}${suffix}`, { force: true })
      } catch {
        // best effort cleanup
      }
    }
  }
}
