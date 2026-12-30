import { SessionDatabaseManager, ensureTodoSchema, type SqlDatabase } from "./database.ts"
import { parseTodoMarkdown } from "./markdown.ts"
import {
  TODO_EVENT_TITLES,
  formatProgress,
  formatTodoLine,
  isTodoStatus,
  type Todo,
  type TodoChangeEvent,
  type TodoChangedPayload,
  type TodoDependency,
  type TodoEventType,
  type TodoSnapshot,
  type TodoStatus,
  type TodoSummary,
} from "./protocol.ts"

export interface AddTodoInput {
  id: string
  title: string
  description?: string
  status?: TodoStatus
  dependsOn?: string[]
}

export interface UpdateTodoInput {
  id: string
  title?: string
  description?: string
  status?: TodoStatus
  dependsOn?: string[]
}

export interface TodoServiceOptions {
  onChanged?: (payload: TodoChangedPayload) => void | Promise<void>
}

export interface MutationResult {
  snapshot: TodoSnapshot
  event: TodoChangeEvent
}

interface RawTodoRow {
  id: string
  title: string
  description: string | null
  status: string
  createdAt: string | null
  updatedAt: string | null
}

interface RawDependencyRow {
  todoId: string
  dependsOn: string
}

interface StoredTodoState {
  todos: Todo[]
  dependencies: TodoDependency[]
}

const HISTORY_TABLE = "__opencode_todo_history"
const META_TABLE = "__opencode_todo_meta"
const PROMPT_REMINDERS_TABLE = "__opencode_todo_prompt_reminders"
const BASELINE_KEY = "baseline"
const PRE_REVERT_KEY = "pre_revert"

function parseStoredState(value: string): StoredTodoState {
  try {
    const parsed = JSON.parse(value) as Partial<StoredTodoState>
    const todos = Array.isArray(parsed.todos)
      ? parsed.todos
          .filter((todo): todo is Todo => Boolean(todo) && typeof todo === "object")
          .map((todo) => ({
            id: String(todo.id),
            title: String(todo.title),
            description: typeof todo.description === "string" ? todo.description : "",
            status: isTodoStatus(todo.status) ? todo.status : "pending",
            createdAt: typeof todo.createdAt === "string" ? todo.createdAt : "",
            updatedAt: typeof todo.updatedAt === "string" ? todo.updatedAt : "",
          }))
      : []
    const dependencies = Array.isArray(parsed.dependencies)
      ? parsed.dependencies
          .filter((dep): dep is TodoDependency => Boolean(dep) && typeof dep === "object")
          .map((dep) => ({
            todoId: String(dep.todoId),
            dependsOn: String(dep.dependsOn),
          }))
      : []
    return { todos, dependencies }
  } catch {
    return { todos: [], dependencies: [] }
  }
}

const numberValue = (value: number | bigint): number => (typeof value === "bigint" ? Number(value) : value)

function isMissingTable(error: unknown): boolean {
  return /no such table/i.test(error instanceof Error ? error.message : String(error))
}

function normalizeTodo(row: RawTodoRow): Todo {
  return {
    id: String(row.id),
    title: String(row.title),
    description: typeof row.description === "string" ? row.description : "",
    status: isTodoStatus(row.status) ? row.status : "pending",
    createdAt: typeof row.createdAt === "string" ? row.createdAt : "",
    updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : "",
  }
}

export function makeEvent(
  type: TodoEventType,
  details = "",
  items: string[] = [],
  hidden = false,
): TodoChangeEvent {
  return {
    type,
    title: TODO_EVENT_TITLES[type],
    details,
    items,
    hidden,
  }
}

