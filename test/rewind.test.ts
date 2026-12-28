import assert from "node:assert/strict"
import { test } from "bun:test"
import { executeSqlTool, executeTodoTool, executeUpdateTodoTool } from "../src/tools.ts"
import { createHarness } from "./helpers.ts"

test("rewindToMessage restores the latest todo state recorded before the rewind boundary", async () => {
  const harness = createHarness()
  try {
    const sid = "ses_rewind"
    await harness.service.ensureBaseline(sid)
    await harness.service.addTodos(sid, [{ id: "a", title: "Alpha" }])
    await harness.service.recordHistory(sid, "msg_2", await harness.service.getSnapshot(sid))

    await harness.service.addTodos(sid, [{ id: "b", title: "Beta", dependsOn: ["a"] }])
    await harness.service.recordHistory(sid, "msg_4", await harness.service.getSnapshot(sid))

    const rewind = await harness.service.rewindToMessage(sid, "msg_4")
    assert.ok(rewind)
    assert.equal(rewind!.event.type, "rewind")
    assert.equal(rewind!.event.title, "Todo list rewound")
    assert.deepEqual(
      rewind!.snapshot.todos.map((todo) => todo.id),
      ["a"],
    )
    assert.deepEqual(rewind!.snapshot.dependencies, [])

    // History at and after the rewind boundary was pruned, so a later branch does
    // not resurrect the discarded todo.
    await harness.service.addTodos(sid, [{ id: "c", title: "Gamma" }])
    await harness.service.recordHistory(sid, "msg_6", await harness.service.getSnapshot(sid))
    const rewindAgain = await harness.service.rewindToMessage(sid, "msg_6")
    assert.deepEqual(
      rewindAgain!.snapshot.todos.map((todo) => todo.id),
      ["a"],
    )

    // Rewinding before the first recorded message restores the empty baseline.
    const rewindToStart = await harness.service.rewindToMessage(sid, "msg_1")
    assert.equal(rewindToStart!.snapshot.summary.total, 0)
  } finally {
    harness.cleanup()
  }
})

test("rewind restores the baseline captured before the first tracked mutation", async () => {
  const harness = createHarness()
  try {
    const sid = "ses_baseline"
    await harness.service.addTodos(sid, [{ id: "pre", title: "Pre-existing" }])
    await harness.service.ensureBaseline(sid)

    await harness.service.addTodos(sid, [{ id: "later", title: "Added later" }])
    await harness.service.recordHistory(sid, "msg_2", await harness.service.getSnapshot(sid))

    const rewind = await harness.service.rewindToMessage(sid, "msg_2")
    assert.deepEqual(
      rewind!.snapshot.todos.map((todo) => todo.id),
      ["pre"],
    )
  } finally {
    harness.cleanup()
  }
})

test("todo tool records one snapshot per message and rewinds multiple mutations in that message", async () => {
  const harness = createHarness()
  try {
    const sid = "ses_tool_rewind"
    await executeTodoTool(harness.service, sid, { action: "add", items: [{ id: "a", title: "Alpha" }] }, "msg_2")
    await executeTodoTool(harness.service, sid, { action: "add", items: [{ id: "b", title: "Beta" }] }, "msg_4")

    const rewound = await harness.service.rewindToMessage(sid, "msg_4")
    assert.deepEqual(
      rewound!.snapshot.todos.map((todo) => todo.id),
      ["a"],
    )

    await executeTodoTool(harness.service, sid, { action: "add", items: [{ id: "c", title: "Gamma" }] }, "msg_6")
    await executeTodoTool(harness.service, sid, { action: "start", id: "c" }, "msg_6")
    const latest = await harness.service.getSnapshot(sid)
    assert.equal(latest.todos.find((todo) => todo.id === "c")?.status, "in_progress")

    const rewindAgain = await harness.service.rewindToMessage(sid, "msg_6")
    assert.deepEqual(
      rewindAgain!.snapshot.todos.map((todo) => todo.id),
      ["a"],
    )
  } finally {
    harness.cleanup()
  }
})

