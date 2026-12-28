import type { SessionDatabaseManager } from "./database.ts"
import {
  isTodoStatus,
  type TodoChangeEvent,
  type TodoSnapshot,
  type TodoStatus,
} from "./protocol.ts"
import { executeSessionSql, formatSqlResult, hasWriteStatement, touchesTodoTables } from "./sql.ts"
import { TodoService, type AddTodoInput } from "./todo-service.ts"

export interface SqlToolInput {
  query: string
  description?: string
  database?: string
}

export interface UpdateTodoToolInput {
  todos: string
}

export interface TodoToolInput {
  action?: string
  todos?: string
  items?: Array<{
    id: string
    title: string
    description?: string
    status?: TodoStatus
    dependsOn?: string[]
  }>
  id?: string
  title?: string
  description?: string
  status?: TodoStatus
  dependsOn?: string[]
  todoId?: string
  dependsOnId?: string
}

export interface PluginToolResult {
  content: string
  metadata: Record<string, unknown>
}

export function snapshotMetadata(snapshot: TodoSnapshot, event?: TodoChangeEvent): Record<string, unknown> {
  return {
    sessionID: snapshot.sessionID,
    todos: snapshot.todos,
    dependencies: snapshot.dependencies,
    ready: snapshot.ready,
    blockedBy: snapshot.blockedBy,
    summary: snapshot.summary,
    updatedAt: snapshot.updatedAt,
    ...(event ? { todoEvent: event } : {}),
  }
}

export function formatEventContent(event: TodoChangeEvent): string {
  const header = event.details ? `${event.title}: ${event.details}` : event.title
  if (event.items.length === 0) return header
  return [header, ...event.items.map((item) => `- ${item}`)].join("\n")
}

export async function executeSqlTool(
  manager: SessionDatabaseManager,
  service: TodoService,
  sessionID: string,
  input: SqlToolInput,
  messageID?: string,
): Promise<PluginToolResult> {
  if (input.database !== undefined && input.database !== "session") {
    throw new Error(`Error: Unknown database "${input.database}". Only "session" is available.`)
  }
  const tracksHistory = touchesTodoTables(input.query) && hasWriteStatement(input.query)
  if (tracksHistory) await service.ensureBaseline(sessionID)
  const db = await manager.get(sessionID)
  const result = await executeSessionSql(db, service, sessionID, input.query)
  if (result.event && !result.event.hidden) {
    await service.notify(sessionID, result.snapshot, result.event)
    if (tracksHistory) await service.recordHistory(sessionID, messageID, result.snapshot)
  }
  return {
    content: formatSqlResult(result),
    metadata: {
      ...snapshotMetadata(result.snapshot, result.event),
      database: "session",
      statements: result.statements.length,
    },
  }
}

export async function executeUpdateTodoTool(
  service: TodoService,
  sessionID: string,
  input: UpdateTodoToolInput,
  messageID?: string,
): Promise<PluginToolResult> {
  const markdown = typeof input.todos === "string" ? input.todos : ""
  await service.ensureBaseline(sessionID)
  const result = await service.replaceFromMarkdown(sessionID, markdown)
  if (result.items.length === 0) {
    return {
      content: "No TODO items provided",
      metadata: snapshotMetadata(result.snapshot),
    }
  }
  await service.recordHistory(sessionID, messageID, result.snapshot)
  return {
    content: "TODO list updated",
    metadata: snapshotMetadata(result.snapshot, result.event),
  }
}

function requireId(input: TodoToolInput): string {
  const id = typeof input.id === "string" ? input.id.trim() : ""
  if (!id) throw new Error("Todo id is required for this action")
  return id
}

function statusForAction(action: string): TodoStatus | undefined {
  switch (action) {
    case "start":
      return "in_progress"
    case "complete":
      return "done"
    case "block":
      return "blocked"
    default:
      return undefined
  }
}

