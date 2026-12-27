import type { TodoStatus } from "./protocol.ts"

export interface MarkdownTodo {
  id: string
  title: string
  description: string
  status: TodoStatus
}

const FENCE = /^\s*(`{3,}|~{3,})/
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[([^\]])\]\s+)?(.+?)\s*$/
const BARE_CHECKBOX = /^\s*\[([^\]])\]\s+(.+?)\s*$/

function statusFromMarker(marker: string | undefined): TodoStatus {
  if (!marker) return "pending"
  switch (marker.trim()) {
    case "x":
    case "X":
    case "✓":
    case "✔":
      return "done"
    case "~":
    case "/":
    case ">":
    case "-":
    case "◐":
      return "in_progress"
    case "!":
      return "blocked"
    default:
      return "pending"
  }
}

export function slugifyTodoId(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "")
  return slug || "todo"
}

/**
 * Parses Copilot's `update_todo` markdown checklist input into todo rows.
 * Supports `- [ ]`, `- [x]`, `- [~]` (in progress), `- [!]` (blocked),
 * numbered lists, plain bullets, and code fences are ignored.
 */
export function parseTodoMarkdown(markdown: string): MarkdownTodo[] {
  if (typeof markdown !== "string" || markdown.trim().length === 0) return []

  const items: MarkdownTodo[] = []
  const used = new Map<string, number>()
  let fence: string | undefined

  for (const rawLine of markdown.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const fenceMatch = FENCE.exec(rawLine)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fence) fence = marker
      else if (fence === marker) fence = undefined
      continue
    }
    if (fence) continue

    const match = LIST_ITEM.exec(rawLine) ?? BARE_CHECKBOX.exec(rawLine)
    if (!match) continue

    const marker = match[1]
    const title = match[2].trim()
    if (!title) continue

    const base = slugifyTodoId(title)
    const count = (used.get(base) ?? 0) + 1
    used.set(base, count)
    const id = count === 1 ? base : `${base}-${count}`

    items.push({
      id,
      title,
      description: "",
      status: statusFromMarker(marker),
    })
  }

  return items
}

export function formatTodoChecklist(
  todos: ReadonlyArray<{ title: string; status: TodoStatus }>,
): string {
  return todos
    .map((todo) => {
      const marker =
        todo.status === "done" ? "x" : todo.status === "in_progress" ? "~" : todo.status === "blocked" ? "!" : " "
      return `- [${marker}] ${todo.title}`
    })
    .join("\n")
}
