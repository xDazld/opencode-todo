import assert from "node:assert/strict"
import { test } from "bun:test"
import { SessionDatabaseManager, ensureTodoSchema, sessionDatabasePath } from "../src/database.ts"
import { TodoService, findDependencyCycle } from "../src/todo-service.ts"
import { createHarness } from "./helpers.ts"

test("addTodos creates todos and dependencies with derived ready state", async () => {
  const harness = createHarness()
  try {
    const result = await harness.service.addTodos("ses_1", [
      {
        id: "user-model",
        title: "Creating user model",
        description: "Define the User schema and relations",
      },
      {
        id: "api-routes",
        title: "Creating API routes",
        description: "Implement routes that use the User model",
        dependsOn: ["user-model"],
      },
      {
        id: "theme-toggle",
        title: "Adding theme toggle",
        description: "Independent dark-mode toggle",
      },
    ])

    assert.equal(result.event.type, "add")
    assert.equal(result.event.title, "Todo added")
    assert.equal(result.event.details, "3 items, 1 dependency")
    assert.deepEqual(result.event.items, [
      "Creating user model",
      "Creating API routes",
      "Adding theme toggle",
      "Dependency: api-routes → user-model",
    ])
    assert.equal(result.snapshot.summary.total, 3)
    assert.equal(result.snapshot.summary.pending, 3)
    assert.equal(result.snapshot.summary.ready, 2)
    assert.equal(result.snapshot.summary.waiting, 1)
    assert.deepEqual(result.snapshot.ready, ["user-model", "theme-toggle"])
    assert.deepEqual(result.snapshot.blockedBy["api-routes"], ["user-model"])
    assert.equal(harness.notifications.length, 1)
    assert.equal(harness.notifications[0].sessionID, "ses_1")
  } finally {
    harness.cleanup()
  }
})

test("status transitions produce Copilot's timeline labels and unblock dependents", async () => {
  const harness = createHarness()
  try {
    await harness.service.addTodos("ses_1", [
      { id: "a", title: "Writing tests" },
      { id: "b", title: "Running tests", dependsOn: ["a"] },
    ])
    harness.notifications.length = 0

    const started = await harness.service.setStatus("ses_1", "a", "in_progress")
    assert.equal(started.event.title, "Todo started")
    assert.equal(started.event.details, "Writing tests")
    assert.equal(started.snapshot.summary.inProgress, 1)
    assert.deepEqual(started.snapshot.summary.inProgressTitles, ["Writing tests"])

    const completed = await harness.service.setStatus("ses_1", "a", "done")
    assert.equal(completed.event.title, "Todo completed")
    assert.deepEqual(completed.snapshot.ready, ["b"])
    assert.equal(completed.snapshot.summary.waiting, 0)

    const blocked = await harness.service.setStatus("ses_1", "b", "blocked")
    assert.equal(blocked.event.title, "Todo blocked")
    assert.equal(blocked.snapshot.summary.blocked, 1)
    assert.equal(harness.notifications.length, 3)
  } finally {
    harness.cleanup()
  }
})

test("duplicate IDs, self dependencies and dependency cycles are rejected", async () => {
  const harness = createHarness()
  try {
    await harness.service.addTodos("ses_1", [{ id: "a", title: "A" }])
    await assert.rejects(
      harness.service.addTodos("ses_1", [{ id: "a", title: "Again" }]),
      /already exists/,
    )
    await assert.rejects(
      harness.service.addTodos("ses_1", [{ id: "b", title: "B", dependsOn: ["b"] }]),
      /cannot depend on itself/,
    )
    await harness.service.addTodos("ses_1", [{ id: "b", title: "B", dependsOn: ["a"] }])
    await assert.rejects(harness.service.addDependency("ses_1", "a", "b"), /cycle detected/i)

    // Rolled back failed insert
    const snapshot = await harness.service.getSnapshot("ses_1")
    assert.deepEqual(
      snapshot.todos.map((todo) => todo.id),
      ["a", "b"],
    )
    assert.deepEqual(snapshot.dependencies, [{ todoId: "b", dependsOn: "a" }])
  } finally {
    harness.cleanup()
  }
})

