import type { SqlDatabase } from "./database.ts"
import { TODO_EVENT_TITLES, type Todo, type TodoChangeEvent, type TodoDependency, type TodoSnapshot } from "./protocol.ts"
import { TodoService, makeEvent } from "./todo-service.ts"

const ROW_KEYWORDS = new Set(["SELECT", "WITH", "EXPLAIN", "PRAGMA", "VALUES"])

/**
 * Splits a SQL script into statements on top-level semicolons, respecting
 * SQLite string literals, quoted identifiers, and comments. Comments are
 * replaced with spaces so line offsets in the remaining SQL are preserved.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = []
  let current = ""
  let quote: "'" | '"' | "`" | "]" | undefined
  let lineComment = false
  let blockComment = false

  const push = () => {
    const statement = current.trim()
    if (statement.length > 0) statements.push(statement)
    current = ""
  }

  for (let index = 0; index < sql.length; index++) {
    const char = sql[index]
    const next = sql[index + 1]

    if (lineComment) {
      if (char === "\n" || char === "\r") {
        lineComment = false
        current += char
      } else {
        current += " "
      }
      continue
    }

    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false
        current += "  "
        index++
      } else {
        current += char === "\n" || char === "\r" ? char : " "
      }
      continue
    }

    if (quote) {
      current += char
      if (quote === "]") {
        if (char === "]") quote = undefined
      } else if (quote === "'" || quote === '"' || quote === "`") {
        if (char === quote) {
          if (next === quote) {
            current += next
            index++
          } else {
            quote = undefined
          }
        }
      }
      continue
    }

    if (char === "-" && next === "-") {
      lineComment = true
      current += "  "
      index++
      continue
    }
    if (char === "/" && next === "*") {
      blockComment = true
      current += "  "
      index++
      continue
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char
      current += char
      continue
    }
    if (char === "[") {
      quote = "]"
      current += char
      continue
    }
    if (char === ";") {
      push()
      continue
    }
    current += char
  }

  push()
  return statements
}

export function firstSqlKeyword(statement: string): string {
  const match = /^\s*([A-Za-z]+)/.exec(statement)
  return match ? match[1].toUpperCase() : ""
}

export function touchesTodoTables(sql: string): boolean {
  return /\b(todos|todo_deps)\b/i.test(sql)
}

export function hasWriteStatement(sql: string): boolean {
  return /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b/i.test(sql)
}

function returnsRows(statement: string): boolean {
  const keyword = firstSqlKeyword(statement)
  if (ROW_KEYWORDS.has(keyword)) return true
  if (/\bRETURNING\b/i.test(statement)) return true
  return false
}

function toJsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value)
  if (Array.isArray(value)) return value.map(toJsonSafe)
  if (value && typeof value === "object") {
    const entry = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(entry)) result[key] = toJsonSafe(entry[key])
    return result
  }
  return value
}

export interface SqlStatementResult {
  rows?: unknown[]
  changes?: number
  lastInsertRowid?: number
}

export interface SqlExecutionResult {
  query: string
  statements: string[]
  results: SqlStatementResult[]
  rows: unknown[]
  hasRows: boolean
  event?: TodoChangeEvent
  snapshot: TodoSnapshot
}

function keyForDependency(dependency: TodoDependency): string {
  return `${dependency.todoId}\u0000${dependency.dependsOn}`
}

/**
 * Mirrors Copilot's timeline classification: todo writes produce entries such as
 * "Todo added", "Todo started", "Todo completed", "Todo blocked", and
 * "Todo dependency"; read-only queries do not produce an entry.
 */
