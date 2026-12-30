/**
 * Shared types, JSON Schemas, and prompt/tool text for the Copilot-style todo plugin.
 *
 * Copilot CLI keeps a per-session SQLite database with two built-in tables:
 *
 *   todos(id, title, description, status, created_at, updated_at)
 *   todo_deps(todo_id, depends_on)
 *
 * This module mirrors those shapes, the status vocabulary, and the user-visible labels.
 */

export const TODO_STATUSES = ["pending", "in_progress", "done", "blocked"] as const
export type TodoStatus = (typeof TODO_STATUSES)[number]

export const isTodoStatus = (value: unknown): value is TodoStatus =>
  typeof value === "string" && (TODO_STATUSES as readonly string[]).includes(value)

export interface Todo {
  id: string
  title: string
  description: string
  status: TodoStatus
  createdAt: string
  updatedAt: string
}

export interface TodoDependency {
  todoId: string
  dependsOn: string
}

export interface TodoSummary {
  total: number
  pending: number
  inProgress: number
  done: number
  blocked: number
  /** Pending todos whose dependencies are all done. */
  ready: number
  /** Pending todos waiting on at least one unfinished dependency. */
  waiting: number
  inProgressTitles: string[]
}

export interface TodoSnapshot {
  sessionID: string
  todos: Todo[]
  dependencies: TodoDependency[]
  /** IDs of pending todos with every dependency done. */
  ready: string[]
  /** For each todo with unfinished prerequisites, the IDs it is waiting on. */
  blockedBy: Record<string, string[]>
  summary: TodoSummary
  updatedAt: string
}

export const TODO_EVENT_TITLES = {
  add: "Todo added",
  start: "Todo started",
  done: "Todo completed",
  blocked: "Todo blocked",
  "dependency added": "Todo dependency",
  rewind: "Todo list rewound",
  redo: "Todo list restored",
  updated: "Todo updated",
  removed: "Todo removed",
  cleared: "TODO list cleared",
} as const

export type TodoEventType = keyof typeof TODO_EVENT_TITLES

export interface TodoChangeEvent {
  type: TodoEventType
  /** Timeline title, one of TODO_EVENT_TITLES. */
  title: string
  details: string
  items: string[]
  /** True for read-only bookkeeping queries that should not appear in the timeline. */
  hidden: boolean
}

export interface TodoChangedPayload {
  sessionID: string
  snapshot: TodoSnapshot
  event: TodoChangeEvent
}

/* -------------------------------------------------------------------------- */
/*                                  Schemas                                   */
/* -------------------------------------------------------------------------- */

export const todoSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    description: { type: "string" },
    status: { type: "string", enum: [...TODO_STATUSES] },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
  },
  required: ["id", "title", "description", "status", "createdAt", "updatedAt"],
  additionalProperties: false,
} as const

export const todoDependencySchema = {
  type: "object",
  properties: {
    todoId: { type: "string" },
    dependsOn: { type: "string" },
  },
  required: ["todoId", "dependsOn"],
  additionalProperties: false,
} as const

export const todoSummarySchema = {
  type: "object",
  properties: {
    total: { type: "number" },
    pending: { type: "number" },
    inProgress: { type: "number" },
    done: { type: "number" },
    blocked: { type: "number" },
    ready: { type: "number" },
    waiting: { type: "number" },
    inProgressTitles: { type: "array", items: { type: "string" } },
  },
  required: ["total", "pending", "inProgress", "done", "blocked", "ready", "waiting", "inProgressTitles"],
  additionalProperties: false,
} as const

export const todoSnapshotSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    todos: { type: "array", items: todoSchema },
    dependencies: { type: "array", items: todoDependencySchema },
    ready: { type: "array", items: { type: "string" } },
    blockedBy: {
      type: "object",
      additionalProperties: { type: "array", items: { type: "string" } },
    },
    summary: todoSummarySchema,
    updatedAt: { type: "string" },
  },
  required: ["sessionID", "todos", "dependencies", "ready", "blockedBy", "summary", "updatedAt"],
  additionalProperties: false,
} as const

export const todoEventSchema = {
  type: "object",
  properties: {
    type: { type: "string", enum: Object.keys(TODO_EVENT_TITLES) },
    title: { type: "string" },
    details: { type: "string" },
    items: { type: "array", items: { type: "string" } },
    hidden: { type: "boolean" },
  },
  required: ["type", "title", "details", "items", "hidden"],
  additionalProperties: false,
} as const

export const todoChangedSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    snapshot: todoSnapshotSchema,
    event: todoEventSchema,
  },
  required: ["sessionID", "snapshot", "event"],
  additionalProperties: false,
} as const

/* -------------------------------------------------------------------------- */
/*                                Tool schemas                              */
/* -------------------------------------------------------------------------- */

