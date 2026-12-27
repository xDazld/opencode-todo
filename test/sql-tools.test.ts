import assert from "node:assert/strict"
import { test } from "bun:test"
import { executeSqlTool, executeTodoTool, executeUpdateTodoTool } from "../src/tools.ts"
import { createHarness } from "./helpers.ts"

test("sql tool can create todos with dependencies and reports the timeline event", async () => {
  const harness = createHarness()
  try {
    const result = await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: `
        -- Todo dependency example
        INSERT INTO todos (id, title, description) VALUES
          ('user-model', 'Creating user model', 'Define the User schema'),
          ('api-routes', 'Creating API routes', 'Implement the routes'),
          ('theme-toggle', 'Adding theme toggle', 'Independent toggle');
        INSERT INTO todo_deps (todo_id, depends_on) VALUES ('api-routes', 'user-model');
        SELECT t.* FROM todos t WHERE t.status = 'pending' ORDER BY t.id;
      `,
      description: "Insert auth todos",
    })

    assert.match(result.content, /^Todo added: 3 items, 1 dependency\n/)
    const json = result.content.slice(result.content.indexOf("\n") + 1)
    const rows = JSON.parse(json)
    assert.equal(rows.length, 3)
    assert.deepEqual(
      rows.map((row: any) => row.id),
      ["api-routes", "theme-toggle", "user-model"],
    )
    assert.equal(harness.notifications.length, 1)
    assert.equal(harness.notifications[0].event.title, "Todo added")
    assert.equal(harness.notifications[0].snapshot.summary.ready, 2)
  } finally {
    harness.cleanup()
  }
})

test("read-only SQL queries return JSON rows without a todo event", async () => {
  const harness = createHarness()
  try {
    await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "INSERT INTO todos (id, title) VALUES ('a', 'Alpha'), ('b', 'Beta')",
    })
    harness.notifications.length = 0

    const result = await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "SELECT id, title FROM todos ORDER BY id",
    })
    assert.deepEqual(JSON.parse(result.content), [
      { id: "a", title: "Alpha" },
      { id: "b", title: "Beta" },
    ])
    assert.equal(result.metadata.todoEvent, undefined)
    assert.equal(harness.notifications.length, 0)
  } finally {
    harness.cleanup()
  }
})

test("status updates through SQL produce Copilot's timeline labels", async () => {
  const harness = createHarness()
  try {
    await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "INSERT INTO todos (id, title) VALUES ('a', 'Alpha')",
    })

    const started = await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "UPDATE todos SET status = 'in_progress' WHERE id = 'a'",
    })
    assert.match(started.content, /^Todo started: Alpha\n/)

    const completed = await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "UPDATE todos SET status = 'done' WHERE id = 'a'",
    })
    assert.match(completed.content, /^Todo completed: Alpha\n/)

    const blocked = await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "UPDATE todos SET status = 'blocked' WHERE id = 'a'",
    })
    assert.match(blocked.content, /^Todo blocked: Alpha\n/)

    const updated = await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "UPDATE todos SET description = 'more detail' WHERE id = 'a'",
    })
    assert.match(updated.content, /^Todo updated: Alpha\n/)
  } finally {
    harness.cleanup()
  }
})

test("dependency SQL produces Todo dependency and multi-row updates are one event", async () => {
  const harness = createHarness()
  try {
    await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "INSERT INTO todos (id, title) VALUES ('a', 'Alpha'), ('b', 'Beta'), ('c', 'Gamma')",
    })

    const dependency = await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "INSERT INTO todo_deps (todo_id, depends_on) VALUES ('c', 'a')",
    })
    assert.match(dependency.content, /^Todo dependency: c → a\n/)

    const multi = await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "UPDATE todos SET status = 'done' WHERE id IN ('a', 'b')",
    })
    assert.match(multi.content, /^Todo completed: Alpha\n/)
    assert.deepEqual((multi.metadata.todoEvent as any).items, ["Alpha", "Beta"])

    const cleared = await executeSqlTool(harness.manager, harness.service, "ses_1", {
      query: "DELETE FROM todo_deps; DELETE FROM todos",
    })
    assert.match(cleared.content, /^TODO list cleared/)
  } finally {
    harness.cleanup()
  }
})