function summarize(todos: readonly Todo[], blockedBy: Record<string, string[]>): TodoSnapshot["summary"] {
  let pending = 0
  let inProgress = 0
  let done = 0
  let blocked = 0
  let ready = 0
  let waiting = 0
  const inProgressTitles: string[] = []

  for (const todo of todos) {
    switch (todo.status) {
      case "pending": {
        pending++
        if ((blockedBy[todo.id]?.length ?? 0) > 0) waiting++
        else ready++
        break
      }
      case "in_progress": {
        inProgress++
        inProgressTitles.push(todo.title)
        break
      }
      case "done":
        done++
        break
      case "blocked":
        blocked++
        break
    }
  }

  return {
    total: todos.length,
    pending,
    inProgress,
    done,
    blocked,
    ready,
    waiting,
    inProgressTitles,
  }
}

/** Returns a cycle path such as ["a", "b", "a"] when the dependency graph has a cycle. */
export function findDependencyCycle(dependencies: readonly TodoDependency[]): string[] | undefined {
  const graph = new Map<string, string[]>()
  for (const dep of dependencies) {
    const list = graph.get(dep.todoId) ?? []
    list.push(dep.dependsOn)
    graph.set(dep.todoId, list)
  }

  const state = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []

  const visit = (id: string): string[] | undefined => {
    const current = state.get(id) ?? 0
    if (current === 1) {
      const start = stack.indexOf(id)
      return [...stack.slice(start), id]
    }
    if (current === 2) return undefined
    state.set(id, 1)
    stack.push(id)
    for (const next of graph.get(id) ?? []) {
      const cycle = visit(next)
      if (cycle) return cycle
    }
    stack.pop()
    state.set(id, 2)
    return undefined
  }

  for (const id of graph.keys()) {
    const cycle = visit(id)
    if (cycle) return cycle
  }
  return undefined
}

export class TodoService {
  readonly manager: SessionDatabaseManager
  private readonly onChanged: TodoServiceOptions["onChanged"]

  constructor(manager: SessionDatabaseManager, options: TodoServiceOptions = {}) {
    this.manager = manager
    this.onChanged = options.onChanged
  }

  private async database(sessionID: string): Promise<SqlDatabase> {
    return this.manager.get(sessionID)
  }

  private readTodos(db: SqlDatabase): Todo[] {
    const select =
      "SELECT id, title, description, status, created_at AS createdAt, updated_at AS updatedAt FROM todos"
    let rows: unknown[]
    try {
      rows = db.prepare(`${select} ORDER BY created_at, rowid`).all()
    } catch (error) {
      if (isMissingTable(error)) {
        ensureTodoSchema(db)
        rows = db.prepare(`${select} ORDER BY created_at, rowid`).all()
      } else {
        // WITHOUT ROWID tables (or a modified schema) cannot use rowid; Copilot falls back to id.
        rows = db.prepare(`${select} ORDER BY created_at, id`).all()
      }
    }
    return (rows as RawTodoRow[]).map(normalizeTodo)
  }

  private readDependencies(db: SqlDatabase): TodoDependency[] {
    let rows: unknown[]
    try {
      rows = db
        .prepare("SELECT todo_id AS todoId, depends_on AS dependsOn FROM todo_deps ORDER BY todo_id, depends_on")
        .all()
    } catch (error) {
      if (!isMissingTable(error)) throw error
      ensureTodoSchema(db)
      rows = db
        .prepare("SELECT todo_id AS todoId, depends_on AS dependsOn FROM todo_deps ORDER BY todo_id, depends_on")
        .all()
    }
    return (rows as RawDependencyRow[]).map((row) => ({
      todoId: String(row.todoId),
      dependsOn: String(row.dependsOn),
    }))
  }

  private buildSnapshot(sessionID: string, todos: Todo[], dependencies: TodoDependency[]): TodoSnapshot {
    const done = new Set(todos.filter((todo) => todo.status === "done").map((todo) => todo.id))
    const blockedBy: Record<string, string[]> = {}
    for (const todo of todos) blockedBy[todo.id] = []
    for (const dep of dependencies) {
      if (!blockedBy[dep.todoId]) blockedBy[dep.todoId] = []
      if (!done.has(dep.dependsOn)) blockedBy[dep.todoId].push(dep.dependsOn)
    }
    const ready = todos
      .filter((todo) => todo.status === "pending" && blockedBy[todo.id].length === 0)
      .map((todo) => todo.id)
    const summary: TodoSummary = summarize(todos, blockedBy)
    const latest = todos.reduce((max, todo) => {
      const stamp = todo.updatedAt || todo.createdAt
      return stamp > max ? stamp : max
    }, "")
    return {
      sessionID,
      todos,
      dependencies,
      ready,
      blockedBy,
      summary,
      updatedAt: latest || new Date().toISOString(),
    }
  }