test("findDependencyCycle detects cycles", () => {
  assert.equal(
    findDependencyCycle([
      { todoId: "b", dependsOn: "a" },
      { todoId: "c", dependsOn: "b" },
    ]),
    undefined,
  )
  assert.deepEqual(
    findDependencyCycle([
      { todoId: "a", dependsOn: "c" },
      { todoId: "b", dependsOn: "a" },
      { todoId: "c", dependsOn: "b" },
    ]),
    ["a", "c", "b", "a"],
  )
})

test("removeTodo cleans up dependencies and clearTodos empties the list", async () => {
  const harness = createHarness()
  try {
    await harness.service.addTodos("ses_1", [
      { id: "a", title: "A" },
      { id: "b", title: "B", dependsOn: ["a"] },
    ])
    const removed = await harness.service.removeTodo("ses_1", "a")
    assert.equal(removed.event.type, "removed")
    assert.equal(removed.event.title, "Todo removed")
    assert.deepEqual(removed.snapshot.dependencies, [])
    assert.equal(removed.snapshot.summary.total, 1)

    const cleared = await harness.service.clearTodos("ses_1")
    assert.equal(cleared.event.type, "cleared")
    assert.equal(cleared.event.title, "TODO list cleared")
    assert.equal(cleared.snapshot.summary.total, 0)
    assert.equal(cleared.snapshot.summary.ready, 0)
  } finally {
    harness.cleanup()
  }
})

test("updateTodo edits fields and can replace dependencies", async () => {
  const harness = createHarness()
  try {
    await harness.service.addTodos("ses_1", [
      { id: "a", title: "A" },
      { id: "b", title: "B" },
      { id: "c", title: "C", dependsOn: ["a"] },
    ])
    const updated = await harness.service.updateTodo("ses_1", {
      id: "c",
      title: "C updated",
      description: "Now depends on b",
      status: "in_progress",
      dependsOn: ["b"],
    })
    assert.equal(updated.event.title, "Todo started")
    assert.equal(updated.event.details, "C updated")
    assert.deepEqual(updated.snapshot.dependencies, [{ todoId: "c", dependsOn: "b" }])
    assert.equal(updated.snapshot.todos.find((todo) => todo.id === "c")?.description, "Now depends on b")
    await assert.rejects(harness.service.updateTodo("ses_1", { id: "missing", title: "X" }), /not found/)
  } finally {
    harness.cleanup()
  }
})

test("replaceFromMarkdown replaces the list and empty markdown leaves it untouched", async () => {
  const harness = createHarness()
  try {
    const markdown = ["- [x] Creating user model", "- [~] Creating API routes", "- [ ] Adding tests"].join("\n")
    const result = await harness.service.replaceFromMarkdown("ses_1", markdown)
    assert.equal(result.items.length, 3)
    assert.deepEqual(
      result.snapshot.todos.map((todo) => todo.status),
      ["done", "in_progress", "pending"],
    )
    assert.equal(result.event?.title, "Todo added")

    const unchanged = await harness.service.replaceFromMarkdown("ses_1", "no checklist here")
    assert.equal(unchanged.items.length, 0)
    assert.equal(unchanged.snapshot.todos.length, 3)
  } finally {
    harness.cleanup()
  }
})

