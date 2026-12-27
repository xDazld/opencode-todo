import assert from "node:assert/strict"
import { test } from "bun:test"
import { formatTodoChecklist, parseTodoMarkdown, slugifyTodoId } from "../src/markdown.ts"

test("parseTodoMarkdown reads Copilot markdown checklists", () => {
  const markdown = [
    "# Plan",
    "",
    "- [x] Creating user model",
    "- [~] Creating API routes",
    "- [!] Deploying service",
    "- [ ] Adding tests",
    "1. [ ] Writing docs",
    "- Plain bullet item",
    "* [X] Finishing up",
  ].join("\n")

  const items = parseTodoMarkdown(markdown)
  assert.deepEqual(
    items.map((item) => [item.id, item.title, item.status]),
    [
      ["creating-user-model", "Creating user model", "done"],
      ["creating-api-routes", "Creating API routes", "in_progress"],
      ["deploying-service", "Deploying service", "blocked"],
      ["adding-tests", "Adding tests", "pending"],
      ["writing-docs", "Writing docs", "pending"],
      ["plain-bullet-item", "Plain bullet item", "pending"],
      ["finishing-up", "Finishing up", "done"],
    ],
  )
})

test("parseTodoMarkdown makes duplicate titles unique", () => {
  const items = parseTodoMarkdown("- [ ] Fix bug\n- [ ] Fix bug\n- [ ] Fix bug")
  assert.deepEqual(
    items.map((item) => item.id),
    ["fix-bug", "fix-bug-2", "fix-bug-3"],
  )
})

test("parseTodoMarkdown ignores fenced code blocks and blank input", () => {
  const markdown = ["```md", "- [x] Not a real todo", "```", "- [ ] Real todo"].join("\n")
  const items = parseTodoMarkdown(markdown)
  assert.deepEqual(
    items.map((item) => item.title),
    ["Real todo"],
  )
  assert.deepEqual(parseTodoMarkdown("   \n\n "), [])
})

test("slugifyTodoId produces kebab-case ASCII IDs", () => {
  assert.equal(slugifyTodoId("Créating User Model!"), "creating-user-model")
  assert.equal(slugifyTodoId("  `API` / routes  "), "api-routes")
  assert.equal(slugifyTodoId("###"), "todo")
})

test("formatTodoChecklist round-trips through parseTodoMarkdown", () => {
  const markdown = formatTodoChecklist([
    { title: "Creating user model", status: "done" },
    { title: "Creating API routes", status: "in_progress" },
    { title: "Deploying service", status: "blocked" },
    { title: "Adding tests", status: "pending" },
  ])
  assert.equal(
    markdown,
    ["- [x] Creating user model", "- [~] Creating API routes", "- [!] Deploying service", "- [ ] Adding tests"].join(
      "\n",
    ),
  )
  assert.deepEqual(
    parseTodoMarkdown(markdown).map((item) => item.status),
    ["done", "in_progress", "blocked", "pending"],
  )
})
