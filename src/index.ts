import { Plugin } from "@opencode/plugin"
import { SessionDatabaseManager, resolveTodoDataDir } from "./database.ts"
import {
  buildTodoStatus,
  SQL_TOOL_DESCRIPTION,
  SQL_TOOL_INPUT_SCHEMA,
  TODO_TOOL_DESCRIPTION,
  TODO_TOOL_INPUT_SCHEMA,
  UPDATE_TODO_DESCRIPTION,
  UPDATE_TODO_INPUT_SCHEMA,
  type TodoChangedPayload,
} from "./protocol.ts"
import { TodoRpc } from "./rpc.ts"
import { TodoService, makeEvent } from "./todo-service.ts"
import {
  executeSqlTool,
  executeTodoTool,
  executeUpdateTodoTool,
  type SqlToolInput,
  type TodoToolInput,
  type UpdateTodoToolInput,
} from "./tools.ts"

export default Plugin.define({
  id: "opencode-todo",
  async setup(ctx) {
    const dataDir = resolveTodoDataDir(ctx.options as Record<string, unknown>)
    const manager = new SessionDatabaseManager(dataDir)

    let rpcRegistration: { events: { emit: (...args: any[]) => Promise<void> } } | undefined
    const service = new TodoService(manager, {
      onChanged: async (payload: TodoChangedPayload) => {
        if (rpcRegistration) await rpcRegistration.events.emit("changed", payload)
      },
    })

    rpcRegistration = await ctx.rpc.register(TodoRpc, {
      get: async (input) => service.getSnapshot((input as { sessionID: string }).sessionID),
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "sql",
        description: SQL_TOOL_DESCRIPTION,
        input: SQL_TOOL_INPUT_SCHEMA as any,
        options: { codemode: false },
        execute: async (input, context) => {
          const result = await executeSqlTool(
            manager,
            service,
            context.sessionID,
            input as unknown as SqlToolInput,
            context.messageID,
          )
          return { content: result.content, metadata: result.metadata }
        },
      })

      editor.add({
        name: "update_todo",
        description: UPDATE_TODO_DESCRIPTION,
        input: UPDATE_TODO_INPUT_SCHEMA as any,
        options: { codemode: false },
        execute: async (input, context) => {
          const result = await executeUpdateTodoTool(
            service,
            context.sessionID,
            input as unknown as UpdateTodoToolInput,
            context.messageID,
          )
          return { content: result.content, metadata: result.metadata }
        },
      })

      editor.add({
        name: "todo",
        description: TODO_TOOL_DESCRIPTION,
        input: TODO_TOOL_INPUT_SCHEMA as any,
        options: { codemode: false },
        execute: async (input, context) => {
          const result = await executeTodoTool(
            service,
            context.sessionID,
            input as unknown as TodoToolInput,
            context.messageID,
          )
          return { content: result.content, metadata: result.metadata }
        },
      })
    })

    // Copilot injects a <todo_status> block into the model's system prompt.
    await ctx.session.hook("context", async (event) => {
      try {
        const snapshot = await service.getSnapshot(event.sessionID)
        await service.ensureBaseline(event.sessionID, snapshot)
        const text = buildTodoStatus(snapshot)
        if (text) {
          event.system.push({
            type: "text",
            text,
            metadata: { source: "opencode-todo" },
          })
        }
      } catch (error) {
        console.error("[opencode-todo] failed to inject <todo_status>", error)
      }
    })

    // Copilot copies the todo tables when a session is forked.
    await ctx.session.hook("fork", async ({ sessionID }) => {
      try {
        const info = await ctx.session.get({ sessionID })
        const source = (info as { fork?: { sessionID?: string } }).fork?.sessionID
        if (!source) return
        if (!manager.copy(source, sessionID)) return
        const snapshot = await service.getSnapshot(sessionID)
        if (snapshot.summary.total === 0) return
        const event = makeEvent(
          "add",
          snapshot.summary.total === 1 ? snapshot.todos[0].title : `${snapshot.summary.total} items`,
        )
        await service.notify(sessionID, snapshot, event)
      } catch (error) {
        console.error("[opencode-todo] failed to copy todos into forked session", error)
      }
    })

    // Remove the per-session database when a session is deleted, and restore
    // todos to the pre-rewind state when OpenCode commits a session revert.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.deleted", "session.revert.committed"],
          signal: controller.signal,
        })) {
          if (event.type === "session.deleted") {
            const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID
            if (sessionID) manager.remove(sessionID)
            continue
          }
          if (event.type === "session.revert.committed") {
            const { sessionID, to } = event.data as { sessionID?: string; to?: string }
            if (!sessionID || !to) continue
            try {
              await service.rewindToMessage(sessionID, to)
            } catch (error) {
              console.error("[opencode-todo] failed to rewind todos", error)
            }
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error("[opencode-todo] event subscription failed", error)
      }
    })()

    return async () => {
      controller.abort()
      manager.closeAll()
    }
  },
})