test("session databases persist across manager restarts and forks copy the todo list", async () => {
  const harness = createHarness()
  try {
    await harness.service.addTodos("ses_source", [
      { id: "a", title: "A" },
      { id: "b", title: "B", dependsOn: ["a"] },
    ])
    harness.manager.closeAll()

    const reopened = new SessionDatabaseManager(harness.dir)
    const service = new TodoService(reopened)
    const persisted = await service.getSnapshot("ses_source")
    assert.equal(persisted.summary.total, 2)
    assert.deepEqual(persisted.dependencies, [{ todoId: "b", dependsOn: "a" }])

    assert.equal(reopened.copy("ses_source", "ses_fork"), true)
    const fork = await service.getSnapshot("ses_fork")
    assert.deepEqual(fork.todos.map((todo) => todo.id), ["a", "b"])
    assert.deepEqual(fork.dependencies, [{ todoId: "b", dependsOn: "a" }])

    // The fork is an independent database.
    await service.setStatus("ses_fork", "a", "done")
    const sourceAgain = await service.getSnapshot("ses_source")
    assert.equal(sourceAgain.todos.find((todo) => todo.id === "a")?.status, "pending")
    reopened.closeAll()
  } finally {
    harness.cleanup()
  }
})

test("prompt reminders persist per user message and are pruned on rewind", async () => {
  const harness = createHarness()
  try {
    await harness.service.recordPromptReminder("ses_1", "msg_1", "reminder one")
    await harness.service.recordPromptReminder("ses_1", "msg_2", "reminder two")
    await harness.service.addTodos("ses_1", [{ id: "a", title: "A" }])
    await harness.service.recordHistory("ses_1", "msg_1")
    assert.deepEqual(
      [...(await harness.service.getPromptReminders("ses_1")).entries()],
      [
        ["msg_1", "reminder one"],
        ["msg_2", "reminder two"],
      ],
    )
    await harness.service.rewindToMessage("ses_1", "msg_2")
    assert.deepEqual(
      [...(await harness.service.getPromptReminders("ses_1")).entries()],
      [["msg_1", "reminder one"]],
    )
  } finally {
    harness.cleanup()
  }
})

test("schema matches Copilot's session.db todos and todo_deps tables", async () => {
  const harness = createHarness()
  try {
    const db = await harness.manager.get("ses_schema")
    const rows = db
      .prepare("SELECT name, sql FROM main.sqlite_schema WHERE type = 'table' AND name IN ('todos', 'todo_deps') ORDER BY name")
      .all() as Array<{ name: string; sql: string }>
    assert.deepEqual(
      rows.map((row) => row.name),
      ["todo_deps", "todos"],
    )
    const todosSql = rows.find((row) => row.name === "todos")!.sql
    const depsSql = rows.find((row) => row.name === "todo_deps")!.sql
    for (const column of ["id TEXT PRIMARY KEY", "title TEXT NOT NULL", "description TEXT", "status TEXT", "created_at", "updated_at"]) {
      assert.match(todosSql, new RegExp(column.replace(/[()]/g, "\\$&")))
    }
    assert.match(todosSql, /CHECK\(status IN \('pending', 'in_progress', 'done', 'blocked'\)\)/)
    assert.match(depsSql, /PRIMARY KEY \(todo_id, depends_on\)/)
    assert.match(depsSql, /FOREIGN KEY \(todo_id\) REFERENCES todos\(id\)/)
    assert.match(depsSql, /FOREIGN KEY \(depends_on\) REFERENCES todos\(id\)/)
    assert.equal(sessionDatabasePath(harness.dir, "ses_schema"), harness.manager.pathFor("ses_schema"))
  } finally {
    harness.cleanup()
  }
})

test("database manager sanitizes session IDs and tracks chains", async () => {
  const harness = createHarness()
  try {
    const db = await harness.manager.get("../../escape/../ses_ok")
    assert.ok(db)
    const file = harness.manager.pathFor("../../escape/../ses_ok")
    assert.ok(file.startsWith(harness.dir))
    assert.ok(!file.includes("/../"))
    assert.ok(!file.split("/").includes(".."))
    assert.ok(!file.slice(harness.dir.length).includes(".."))
    assert.match(file, /sessions\/[A-Za-z0-9_-]+\.db$/)
    ensureTodoSchema(db)
  } finally {
    harness.cleanup()
  }
})