export const SQL_TOOL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description:
        "The SQL query to execute. Supports SELECT, INSERT, UPDATE, DELETE, CREATE TABLE, ALTER TABLE, DROP TABLE, and other SQLite-compatible SQL.",
    },
    description: {
      type: "string",
      description: "A 2-5 word summary of what this query does (e.g., 'Insert auth todos', 'Query ready todos').",
    },
    database: {
      type: "string",
      enum: ["session"],
      description:
        'Which database to query. "session" (default) is the per-session database for task tracking, with built-in `todos` and `todo_deps` tables.',
    },
  },
  required: ["query"],
  additionalProperties: false,
} as const

export const UPDATE_TODO_INPUT_SCHEMA = {
  type: "object",
  properties: {
    todos: {
      type: "string",
      description: "A markdown checklist of TODO items showing completed and pending tasks.",
    },
  },
  required: ["todos"],
  additionalProperties: false,
} as const

export const TODO_TOOL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["add", "update", "start", "complete", "block", "remove", "list", "ready", "depend", "undepend", "clear"],
      description:
        "Operation to perform. Omit with `todos` to replace the list from a markdown checklist, omit with `items` to add todos, omit with `id` to update a todo, or omit entirely to list.",
    },
    todos: {
      type: "string",
      description:
        "A markdown checklist of TODO items (Copilot `update_todo` compatibility). Supports `- [ ]`, `- [~]`, `- [x]` and `- [!]` items.",
    },
    items: {
      type: "array",
      description: "Todos to add with the `add` action (or when `action` is omitted).",
      items: {
        type: "object",
        properties: {
          id: { type: "string", description: "Kebab-case todo ID, e.g. `creating-user-model`." },
          title: { type: "string", description: "Gerund task title, e.g. `Creating user model`." },
          description: { type: "string", description: "Self-contained description of the task." },
          status: { type: "string", enum: [...TODO_STATUSES] },
          dependsOn: {
            type: "array",
            items: { type: "string" },
            description: "IDs of todos this todo depends on.",
          },
        },
        required: ["id", "title"],
        additionalProperties: false,
      },
    },
    id: {
      type: "string",
      description: "ID of the todo to update, remove, start, complete, block, or add a dependency to.",
    },
    title: { type: "string", description: "New title for the todo." },
    description: { type: "string", description: "New description for the todo." },
    status: {
      type: "string",
      enum: [...TODO_STATUSES],
      description: "New status for the todo.",
    },
    dependsOn: {
      type: "array",
      items: { type: "string" },
      description: "Dependency IDs to add (with `depend`) or to replace the todo's dependencies (with `update`).",
    },
    todoId: {
      type: "string",
      description: "ID of the todo that has the dependency (alias for `id` in dependency actions).",
    },
    dependsOnId: {
      type: "string",
      description: "ID of the todo that must be done first (single dependency for `depend`/`undepend`).",
    },
  },
  additionalProperties: false,
} as const

/* -------------------------------------------------------------------------- */
/*                     Tool descriptions (from Copilot CLI)                 */
/* -------------------------------------------------------------------------- */

export const SQL_TOOL_DESCRIPTION = `Query the session SQLite database for structured workflows. \`todos\` and \`todo_deps\` already exist—do not recreate them; create other tables as needed. Supports SQLite SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, and DROP.

**Session database** (\`database: "session"\`, default): persists for this session and is isolated from other sessions. Use it for structured operational data such as todos, test cases, batches, and state.

**Built-in tables:**
- \`todos\`: id, title, description, status (pending/in_progress/done/blocked), created_at, updated_at
- \`todo_deps\`: todo_id, depends_on

\`todos\` and \`todo_deps\` already exist—insert into them; never create them.

**Todo tracking with dependencies:** Use descriptive kebab-case IDs, gerund titles (for example "Creating user auth module"), and self-contained descriptions. Status meanings:
- \`pending\`: not started
- \`in_progress\`: active; set before starting
- \`done\`: complete
- \`blocked\`: cannot proceed; explain why in the description

Record every actual prerequisite in \`todo_deps\`; do not infer dependencies from list order. Before inserting a dependency, insert both todos referenced by its \`todo_deps\` row. Todos with no prerequisites should remain independent.

Example with two dependent todos, one independent todo, and a ready-todo query:
\`\`\`sql
-- Todo dependency example
INSERT INTO todos (id, title, description) VALUES
  ('user-model', 'Creating user model', 'Define the User schema and relations in src/models/user.ts'),
  ('api-routes', 'Creating API routes', 'Implement routes that use the User model'),
  ('theme-toggle', 'Adding theme toggle', 'Add an independent dark-mode toggle to the settings page');
INSERT INTO todo_deps (todo_id, depends_on) VALUES ('api-routes', 'user-model');
SELECT t.* FROM todos t
WHERE t.status = 'pending'
AND NOT EXISTS (
    SELECT 1 FROM todo_deps td
    JOIN todos dep ON td.depends_on = dep.id
    WHERE td.todo_id = t.id AND dep.status != 'done'
);
\`\`\`

Create other tables as needed to load/query data (including CSVs, API responses, and file listings), store structured intermediate results, or manage workflows. Example session state:
\`\`\`sql
CREATE TABLE session_state (key TEXT PRIMARY KEY, value TEXT);
INSERT OR REPLACE INTO session_state (key, value) VALUES ('current_phase', 'testing');
SELECT value FROM session_state WHERE key = 'current_phase';
\`\`\``

