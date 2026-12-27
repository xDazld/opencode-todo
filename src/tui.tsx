import { Plugin } from "@opencode/plugin/tui"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { formatProgress, type Todo, type TodoSnapshot } from "./protocol.ts"
import { TodoRpc } from "./rpc.ts"

interface TodoTuiClient {
  get(input: { sessionID: string }): Promise<TodoSnapshot>
  events: {
    on(name: "changed", handler: (event: { data: { sessionID: string } }) => Promise<void> | void): () => void
  }
}

interface PanelProps {
  readonly name: string
  readonly sessionID: string
  readonly width: number
}

const listeners = new Set<() => void>()

function subscribeToChanges(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function notifyChanges(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch (error) {
      console.error("[opencode-todo] TUI listener failed", error)
    }
  }
}

function markerFor(status: Todo["status"]): string {
  switch (status) {
    case "done":
      return "[x]"
    case "in_progress":
      return "[~]"
    case "blocked":
      return "[!]"
    default:
      return "[ ]"
  }
}

function colorFor(status: Todo["status"], theme: any): string {
  const pick = (value: unknown, fallback: string) => (typeof value === "string" ? value : fallback)
  const fallback = theme?.text?.base ?? "#ffffff"
  switch (status) {
    case "done":
      return pick(theme?.hue?.green?.[400], fallback)
    case "in_progress":
      return pick(theme?.hue?.accent?.[400], pick(theme?.hue?.cyan?.[400], fallback))
    case "blocked":
      return pick(theme?.hue?.red?.[400], fallback)
    default:
      return theme?.text?.muted ?? fallback
  }
}

function createTodoView(sessionID: () => string | undefined, rpc: TodoTuiClient) {
  const [snapshot, setSnapshot] = createSignal<TodoSnapshot | undefined>()
  const [error, setError] = createSignal<string | undefined>()
  const [revision, setRevision] = createSignal(0)

  const unsubscribe = subscribeToChanges(() => setRevision((value) => value + 1))
  onCleanup(unsubscribe)

  let request = 0
  createEffect(() => {
    const id = sessionID()
    revision()
    if (!id) {
      setSnapshot(undefined)
      return
    }
    const current = ++request
    rpc
      .get({ sessionID: id })
      .then((result) => {
        if (current !== request) return
        setSnapshot(result)
        setError(undefined)
      })
      .catch((cause) => {
        if (current !== request) return
        const message = cause instanceof Error ? cause.message : String(cause)
        setError(message)
        console.warn("[opencode-todo] failed to load todos", message)
      })
  })

  return { snapshot, error }
}

function TodoRow(props: { todo: Todo; snapshot: TodoSnapshot; theme: any; detailed?: boolean }) {
  const color = createMemo(() => colorFor(props.todo.status, props.theme))
  const muted = () => props.theme?.text?.muted ?? props.theme?.text?.base ?? "#888888"
  const blockedBy = () => props.snapshot.blockedBy[props.todo.id] ?? []

  return (
    <box flexDirection="column">
      <text fg={color()}>
        {markerFor(props.todo.status)} {props.todo.title}
      </text>
      <Show when={props.detailed === true && props.todo.description.length > 0}>
        <text fg={muted()}>  {props.todo.description}</text>
      </Show>
      <Show when={blockedBy().length > 0}>
        <text fg={muted()}>  waiting on {blockedBy().join(", ")}</text>
      </Show>
      <Show when={props.detailed === true}>
        <text fg={muted()}>  id: {props.todo.id} · status: {props.todo.status}</text>
      </Show>
    </box>
  )
}

function ComposerTodos(props: { sessionID?: string; rpc: TodoTuiClient; theme: any; limit: number }) {
  const view = createTodoView(() => props.sessionID, props.rpc)
  const snapshot = view.snapshot
  const visible = createMemo(() => {
    const current = snapshot()
    if (!current) return []
    return current.todos.slice(0, props.limit)
  })

  return (
    <Show when={(snapshot()?.summary.total ?? 0) > 0}>
      <box flexDirection="column" paddingLeft={1} paddingRight={1}>
        <text fg={props.theme?.text?.base ?? "#ffffff"}>Todos {formatProgress(snapshot()!)}</text>
        <For each={visible()}>
          {(todo) => <TodoRow todo={todo} snapshot={snapshot()!} theme={props.theme} />}
        </For>
        <Show when={snapshot()!.todos.length > visible().length}>
          <text fg={props.theme?.text?.muted ?? "#888888"}>
            … {snapshot()!.todos.length - visible().length} more · /todos to open the full list
          </text>
        </Show>
      </box>
    </Show>
  )
}