export function diffTodoSnapshots(
  before: TodoSnapshot,
  after: TodoSnapshot,
  query = "",
): TodoChangeEvent | undefined {
  const previous = new Map(before.todos.map((todo) => [todo.id, todo]))
  const current = new Map(after.todos.map((todo) => [todo.id, todo]))

  const added: Todo[] = after.todos.filter((todo) => !previous.has(todo.id))
  const removed: Todo[] = before.todos.filter((todo) => !current.has(todo.id))
  const changed: Array<{ before: Todo; after: Todo }> = []
  for (const todo of after.todos) {
    const old = previous.get(todo.id)
    if (!old) continue
    if (
      old.title !== todo.title ||
      old.description !== todo.description ||
      old.status !== todo.status
    ) {
      changed.push({ before: old, after: todo })
    }
  }

  const previousDeps = new Set(before.dependencies.map(keyForDependency))
  const currentDeps = new Set(after.dependencies.map(keyForDependency))
  const addedDeps = after.dependencies.filter((dep) => !previousDeps.has(keyForDependency(dep)))
  const removedDeps = before.dependencies.filter((dep) => !currentDeps.has(keyForDependency(dep)))

  if (
    added.length === 0 &&
    removed.length === 0 &&
    changed.length === 0 &&
    addedDeps.length === 0 &&
    removedDeps.length === 0
  ) {
    if (touchesTodoTables(query) && hasWriteStatement(query)) {
      const firstTodo = after.todos[0] ?? before.todos[0]
      return makeEvent("updated", firstTodo?.title ?? "")
    }
    return undefined
  }

  if (added.length > 0) {
    const dependencyText =
      addedDeps.length > 0
        ? `, ${addedDeps.length} ${addedDeps.length === 1 ? "dependency" : "dependencies"}`
        : ""
    const details =
      added.length === 1 && addedDeps.length === 0
        ? added[0].title
        : `${added.length} ${added.length === 1 ? "item" : "items"}${dependencyText}`
    const items =
      added.length > 1 || addedDeps.length > 0
        ? [
            ...added.map((todo) => todo.title),
            ...addedDeps.map((dep) => `Dependency: ${dep.todoId} → ${dep.dependsOn}`),
          ]
        : []
    return makeEvent("add", details, items)
  }

  if (addedDeps.length > 0) {
    const details =
      addedDeps.length === 1
        ? `${addedDeps[0].todoId} → ${addedDeps[0].dependsOn}`
        : `${addedDeps.length} links added`
    return makeEvent(
      "dependency added",
      details,
      addedDeps.length > 1 ? addedDeps.map((dep) => `${dep.todoId} → ${dep.dependsOn}`) : [],
    )
  }

  if (changed.length > 0) {
    const primary = changed.find((entry) => entry.before.status !== entry.after.status) ?? changed[0]
    const type =
      primary.before.status === primary.after.status
        ? "updated"
        : primary.after.status === "in_progress"
          ? "start"
          : primary.after.status === "done"
            ? "done"
            : primary.after.status === "blocked"
              ? "blocked"
              : "updated"
    const items = changed.length > 1 ? changed.map((entry) => entry.after.title) : []
    return makeEvent(type, primary.after.title, items)
  }

  if (removed.length > 0) {
    if (after.todos.length === 0 && before.todos.length > 0) {
      return makeEvent("cleared", before.todos.length === 1 ? "1 item" : `${before.todos.length} items`)
    }
    return makeEvent("removed", removed.length === 1 ? removed[0].title : `${removed.length} items`)
  }

  if (removedDeps.length > 0) {
    const dep = removedDeps[0]
    return makeEvent("updated", `${dep.todoId} no longer depends on ${dep.dependsOn}`)
  }

  return undefined
}

export async function executeSessionSql(
  db: SqlDatabase,
  service: TodoService,
  sessionID: string,
  query: string,
): Promise<SqlExecutionResult> {
  const trimmed = typeof query === "string" ? query.trim() : ""
  if (!trimmed) throw new Error("Empty query provided.")

  const statements = splitSqlStatements(trimmed)
  if (statements.length === 0) throw new Error("Empty query provided.")

  const before = await service.getSnapshot(sessionID)
  const results: SqlStatementResult[] = []
  let rows: unknown[] = []
  let hasRows = false

  for (const statement of statements) {
    try {
      const prepared = db.prepare(statement)
      if (returnsRows(statement)) {
        const statementRows = toJsonSafe(prepared.all()) as unknown[]
        results.push({ rows: statementRows })
        rows = statementRows
        hasRows = true
      } else {
        const run = prepared.run()
        results.push({
          changes: typeof run.changes === "bigint" ? Number(run.changes) : run.changes,
          lastInsertRowid:
            typeof run.lastInsertRowid === "bigint" ? Number(run.lastInsertRowid) : run.lastInsertRowid,
        })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`SQL Error: ${message}`)
    }
  }

  const after = await service.getSnapshot(sessionID)
  const event = diffTodoSnapshots(before, after, trimmed)
  return {
    query: trimmed,
    statements,
    results,
    rows,
    hasRows,
    event,
    snapshot: after,
  }
}

export function formatSqlResult(result: SqlExecutionResult): string {
  const payload = result.hasRows ? result.rows : result.results
  const json = JSON.stringify(payload, null, 2) ?? "null"
  if (result.event && !result.event.hidden) {
    const title = result.event.details
      ? `${TODO_EVENT_TITLES[result.event.type]}: ${result.event.details}`
      : TODO_EVENT_TITLES[result.event.type]
    return `${title}\n${json}`
  }
  return json
}