export const UPDATE_TODO_DESCRIPTION = `Use this TODO tool to manage the tasks that must be completed to solve the problem. Use this tool VERY frequently to keep track of your progress towards completing the overall goal, keeping all item statuses up to date.
Call this tool to make the initial todo list for a complex problem. Then call this tool every time you finish a task and check off the corresponding item in the TODO list. If new tasks are identified, add them to the list as well. Re-planning is allowed if necessary.
This tool accepts markdown input to track what has been completed, and what still needs to be done.
This tool does not return meaningful data or make changes to the repository, but helps you organize your work and keeps you on-task.
Call this tool at the same time as the next necessary tool calls, so that you can keep your TODO list updated while continuing to make progress on the problem.`

export const TODO_TOOL_DESCRIPTION = `Manage this session's todo list with dependencies, using the same model as Copilot CLI's session database.

Use this for structured todo work instead of raw SQL when convenient:
- \`add\`: create one or more todos from \`items\` (kebab-case \`id\`, gerund \`title\`, self-contained \`description\`, optional \`status\`, optional \`dependsOn\`).
- \`start\` / \`complete\` / \`block\` / \`update\`: set the status (pending/in_progress/done/blocked) and optionally edit title, description, or dependencies.
- \`depend\` / \`undepend\`: record or remove true prerequisites (\`todoId\`/\`id\` depends on \`dependsOnId\`/\`dependsOn\`).
- \`remove\`, \`clear\`, \`list\`, \`ready\`: remove one todo, clear the list, list every todo, or list only pending todos whose dependencies are done.
- Passing \`todos\` (a markdown checklist) is accepted too, matching Copilot's \`update_todo\` format.

Status meanings: \`pending\` = not started, \`in_progress\` = active (set before starting), \`done\` = complete, \`blocked\` = cannot proceed (explain why in \`description\`).

Every change is persisted per session in the \`todos\` and \`todo_deps\` SQLite tables and is available to the \`sql\` tool as well.`

/* -------------------------------------------------------------------------- */
/*                            Prompt / text helpers                          */
/* -------------------------------------------------------------------------- */

/**
 * Builds the `<todo_status>` block Copilot embeds in a `<system_reminder>` on
 * the user message. Returns undefined when the session has no todos.
 */
export function buildTodoStatus(snapshot: Pick<TodoSnapshot, "todos" | "summary">): string | undefined {
  const { summary } = snapshot
  if (summary.total === 0) return undefined

  const parts: string[] = []
  if (summary.done > 0) parts.push(`${summary.done} done`)
  if (summary.inProgress > 0) {
    const titles = summary.inProgressTitles.length > 0 ? ` (${summary.inProgressTitles.join(", ")})` : ""
    parts.push(`${summary.inProgress} in progress${titles}`)
  }
  if (summary.pending > 0) parts.push(`${summary.pending} pending`)
  if (summary.blocked > 0) parts.push(`${summary.blocked} blocked`)
  if (summary.ready > 0) parts.push(`${summary.ready} ready`)
  const summaryText = parts.length > 0 ? parts.join(", ") : "no open items"

  return [
    "<todo_status>",
    `Todos: ${summaryText} (${summary.total} total)`,
    "Use sql tool to query ready todos and update status as you work.",
    "</todo_status>",
  ].join("\n")
}

/**
 * Builds the `<system_reminder>` wrapper Copilot appends to a user prompt.
 * Returns undefined when the session has no todos.
 */
export function buildTodoStatusReminder(
  snapshot: Pick<TodoSnapshot, "todos" | "summary">,
): string | undefined {
  const status = buildTodoStatus(snapshot)
  if (!status) return undefined
  return ["<system_reminder>", status, "</system_reminder>"].join("\n")
}

export function formatProgress(snapshot: Pick<TodoSnapshot, "summary">): string {
  const { summary } = snapshot
  const parts = [`${summary.done}/${summary.total} todos`]
  if (summary.inProgress > 0) parts.push(`${summary.inProgress} in progress`)
  if (summary.blocked > 0) parts.push(`${summary.blocked} blocked`)
  if (summary.ready > 0) parts.push(`${summary.ready} ready`)
  return parts.join(" · ")
}

export function formatTodoLine(todo: Todo, blockedBy: string[] = []): string {
  const marker =
    todo.status === "done" ? "[x]" : todo.status === "in_progress" ? "[~]" : todo.status === "blocked" ? "[!]" : "[ ]"
  const waiting = blockedBy.length > 0 ? ` (waiting on ${blockedBy.join(", ")})` : ""
  return `${marker} ${todo.id}: ${todo.title}${waiting}`
}

export function formatTodoEvent(event: TodoChangeEvent): string {
  return event.details ? `${event.title}: ${event.details}` : event.title
}
