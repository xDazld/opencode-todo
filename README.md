# opencode-todo

An OpenCode plugin that copies the todo features of GitHub Copilot CLI
(`/home/dazld/.cache/copilot/pkg/linux-x64/1.0.129`) into OpenCode.

It keeps one SQLite database per OpenCode session with Copilot's exact
`todos` / `todo_deps` tables, exposes them to the model through Copilot's
tools and prompt status block, and renders live progress in the TUI.

## What is copied from Copilot CLI 1.0.129

| Copilot CLI behavior | Plugin implementation |
| --- | --- |
| Per-session `session.db` with `todos` and `todo_deps` | Per-session `<dataDir>/sessions/<sessionID>.db` with the copied `CREATE TABLE` schema |
| Statuses `pending`, `in_progress`, `done`, `blocked` | Same status vocabulary and CHECK constraint |
| Dependencies in `todo_deps(todo_id, depends_on)` | Same table, foreign keys, cycle detection, ready-todo calculation |
| `sql` tool for the session database | `sql` tool: multi-statement SQLite execution, JSON rows, `Todo added/started/completed/blocked/dependency` timeline summaries |
| `update_todo` markdown checklist tool | `update_todo` tool with Copilot's description, input schema, and `"TODO list updated"` / `"No TODO items provided"` results |
| `todo` tool alias | `todo` tool: structured add/update/start/complete/block/depend/undepend/remove/clear/list/ready, and accepts Copilot's markdown `todos` field |
| `<todo_status>` block in a `<system_reminder>` on the user message | Recorded by `session.hook("prompt")` and attached by `session.hook("context")` to the request copy of the user message, so the stored/displayed prompt stays clean and the system prompt stays stable for prompt caching |
| Timeline wording: `Todo added`, `Todo started`, `Todo completed`, `Todo blocked`, `Todo dependency`, `Todo updated` | Tool output and RPC events use the same labels |
| Todo progress panel (`3/5 todos`, `N blocked`) | TUI sidebar progress and todo list |
| `session.todos_changed` refresh event | RPC event `rpc.opencode-todo.changed`, plus tool-completion fallback refresh in the TUI |
| Forked sessions keep their todo list | `session.hook("fork")` copies the session database |
| Rewinding a session restores its todos | `session.revert.staged` previews the rewind, `session.revert.cleared` (redo) restores it, and `session.revert.committed` makes it permanent and prunes later history |
| Deleting a session deletes its todo data | `session.deleted` event removes the database |

Copilot's read-only cross-session `session_store` database is not part of the
todo feature and is not implemented. The `sql` tool only exposes
`database: "session"`.

## Install

Install from GitHub (adds it to the global OpenCode configuration):

```bash
opencode plugin add github:xDazld/opencode-todo#main
```

Or add a local checkout to `opencode.jsonc` (see `opencode.example.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-todo"]
}
```

Load the plugin only once per OpenCode instance. Loading the same plugin both
globally and from a project-local `.opencode/plugins/` directory causes a
duplicate registration, and OpenCode reports `Plugin failed: opencode-todo`.

Optional plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-todo",
      "options": {
        "dataDir": "/custom/todo/storage",
        "sidebarItems": 20
      }
    }
  ]
}
```

## Tools

- **`sql`** — queries the session's SQLite database. `todos` and `todo_deps`
  already exist. Supports `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE`,
  `ALTER`, and `DROP`, including multi-statement scripts. Input:
  `{ query, description?, database?: "session" }`.
- **`update_todo`** — Copilot's markdown checklist tool. Input: `{ todos }`.
  `- [x]` = done, `- [~]` = in progress, `- [!]` = blocked, `- [ ]` = pending.
- **`todo`** — structured convenience wrapper around the same tables.
  Actions: `add`, `update`, `start`, `complete`, `block`, `remove`, `list`,
  `ready`, `depend`, `undepend`, `clear`. Passing `{ todos: "- [ ] ..." }` is
  accepted as a compatibility alias for `update_todo`.

### Built-in tables

Rewind history is stored in two internal tables alongside the todo tables:
`__opencode_todo_history` (the todo state after each mutating message) and
`__opencode_todo_meta` (the baseline captured before the first tracked
mutation, plus the pre-revert state used for redo). `__opencode_todo_prompt_reminders`
stores the `<todo_status>` reminder recorded for each user message when it was
sent, so the context hook can attach it to that message's request copy without
editing the stored prompt. Undoing a message in OpenCode (`session.revert.staged`)
previews the restored todo list; `/redo` (`session.revert.cleared`) restores the
pre-undo list; committing the revert (`session.revert.committed`) makes the
rewind permanent and discards later history. Forked sessions inherit the
history because the whole session database is copied.

```sql
CREATE TABLE todos (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT,
    status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'in_progress', 'done', 'blocked')),
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE todo_deps (
    todo_id TEXT NOT NULL,
    depends_on TEXT NOT NULL,
    PRIMARY KEY (todo_id, depends_on),
    FOREIGN KEY (todo_id) REFERENCES todos(id),
    FOREIGN KEY (depends_on) REFERENCES todos(id)
);
```

Example ready-todo query (same as Copilot's tool description):

```sql
SELECT t.* FROM todos t
WHERE t.status = 'pending'
AND NOT EXISTS (
    SELECT 1 FROM todo_deps td
    JOIN todos dep ON td.depends_on = dep.id
    WHERE td.todo_id = t.id AND dep.status != 'done'
);
```

## TUI

- Todo sidebar content with progress, todo statuses, descriptions, and dependencies.
- Updates live when the model changes todos.
- Only rendered in the sidebar (`sidebar.content`) so the list does not appear in multiple places at once.

## Storage

Defaults to `$XDG_DATA_HOME/opencode/opencode-todo/sessions/<sessionID>.db`
(or `~/.local/share/opencode/opencode-todo/sessions/<sessionID>.db`).

Override with:

- plugin option `dataDir`
- environment variable `OPENCODE_TODO_DATA_DIR` (or `OPENCODE_TODO_DIR`)

## Development

```bash
bun install
bun test
```

The project targets Bun, which is also OpenCode's plugin runtime. Tests use
`bun:test` and the plugin uses Bun's built-in `bun:sqlite` driver.