export async function executeTodoTool(
  service: TodoService,
  sessionID: string,
  input: TodoToolInput,
  messageID?: string,
): Promise<PluginToolResult> {
  // Copilot's `update_todo` accepts a markdown checklist as `todos`; support it here too.
  const action =
    input.action ??
    (typeof input.todos === "string"
      ? "update"
      : Array.isArray(input.items)
        ? "add"
        : input.id
          ? "update"
          : "list")

  if (action === "update" && typeof input.todos === "string" && !input.id) {
    return executeUpdateTodoTool(service, sessionID, { todos: input.todos }, messageID)
  }

  if (action !== "list" && action !== "ready") {
    await service.ensureBaseline(sessionID)
  }

  if (action === "add") {
    const items: AddTodoInput[] =
      input.items && input.items.length > 0
        ? input.items
        : input.id && input.title
          ? [
              {
                id: input.id,
                title: input.title,
                description: input.description,
                status: input.status,
                dependsOn: input.dependsOn,
              },
            ]
          : []
    if (items.length === 0) throw new Error("No todo items provided")
    const result = await service.addTodos(sessionID, items)
    await service.recordHistory(sessionID, messageID, result.snapshot)
    return {
      content: formatEventContent(result.event),
      metadata: snapshotMetadata(result.snapshot, result.event),
    }
  }

  const shortcutStatus = statusForAction(action)
  if (shortcutStatus) {
    const id = requireId(input)
    const result = await service.setStatus(sessionID, id, shortcutStatus)
    await service.recordHistory(sessionID, messageID, result.snapshot)
    return {
      content: formatEventContent(result.event),
      metadata: snapshotMetadata(result.snapshot, result.event),
    }
  }

  switch (action) {
    case "update": {
      const id = requireId(input)
      if (input.status !== undefined && !isTodoStatus(input.status)) {
        throw new Error(`Invalid todo status: ${String(input.status)}`)
      }
      const result = await service.updateTodo(sessionID, {
        id,
        title: input.title,
        description: input.description,
        status: input.status,
        dependsOn: input.dependsOn,
      })
      await service.recordHistory(sessionID, messageID, result.snapshot)
      return {
        content: formatEventContent(result.event),
        metadata: snapshotMetadata(result.snapshot, result.event),
      }
    }
    case "remove": {
      const result = await service.removeTodo(sessionID, requireId(input))
      await service.recordHistory(sessionID, messageID, result.snapshot)
      return {
        content: formatEventContent(result.event),
        metadata: snapshotMetadata(result.snapshot, result.event),
      }
    }
    case "clear": {
      const result = await service.clearTodos(sessionID)
      await service.recordHistory(sessionID, messageID, result.snapshot)
      return {
        content: formatEventContent(result.event),
        metadata: snapshotMetadata(result.snapshot, result.event),
      }
    }
    case "depend": {
      const todoId = (input.todoId ?? input.id ?? "").trim()
      if (!todoId) throw new Error("todoId is required (or use id)")
      const targets = input.dependsOnId ? [input.dependsOnId] : (input.dependsOn ?? [])
      if (targets.length === 0) throw new Error("dependsOnId or dependsOn is required")
      let last: Awaited<ReturnType<TodoService["addDependency"]>> | undefined
      for (const target of targets) last = await service.addDependency(sessionID, todoId, target)
      if (last) await service.recordHistory(sessionID, messageID, last.snapshot)
      return {
        content: last ? formatEventContent(last.event) : "No dependencies added",
        metadata: snapshotMetadata(last!.snapshot, last!.event),
      }
    }
    case "undepend": {
      const todoId = (input.todoId ?? input.id ?? "").trim()
      if (!todoId) throw new Error("todoId is required (or use id)")
      const targets = input.dependsOnId ? [input.dependsOnId] : (input.dependsOn ?? [])
      if (targets.length === 0) throw new Error("dependsOnId or dependsOn is required")
      let last: Awaited<ReturnType<TodoService["removeDependency"]>> | undefined
      for (const target of targets) last = await service.removeDependency(sessionID, todoId, target)
      if (last) await service.recordHistory(sessionID, messageID, last.snapshot)
      return {
        content: last ? formatEventContent(last.event) : "No dependencies removed",
        metadata: snapshotMetadata(last!.snapshot, last!.event),
      }
    }
    case "ready": {
      const snapshot = await service.getSnapshot(sessionID)
      const ready = new Set(snapshot.ready)
      const todos = snapshot.todos.filter((todo) => ready.has(todo.id))
      const content =
        todos.length === 0
          ? "No ready todos."
          : [
              `Ready todos (${todos.length}):`,
              ...todos.map((todo) => `- ${todo.id}: ${todo.title}${todo.description ? ` — ${todo.description}` : ""}`),
            ].join("\n")
      return { content, metadata: snapshotMetadata(snapshot) }
    }
    case "list":
    default: {
      const snapshot = await service.getSnapshot(sessionID)
      return { content: service.formatList(snapshot), metadata: snapshotMetadata(snapshot) }
    }
  }
}
