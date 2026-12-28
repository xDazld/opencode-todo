import assert from "node:assert/strict"
import { test } from "bun:test"
import {
  TODO_EVENT_TITLES,
  buildTodoStatus,
  formatProgress,
  formatTodoEvent,
  formatTodoLine,
  isTodoStatus,
  todoSnapshotSchema,
} from "../src/protocol.ts"

test("status vocabulary matches Copilot's SQL check constraint", () => {
  assert.deepEqual(Object.keys(TODO_EVENT_TITLES), [
    "add",
    "start",
    "done",
    "blocked",
    "dependency added",
    "rewind",
    "redo",
    "updated",
    "removed",
    "cleared",
  ])
  assert.equal(isTodoStatus("pending"), true)
  assert.equal(isTodoStatus("in_progress"), true)
  assert.equal(isTodoStatus("done"), true)
  assert.equal(isTodoStatus("blocked"), true)
  assert.equal(isTodoStatus("completed"), false)
})

test("buildTodoStatus returns Copilot's <todo_status> block", () => {
  const status = buildTodoStatus({
    todos: [
      {
        id: "a",
        title: "Writing tests",
        description: "",
        status: "in_progress",
        createdAt: "",
        updatedAt: "",
      },
    ],
    summary: {
      total: 4,
      pending: 1,
      inProgress: 1,
      done: 1,
      blocked: 1,
      ready: 1,
      waiting: 0,
      inProgressTitles: ["Writing tests"],
    },
  })
  assert.ok(status)
  assert.match(status!, /^<todo_status>\n/)
  assert.match(status!, /Todos: 1 done, 1 in progress \(Writing tests\), 1 pending, 1 blocked, 1 ready \(4 total\)/)
  assert.match(status!, /Use sql tool to query ready todos and update status as you work\./)
  assert.match(status!, /<\/todo_status>$/)
})

test("buildTodoStatus returns undefined for an empty list", () => {
  assert.equal(
    buildTodoStatus({
      todos: [],
      summary: {
        total: 0,
        pending: 0,
        inProgress: 0,
        done: 0,
        blocked: 0,
        ready: 0,
        waiting: 0,
        inProgressTitles: [],
      },
    }),
    undefined,
  )
})

test("formatting helpers mirror Copilot progress and timeline wording", () => {
  assert.equal(
    formatProgress({
      summary: {
        total: 5,
        pending: 1,
        inProgress: 1,
        done: 3,
        blocked: 1,
        ready: 1,
        waiting: 0,
        inProgressTitles: ["x"],
      },
    }),
    "3/5 todos · 1 in progress · 1 blocked · 1 ready",
  )
  assert.equal(
    formatTodoLine(
      {
        id: "api-routes",
        title: "Creating API routes",
        description: "",
        status: "pending",
        createdAt: "",
        updatedAt: "",
      },
      ["user-model"],
    ),
    "[ ] api-routes: Creating API routes (waiting on user-model)",
  )
  assert.equal(
    formatTodoEvent({ type: "done", title: "Todo completed", details: "A", items: [], hidden: false }),
    "Todo completed: A",
  )
})

test("RPC snapshot schema declares all required todo fields", () => {
  assert.equal(todoSnapshotSchema.type, "object")
  for (const key of ["sessionID", "todos", "dependencies", "ready", "blockedBy", "summary", "updatedAt"]) {
    assert.ok(todoSnapshotSchema.required.includes(key as never))
  }
})