test("sql tool reports empty-query and SQLite errors like Copilot", async () => {
  const harness = createHarness()
  try {
    await assert.rejects(
      executeSqlTool(harness.manager, harness.service, "ses_1", { query: "   " }),
      /Empty query provided\./,
    )
    await assert.rejects(
      executeSqlTool(harness.manager, harness.service, "ses_1", { query: "SELECT * FROM missing_table" }),
      /SQL Error: no such table: missing_table/,
    )
    await assert.rejects(
      executeSqlTool(harness.manager, harness.service, "ses_1", {
        query: "SELECT 1",
        database: "session_store",
      }),
      /Unknown database "session_store"/,
    )
    await assert.rejects(
      executeSqlTool(harness.manager, harness.service, "ses_1", {
        query: "INSERT INTO todos (id, title, status) VALUES ('x', 'X', 'nope')",
      }),
      /SQL Error: CHECK constraint failed/,
    )
  } finally {
    harness.cleanup()
  }
})

test("update_todo mirrors Copilot's markdown checklist tool", async () => {
  const harness = createHarness()
  try {
    const result = await executeUpdateTodoTool(harness.service, "ses_1", {
      todos: "- [x] First\n- [~] Second\n- [!] Third\n- [ ] Fourth",
    })
    assert.equal(result.content, "TODO list updated")
    const summary = result.metadata.summary as any
    assert.equal(summary.total, 4)
    assert.equal(summary.done, 1)
    assert.equal(summary.inProgress, 1)
    assert.equal(summary.blocked, 1)
    assert.equal(summary.pending, 1)

    const empty = await executeUpdateTodoTool(harness.service, "ses_1", { todos: "" })
    assert.equal(empty.content, "No TODO items provided")
    assert.equal((empty.metadata.summary as any).total, 4)
  } finally {
    harness.cleanup()
  }
})

test("structured todo tool supports lifecycle and dependency actions", async () => {
  const harness = createHarness()
  try {
    const added = await executeTodoTool(harness.service, "ses_1", {
      action: "add",
      items: [
        { id: "a", title: "Alpha", description: "First" },
        { id: "b", title: "Beta", dependsOn: ["a"] },
      ],
    })
    assert.match(added.content, /^Todo added: 2 items, 1 dependency\n/)
    assert.match(added.content, /- Alpha/)
    assert.match(added.content, /- Dependency: b → a/)

    const started = await executeTodoTool(harness.service, "ses_1", { action: "start", id: "a" })
    assert.equal(started.content, "Todo started: Alpha")

    const completed = await executeTodoTool(harness.service, "ses_1", { action: "complete", id: "a" })
    assert.equal(completed.content, "Todo completed: Alpha")

    const ready = await executeTodoTool(harness.service, "ses_1", { action: "ready" })
    assert.match(ready.content, /Ready todos \(1\):\n- b: Beta/)

    const blocked = await executeTodoTool(harness.service, "ses_1", { action: "block", id: "b" })
    assert.equal(blocked.content, "Todo blocked: Beta")

    const listed = await executeTodoTool(harness.service, "ses_1", { action: "list" })
    assert.match(listed.content, /Todos \(1\/2 todos · 1 blocked\):/)
    assert.match(listed.content, /\[x\] a: Alpha/)
    assert.match(listed.content, /\[!\] b: Beta/)

    const undep = await executeTodoTool(harness.service, "ses_1", {
      action: "undepend",
      todoId: "b",
      dependsOnId: "a",
    })
    assert.equal(undep.content, "Todo updated: b no longer depends on a")

    const dependAgain = await executeTodoTool(harness.service, "ses_1", {
      action: "depend",
      todoId: "b",
      dependsOnId: "a",
    })
    assert.equal(dependAgain.content, "Todo dependency: b → a")

    const removed = await executeTodoTool(harness.service, "ses_1", { action: "remove", id: "b" })
    assert.equal(removed.content, "Todo removed: Beta")

    const cleared = await executeTodoTool(harness.service, "ses_1", { action: "clear" })
    assert.equal(cleared.content, "TODO list cleared: 1 item")
  } finally {
    harness.cleanup()
  }
})

test("todo tool accepts the Copilot markdown checklist shape", async () => {
  const harness = createHarness()
  try {
    const result = await executeTodoTool(harness.service, "ses_1", {
      todos: "- [x] Done item\n- [ ] Pending item",
    })
    assert.equal(result.content, "TODO list updated")
    assert.equal((result.metadata.summary as any).total, 2)
  } finally {
    harness.cleanup()
  }
})