function FooterTodoStatus(props: { sessionID?: string; rpc: TodoTuiClient; theme: any }) {
  const view = createTodoView(() => props.sessionID, props.rpc)
  return (
    <Show when={(view.snapshot()?.summary.total ?? 0) > 0}>
      <text fg={props.theme?.text?.muted ?? "#888888"}>{formatProgress(view.snapshot()!)}</text>
    </Show>
  )
}

function SidebarTodos(props: { sessionID: string; rpc: TodoTuiClient; theme: any }) {
  const view = createTodoView(() => props.sessionID, props.rpc)
  const snapshot = view.snapshot
  return (
    <Show when={snapshot()}>
      <box flexDirection="column" paddingLeft={1}>
        <text fg={props.theme?.text?.base ?? "#ffffff"}>Todos</text>
        <Show when={(snapshot()!.summary.total ?? 0) === 0}>
          <text fg={props.theme?.text?.muted ?? "#888888"}>No todos</text>
        </Show>
        <Show when={(snapshot()!.summary.total ?? 0) > 0}>
          <text fg={props.theme?.text?.muted ?? "#888888"}>{formatProgress(snapshot()!)}</text>
          <For each={snapshot()!.todos}>
            {(todo) => <TodoRow todo={todo} snapshot={snapshot()!} theme={props.theme} detailed />}
          </For>
        </Show>
      </box>
    </Show>
  )
}

function TodoPanel(props: { panel: PanelProps; rpc: TodoTuiClient; theme: any }) {
  const view = createTodoView(() => props.panel.sessionID, props.rpc)
  const snapshot = view.snapshot
  const muted = () => props.theme?.text?.muted ?? "#888888"

  return (
    <Show when={props.panel.name === "opencode-todo.todos"}>
      <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1}>
        <text fg={props.theme?.text?.base ?? "#ffffff"}>Todo list</text>
        <Show when={view.error()}>
          <text fg={muted()}>Could not read todos: {view.error()}</text>
        </Show>
        <Show when={snapshot() && snapshot()!.summary.total === 0}>
          <text fg={muted()}>No todos in this session.</text>
        </Show>
        <Show when={(snapshot()?.summary.total ?? 0) > 0}>
          <text fg={muted()}>{formatProgress(snapshot()!)}</text>
          <box flexDirection="column" paddingTop={1}>
            <For each={snapshot()!.todos}>
              {(todo) => <TodoRow todo={todo} snapshot={snapshot()!} theme={props.theme} detailed />}
            </For>
          </box>
          <Show when={snapshot()!.dependencies.length > 0}>
            <box flexDirection="column" paddingTop={1}>
              <text fg={muted()}>Dependencies:</text>
              <For each={snapshot()!.dependencies}>
                {(dependency) => (
                  <text fg={muted()}>
                    {" "}
                    {dependency.todoId} → {dependency.dependsOn}
                  </text>
                )}
              </For>
            </box>
          </Show>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode-todo.tui",
  setup(context) {
    const rpc = context.client.rpc(TodoRpc) as unknown as TodoTuiClient
    const limit =
      typeof context.options.composerItems === "number" && context.options.composerItems > 0
        ? context.options.composerItems
        : 8

    const offChanged = rpc.events.on("changed", () => notifyChanges())
    // Fallback: refresh after tool execution in case the plugin event was missed.
    const offToolSuccess = context.data.on("session.tool.success", () => notifyChanges())
    const offToolFailed = context.data.on("session.tool.failed", () => notifyChanges())

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-todo.open",
          title: "Open todo list",
          description: "Open the Copilot-style todo list for the current session",
          group: "Todo",
          palette: true,
          slash: { name: "todos", aliases: ["todo"] },
          run: () => {
            if (!context.ui.panel.open("opencode-todo.todos")) {
              context.ui.toast.show({ message: "Open a session to view its todos", variant: "info" })
            }
          },
        },
      ],
    }))

    const disposers = [
      context.ui.slot({
        append: "session.composer.top",
        render: ({ sessionID }) => (
          <ComposerTodos sessionID={sessionID} rpc={rpc} theme={context.theme} limit={limit} />
        ),
      }),
      context.ui.slot({
        append: "prompt.footer.status",
        render: ({ sessionID }) => <FooterTodoStatus sessionID={sessionID} rpc={rpc} theme={context.theme} />,
      }),
      context.ui.slot({
        append: "sidebar.content",
        render: ({ sessionID }) => <SidebarTodos sessionID={sessionID} rpc={rpc} theme={context.theme} />,
      }),
      context.ui.slot({
        append: "session.panel",
        render: (panel) => <TodoPanel panel={panel} rpc={rpc} theme={context.theme} />,
      }),
    ]

    return () => {
      offChanged()
      offToolSuccess()
      offToolFailed()
      for (const dispose of disposers) dispose()
    }
  },
})
