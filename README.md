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
| `<todo_status>` block in the system prompt | Injected by a `session.hook("context")` whenever the session has todos |
| Timeline wording: `Todo added`, `Todo started`, `Todo completed`, `Todo blocked`, `Todo dependency`, `Todo updated` | Tool output and RPC events use the same labels |
| Todo progress panel (`3/5 todos`, `N blocked`) | TUI progress in the composer, prompt footer, sidebar, and a `/todos` session panel |
| `session.todos_changed` refresh event | RPC event `rpc.opencode-todo.changed`, plus tool-completion fallback refresh in the TUI |
| Forked sessions keep their todo list | `session.hook("fork")` copies the session database |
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
        "composerItems": 8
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

- Composer above-input panel showing progress and the current todos.
- `1/5 todos · 1 in progress · 1 blocked` status in the prompt footer.
- Todo sidebar content with descriptions and dependencies.
- `/todos` (or `/todo`) opens the full todo panel for the current session.
- Updates live when the model changes todos.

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
