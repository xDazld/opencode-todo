import { Plugin } from "@opencode/plugin"
import { SessionDatabaseManager, resolveTodoDataDir } from "./database.ts"
import {
  buildTodoStatusReminder,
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

/**
 * Returns a request-local copy of a user message with the `<todo_status>`
 * reminder appended to its last text part. The stored session message is never
 * modified. If the reminder is already present, the message is returned as-is.
 */
export function withPromptReminder<T extends { readonly role?: unknown; readonly content?: unknown }>(
  message: T,
  reminder: string,
): T {
  const content = message?.content
  if (typeof content === "string") {
    if (content.includes(reminder)) return message
    const text = content.length > 0 ? `${content}\n\n${reminder}` : reminder
    return cloneMessage(message, text) as T
  }
  if (!Array.isArray(content)) return message

  let lastTextIndex = -1
  for (let index = content.length - 1; index >= 0; index--) {
    const part = content[index] as { type?: unknown; text?: unknown } | undefined
    if (part?.type === "text" && typeof part.text === "string") {
      lastTextIndex = index
      break
    }
  }

  if (lastTextIndex >= 0) {
    const existing = content[lastTextIndex] as { text: string }
    if (existing.text.includes(reminder)) return message
  }

  const nextContent = content.map((part: any, index: number) => {
    if (index !== lastTextIndex) return part
    const text = typeof part.text === "string" ? part.text : ""
    return { ...part, text: text.length > 0 ? `${text}\n\n${reminder}` : reminder }
  })
  if (lastTextIndex < 0) nextContent.push({ type: "text", text: reminder })
  return cloneMessage(message, nextContent) as T
}

function cloneMessage<T extends object>(message: T, content: unknown): T {
  const prototype = Object.getPrototypeOf(message)
  return Object.assign(Object.create(prototype), message, { content }) as T
}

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

    // Copilot appends the <todo_status> block to the user message in a
    // <system_reminder> when the prompt is sent. Record the reminder for the
    // new user message here without editing the prompt itself: OpenCode stores
    // and displays event.prompt, so keeping it clean keeps the UI clean too.
    // The context hook attaches the recorded reminder to the request copy of
    // the message, leaving the system prompt stable for prompt caching.
    await ctx.session.hook("prompt", async (event) => {
      try {
        const snapshot = await service.getSnapshot(event.sessionID)
        await service.ensureBaseline(event.sessionID, snapshot)
        const reminder = buildTodoStatusReminder(snapshot)
        if (!reminder) return
        await service.recordPromptReminder(event.sessionID, event.messageID, reminder)
      } catch (error) {
        console.error("[opencode-todo] failed to record <todo_status>", error)
      }
    })

    // Attach each recorded <todo_status> reminder to its user message in the
    // outgoing request. This is request-local: nothing is persisted back to
    // the session, so the UI keeps showing only the user's original prompt.
    await ctx.session.hook("context", async (event) => {
      try {
        if (!Array.isArray(event.messages)) return
        const reminders = await service.getPromptReminders(event.sessionID)
        if (reminders.size === 0) return
        for (let index = 0; index < event.messages.length; index++) {
          const message = event.messages[index]
          if (message?.role !== "user") continue
          const messageID = typeof (message as { id?: unknown }).id === "string" ? (message as { id: string }).id : ""
          if (!messageID) continue
          const reminder = reminders.get(messageID)
          if (!reminder) continue
          event.messages[index] = withPromptReminder(message, reminder)
        }
      } catch (error) {
        console.error("[opencode-todo] failed to attach <todo_status>", error)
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

    // Keep the per-session database in step with OpenCode's session lifecycle:
    // staged revert previews a rewind, cleared revert redoes it, committed revert
    // makes it permanent, and deleting a session removes its data.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.deleted",
            "session.revert.staged",
            "session.revert.cleared",
            "session.revert.committed",
          ],
          signal: controller.signal,
        })) {
          if (event.type === "session.deleted") {
            const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID
            if (sessionID) manager.remove(sessionID)
            continue
          }
          if (event.type === "session.revert.staged") {
            const data = event.data as { sessionID?: string; revert?: { messageID?: string } }
            const sessionID = data.sessionID
            const messageID = data.revert?.messageID
            if (!sessionID || !messageID) continue
            try {
              await service.stageRewind(sessionID, messageID)
            } catch (error) {
              console.error("[opencode-todo] failed to preview todo rewind", error)
            }
            continue
          }
          if (event.type === "session.revert.cleared") {
            const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID
            if (!sessionID) continue
            try {
              await service.clearRewind(sessionID)
            } catch (error) {
              console.error("[opencode-todo] failed to redo todo rewind", error)
            }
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