  async getSnapshot(sessionID: string): Promise<TodoSnapshot> {
    const db = await this.database(sessionID)
    const todos = this.readTodos(db)
    const dependencies = this.readDependencies(db)
    return this.buildSnapshot(sessionID, todos, dependencies)
  }

  async getTodo(sessionID: string, id: string): Promise<Todo | undefined> {
    const snapshot = await this.getSnapshot(sessionID)
    return snapshot.todos.find((todo) => todo.id === id)
  }

  async notify(sessionID: string, snapshot: TodoSnapshot, event: TodoChangeEvent): Promise<void> {
    if (!this.onChanged) return
    try {
      await this.onChanged({ sessionID, snapshot, event })
    } catch (error) {
      console.error("[opencode-todo] failed to publish change", error)
    }
  }

  private storedState(snapshot: TodoSnapshot): StoredTodoState {
    return { todos: snapshot.todos, dependencies: snapshot.dependencies }
  }

  private readMeta(db: SqlDatabase, key: string): string | undefined {
    const rows = db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`).all(key) as Array<{ value: string }>
    return rows[0]?.value
  }

  private writeMeta(db: SqlDatabase, key: string, value: string): void {
    db.prepare(`INSERT OR REPLACE INTO ${META_TABLE} (key, value) VALUES (?, ?)`).run(key, value)
  }

  private deleteMeta(db: SqlDatabase, key: string): void {
    db.prepare(`DELETE FROM ${META_TABLE} WHERE key = ?`).run(key)
  }

  /**
   * Records the `<todo_status>` reminder that belongs to the user prompt
   * `messageID`. The reminder is attached to the request copy of that message
   * by the context hook, so the stored and displayed prompt stays unchanged
   * while later requests keep the same cached prefix for older messages.
   */
  async recordPromptReminder(
    sessionID: string,
    messageID: string | undefined,
    reminder: string | undefined,
  ): Promise<void> {
    const id = typeof messageID === "string" ? messageID.trim() : ""
    const text = typeof reminder === "string" ? reminder : ""
    if (!id || !text) return
    const db = await this.database(sessionID)
    ensureTodoSchema(db)
    db.prepare(
      `INSERT OR REPLACE INTO ${PROMPT_REMINDERS_TABLE} (message_id, reminder, created_at)
       VALUES (?, ?, datetime('now'))`,
    ).run(id, text)
  }

  /**
   * Returns the recorded prompt reminders for a session, keyed by user message ID.
   */
  async getPromptReminders(sessionID: string): Promise<Map<string, string>> {
    const db = await this.database(sessionID)
    ensureTodoSchema(db)
    const rows = db
      .prepare(`SELECT message_id AS messageID, reminder FROM ${PROMPT_REMINDERS_TABLE}`)
      .all() as Array<{ messageID: string; reminder: string }>
    return new Map(rows.map((row) => [String(row.messageID), String(row.reminder)]))
  }

  /**
   * Records the state from before this session's first tracked todo mutation.
   * Rewinding before every recorded message restores this baseline.
   */
  async ensureBaseline(sessionID: string, snapshot?: TodoSnapshot): Promise<void> {
    const db = await this.database(sessionID)
    ensureTodoSchema(db)
    if (this.readMeta(db, BASELINE_KEY) !== undefined) return
    const current = snapshot ?? (await this.getSnapshot(sessionID))
    this.writeMeta(db, BASELINE_KEY, JSON.stringify(this.storedState(current)))
  }

  /**
   * Records the todo state after a mutation made during `messageID`.
   * Rewinding to a message ID restores the latest state recorded before it.
   */
  async recordHistory(
    sessionID: string,
    messageID: string | undefined,
    snapshot?: TodoSnapshot,
  ): Promise<void> {
    const id = typeof messageID === "string" ? messageID.trim() : ""
    if (!id) return
    const db = await this.database(sessionID)
    ensureTodoSchema(db)
    const current = snapshot ?? (await this.getSnapshot(sessionID))
    db.prepare(
      `INSERT OR REPLACE INTO ${HISTORY_TABLE} (message_id, snapshot, created_at)
       VALUES (?, ?, datetime('now'))`,
    ).run(id, JSON.stringify(this.storedState(current)))
  }

  /**
   * Restores the todo list and dependencies to the state before `messageID`,
   * pruning history at and after that message. Called when OpenCode commits a
   * session revert (rewind).
   */
  private resolveRestoredState(
    db: SqlDatabase,
    messageID: string,
  ): { state: StoredTodoState; found: boolean } {
    const baseline = this.readMeta(db, BASELINE_KEY)
    const historyRows = db
      .prepare(`SELECT message_id AS messageId, snapshot FROM ${HISTORY_TABLE} ORDER BY message_id`)
      .all() as Array<{ messageId: string; snapshot: string }>

    if (baseline === undefined && historyRows.length === 0) {
      return { state: { todos: [], dependencies: [] }, found: false }
    }

    let state: StoredTodoState =
      baseline !== undefined ? parseStoredState(baseline) : { todos: [], dependencies: [] }
    for (const row of historyRows) {
      if (String(row.messageId) < messageID) state = parseStoredState(row.snapshot)
      else break
    }
    return { state, found: true }
  }

  private applyState(db: SqlDatabase, state: StoredTodoState): void {
    db.prepare("DELETE FROM todo_deps").run()
    db.prepare("DELETE FROM todos").run()
    for (const todo of state.todos) {
      db.prepare(
        `INSERT INTO todos (id, title, description, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, COALESCE(NULLIF(?, ''), datetime('now')), COALESCE(NULLIF(?, ''), datetime('now')))`,
      ).run(todo.id, todo.title, todo.description, todo.status, todo.createdAt, todo.updatedAt)
    }
    const restoredIds = new Set(state.todos.map((todo) => todo.id))
    for (const dep of state.dependencies) {
      if (!restoredIds.has(dep.todoId) || !restoredIds.has(dep.dependsOn)) continue
      db.prepare("INSERT OR IGNORE INTO todo_deps (todo_id, depends_on) VALUES (?, ?)").run(
        dep.todoId,
        dep.dependsOn,
      )
    }
  }

  private stateDetails(state: StoredTodoState): string {
    return state.todos.length === 0
      ? "cleared"
      : state.todos.length === 1
        ? state.todos[0].title
        : `${state.todos.length} items`
  }

  /**
   * Previews a rewind when OpenCode stages a revert (`/undo`). Saves the current
   * state for a redo (`/redo` clears the staged revert) and does not prune history
   * yet; commit does that.
   */
  async stageRewind(sessionID: string, messageID: string): Promise<MutationResult | undefined> {
    const to = String(messageID ?? "").trim()
    if (!to) return undefined

    const db = await this.database(sessionID)
    ensureTodoSchema(db)
    const { state: restored, found } = this.resolveRestoredState(db, to)
    if (!found) return undefined

    const before = await this.getSnapshot(sessionID)
    this.transaction(db, () => {
      if (this.readMeta(db, PRE_REVERT_KEY) === undefined) {
        this.writeMeta(db, PRE_REVERT_KEY, JSON.stringify(this.storedState(before)))
      }
      this.applyState(db, restored)
    })

    return this.finishMutation(sessionID, makeEvent("rewind", this.stateDetails(restored)))
  }

  /**
   * Restores the state saved when a revert was staged, for OpenCode's redo
   * (`session.revert.clear`).
   */
  async clearRewind(sessionID: string): Promise<MutationResult | undefined> {
    const db = await this.database(sessionID)
    ensureTodoSchema(db)
    const saved = this.readMeta(db, PRE_REVERT_KEY)
    if (saved === undefined) return undefined

    const restored = parseStoredState(saved)
    this.transaction(db, () => {
      this.applyState(db, restored)
      this.deleteMeta(db, PRE_REVERT_KEY)
    })

    return this.finishMutation(sessionID, makeEvent("redo", this.stateDetails(restored)))
  }

  /**
   * Restores the todo list and dependencies to the state before `messageID`,
   * pruning history at and after that message. Called when OpenCode commits a
   * session revert (rewind).
   */
  async rewindToMessage(sessionID: string, messageID: string): Promise<MutationResult | undefined> {
    const to = String(messageID ?? "").trim()
    if (!to) return undefined

    const db = await this.database(sessionID)
    ensureTodoSchema(db)
    const { state: restored, found } = this.resolveRestoredState(db, to)
    if (!found) return undefined

    this.transaction(db, () => {
      this.applyState(db, restored)
      db.prepare(`DELETE FROM ${HISTORY_TABLE} WHERE message_id >= ?`).run(to)
      db.prepare(`DELETE FROM ${PROMPT_REMINDERS_TABLE} WHERE message_id >= ?`).run(to)
      this.deleteMeta(db, PRE_REVERT_KEY)
    })

    return this.finishMutation(sessionID, makeEvent("rewind", this.stateDetails(restored)))
  }

  private async finishMutation(
    sessionID: string,
    event: TodoChangeEvent,
  ): Promise<MutationResult> {
    const snapshot = await this.getSnapshot(sessionID)
    await this.notify(sessionID, snapshot, event)
    return { snapshot, event }
  }

  private transaction<T>(db: SqlDatabase, fn: () => T): T {
    db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      db.exec("COMMIT")
      return result
    } catch (error) {
      try {
        db.exec("ROLLBACK")
      } catch {
        // transaction may already be rolled back by SQLite
      }
      throw error
    }
  }

  private assertTodoExists(db: SqlDatabase, id: string): void {
    const rows = db.prepare("SELECT 1 AS present FROM todos WHERE id = ?").all(id)
    if (rows.length === 0) throw new Error(`Todo not found: ${id}`)
  }

  private insertDependencies(db: SqlDatabase, todoId: string, dependsOn: readonly string[]): string[] {
    const inserted: string[] = []
    for (const raw of dependsOn) {
      const target = String(raw ?? "").trim()
      if (!target) continue
      if (target === todoId) throw new Error(`A todo cannot depend on itself: ${todoId}`)
      this.assertTodoExists(db, target)
      const result = db
        .prepare("INSERT OR IGNORE INTO todo_deps (todo_id, depends_on) VALUES (?, ?)")
        .run(todoId, target)
      if (numberValue(result.changes) > 0) inserted.push(`${todoId} → ${target}`)
    }
    return inserted
  }

  private assertAcyclic(db: SqlDatabase): void {
    const dependencies = this.readDependencies(db)
    const cycle = findDependencyCycle(dependencies)
    if (cycle) throw new Error(`Todo dependency cycle detected: ${cycle.join(" → ")}`)
  }

  private validateStatus(status: unknown): TodoStatus | undefined {
    if (status === undefined) return undefined
    if (!isTodoStatus(status)) {
      throw new Error(`Invalid todo status: ${String(status)} (expected one of pending, in_progress, done, blocked)`)
    }
    return status
  }

  async addTodos(sessionID: string, inputs: readonly AddTodoInput[]): Promise<MutationResult> {
    const items = inputs.map((item, index) => {
      const id = String(item.id ?? "").trim()
      const title = String(item.title ?? "").trim()
      if (!id) throw new Error(`Todo at index ${index} is missing an id`)
      if (!title) throw new Error(`Todo "${id}" is missing a title`)
      const status = this.validateStatus(item.status) ?? "pending"
      const description = typeof item.description === "string" ? item.description : ""
      const dependsOn = (item.dependsOn ?? []).map((value) => String(value).trim()).filter(Boolean)
      return { id, title, description, status, dependsOn }
    })
    if (items.length === 0) throw new Error("No todo items provided")

    const db = await this.database(sessionID)
    const addedDeps = this.transaction(db, () => {
      for (const item of items) {
        const existing = db.prepare("SELECT 1 AS present FROM todos WHERE id = ?").all(item.id)
        if (existing.length > 0) throw new Error(`Todo with id "${item.id}" already exists`)
      }
      for (const item of items) {
        db.prepare(
          `INSERT INTO todos (id, title, description, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
        ).run(item.id, item.title, item.description, item.status)
      }
      const deps: string[] = []
      for (const item of items) deps.push(...this.insertDependencies(db, item.id, item.dependsOn))
      this.assertAcyclic(db)
      return deps
    })

    const dependencyText =
      addedDeps.length > 0
        ? `, ${addedDeps.length} ${addedDeps.length === 1 ? "dependency" : "dependencies"}`
        : ""
    const details =
      items.length === 1 && addedDeps.length === 0
        ? items[0].title
        : `${items.length} ${items.length === 1 ? "item" : "items"}${dependencyText}`
    const event = makeEvent(
      "add",
      details,
      items.length === 1 && addedDeps.length === 0
        ? []
        : [...items.map((item) => item.title), ...addedDeps.map((dep) => `Dependency: ${dep}`)],
    )
    return this.finishMutation(sessionID, event)
  }

  async updateTodo(sessionID: string, input: UpdateTodoInput): Promise<MutationResult> {
    const id = String(input.id ?? "").trim()
    if (!id) throw new Error("Todo id is required")

    const db = await this.database(sessionID)
    const previous = this.transaction(db, () => {
      const rows = db
        .prepare(
          "SELECT id, title, description, status, created_at AS createdAt, updated_at AS updatedAt FROM todos WHERE id = ?",
        )
        .all(id)
      if (rows.length === 0) throw new Error(`Todo not found: ${id}`)
      return normalizeTodo(rows[0] as RawTodoRow)
    })

    const nextStatus = this.validateStatus(input.status) ?? previous.status
    const nextTitle = input.title !== undefined ? String(input.title).trim() : previous.title
    if (!nextTitle) throw new Error(`Todo "${id}" cannot have an empty title`)
    const nextDescription = input.description !== undefined ? String(input.description) : previous.description

    this.transaction(db, () => {
      db.prepare(
        `UPDATE todos
         SET title = ?, description = ?, status = ?, updated_at = datetime('now')
         WHERE id = ?`,
      ).run(nextTitle, nextDescription, nextStatus, id)
      if (input.dependsOn !== undefined) {
        db.prepare("DELETE FROM todo_deps WHERE todo_id = ?").run(id)
        this.insertDependencies(db, id, input.dependsOn)
        this.assertAcyclic(db)
      }
    })

    const changedStatus = nextStatus !== previous.status
    const type: TodoEventType = !changedStatus
      ? "updated"
      : nextStatus === "in_progress"
        ? "start"
        : nextStatus === "done"
          ? "done"
          : nextStatus === "blocked"
            ? "blocked"
            : "updated"
    const event = makeEvent(type, nextTitle)
    return this.finishMutation(sessionID, event)
  }

  async setStatus(sessionID: string, id: string, status: TodoStatus): Promise<MutationResult> {
    return this.updateTodo(sessionID, { id, status })
  }

  async removeTodo(sessionID: string, id: string): Promise<MutationResult> {
    const db = await this.database(sessionID)
    const title = this.transaction(db, () => {
      const rows = db.prepare("SELECT title FROM todos WHERE id = ?").all(id)
      if (rows.length === 0) throw new Error(`Todo not found: ${id}`)
      const title = String((rows[0] as { title: string }).title)
      db.prepare("DELETE FROM todo_deps WHERE todo_id = ? OR depends_on = ?").run(id, id)
      db.prepare("DELETE FROM todos WHERE id = ?").run(id)
      return title
    })
    return this.finishMutation(sessionID, makeEvent("removed", title))
  }

  async addDependency(sessionID: string, todoId: string, dependsOn: string): Promise<MutationResult> {
    const from = String(todoId ?? "").trim()
    const to = String(dependsOn ?? "").trim()
    if (!from || !to) throw new Error("Both todoId and dependsOnId are required")
    if (from === to) throw new Error(`A todo cannot depend on itself: ${from}`)

    const db = await this.database(sessionID)
    this.transaction(db, () => {
      this.assertTodoExists(db, from)
      this.assertTodoExists(db, to)
      this.insertDependencies(db, from, [to])
      this.assertAcyclic(db)
    })
    return this.finishMutation(sessionID, makeEvent("dependency added", `${from} → ${to}`))
  }

  async removeDependency(sessionID: string, todoId: string, dependsOn: string): Promise<MutationResult> {
    const from = String(todoId ?? "").trim()
    const to = String(dependsOn ?? "").trim()
    if (!from || !to) throw new Error("Both todoId and dependsOnId are required")
    const db = await this.database(sessionID)
    this.transaction(db, () => {
      db.prepare("DELETE FROM todo_deps WHERE todo_id = ? AND depends_on = ?").run(from, to)
    })
    return this.finishMutation(sessionID, makeEvent("updated", `${from} no longer depends on ${to}`))
  }

  async clearTodos(sessionID: string): Promise<MutationResult> {
    const db = await this.database(sessionID)
    const previousCount = this.readTodos(db).length
    this.transaction(db, () => {
      db.prepare("DELETE FROM todo_deps").run()
      db.prepare("DELETE FROM todos").run()
    })
    return this.finishMutation(
      sessionID,
      makeEvent("cleared", previousCount === 1 ? "1 item" : `${previousCount} items`),
    )
  }

  /**
   * Replaces the session todo list from Copilot's `update_todo` markdown checklist.
   * Returns the parsed items (empty when the markdown contains no checklist items).
   */
  async replaceFromMarkdown(
    sessionID: string,
    markdown: string,
  ): Promise<{ snapshot: TodoSnapshot; event?: TodoChangeEvent; items: ReturnType<typeof parseTodoMarkdown> }> {
    const items = parseTodoMarkdown(markdown)
    const db = await this.database(sessionID)
    if (items.length === 0) {
      return { snapshot: await this.getSnapshot(sessionID), items }
    }

    const previous = this.readTodos(db).length
    this.transaction(db, () => {
      db.prepare("DELETE FROM todo_deps").run()
      db.prepare("DELETE FROM todos").run()
      for (const item of items) {
        db.prepare(
          `INSERT INTO todos (id, title, description, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
        ).run(item.id, item.title, item.description, item.status)
      }
    })

    const event = makeEvent(
      previous === 0 ? "add" : "updated",
      items.length === 1 ? items[0].title : `${items.length} items`,
    )
    const result = await this.finishMutation(sessionID, event)
    return { snapshot: result.snapshot, event, items }
  }

  async readyTodos(sessionID: string): Promise<Todo[]> {
    const snapshot = await this.getSnapshot(sessionID)
    const ready = new Set(snapshot.ready)
    return snapshot.todos.filter((todo) => ready.has(todo.id))
  }

  formatList(snapshot: TodoSnapshot): string {
    if (snapshot.todos.length === 0) return "No todos."
    const lines = [`Todos (${formatProgress(snapshot)}):`]
    for (const todo of snapshot.todos) {
      lines.push(formatTodoLine(todo, snapshot.blockedBy[todo.id] ?? []))
      if (todo.description) lines.push(`    ${todo.description}`)
    }
    return lines.join("\n")
  }
}