test("sql tool mutations are recorded for rewind using the tool message ID", async () => {
  const harness = createHarness()
  try {
    const sid = "ses_sql_rewind"
    await executeSqlTool(
      harness.manager,
      harness.service,
      sid,
      { query: "INSERT INTO todos (id, title) VALUES ('a', 'Alpha')" },
      "msg_2",
    )
    await executeSqlTool(
      harness.manager,
      harness.service,
      sid,
      { query: "UPDATE todos SET status = 'done' WHERE id = 'a'" },
      "msg_4",
    )

    const rewound = await harness.service.rewindToMessage(sid, "msg_4")
    assert.equal(rewound!.snapshot.todos.length, 1)
    assert.equal(rewound!.snapshot.todos[0].status, "pending")
  } finally {
    harness.cleanup()
  }
})

test("update_todo markdown replacements are recorded for rewind", async () => {
  const harness = createHarness()
  try {
    const sid = "ses_markdown_rewind"
    await executeUpdateTodoTool(harness.service, sid, { todos: "- [ ] Alpha" }, "msg_2")
    await executeUpdateTodoTool(harness.service, sid, { todos: "- [x] Alpha\n- [ ] Beta" }, "msg_4")

    const rewound = await harness.service.rewindToMessage(sid, "msg_4")
    assert.deepEqual(
      rewound!.snapshot.todos.map((todo) => [todo.id, todo.status]),
      [["alpha", "pending"]],
    )
  } finally {
    harness.cleanup()
  }
})

test("forked sessions carry rewind history and rewind independently", async () => {
  const harness = createHarness()
  try {
    await harness.service.ensureBaseline("ses_source")
    await harness.service.addTodos("ses_source", [{ id: "a", title: "Alpha" }])
    await harness.service.recordHistory("ses_source", "msg_2", await harness.service.getSnapshot("ses_source"))

    assert.equal(harness.manager.copy("ses_source", "ses_fork"), true)
    await harness.service.addTodos("ses_fork", [{ id: "b", title: "Beta" }])
    await harness.service.recordHistory("ses_fork", "msg_4", await harness.service.getSnapshot("ses_fork"))

    const rewound = await harness.service.rewindToMessage("ses_fork", "msg_4")
    assert.deepEqual(
      rewound!.snapshot.todos.map((todo) => todo.id),
      ["a"],
    )
    const source = await harness.service.getSnapshot("ses_source")
    assert.deepEqual(
      source.todos.map((todo) => todo.id),
      ["a"],
    )
  } finally {
    harness.cleanup()
  }
})

test("rewinding a session with no recorded history is a no-op", async () => {
  const harness = createHarness()
  try {
    await harness.service.addTodos("ses_none", [{ id: "a", title: "Alpha" }])
    const result = await harness.service.rewindToMessage("ses_none", "msg_1")
    assert.equal(result, undefined)
    const snapshot = await harness.service.getSnapshot("ses_none")
    assert.equal(snapshot.todos.length, 1)
  } finally {
    harness.cleanup()
  }
})

test("rewind preserves dependencies in the restored snapshot", async () => {
  const harness = createHarness()
  try {
    const sid = "ses_deps_rewind"
    await harness.service.ensureBaseline(sid)
    await harness.service.addTodos(sid, [
      { id: "a", title: "Alpha" },
      { id: "b", title: "Beta", dependsOn: ["a"] },
    ])
    await harness.service.recordHistory(sid, "msg_2", await harness.service.getSnapshot(sid))

    await harness.service.addTodos(sid, [{ id: "c", title: "Gamma", dependsOn: ["b"] }])
    await harness.service.recordHistory(sid, "msg_4", await harness.service.getSnapshot(sid))

    const rewound = await harness.service.rewindToMessage(sid, "msg_4")
    assert.deepEqual(rewound!.snapshot.dependencies, [{ todoId: "b", dependsOn: "a" }])
    assert.deepEqual(rewound!.snapshot.ready, ["a"])
    assert.deepEqual(rewound!.snapshot.blockedBy, { a: [], b: ["a"] })
  } finally {
    harness.cleanup()
  }
})
