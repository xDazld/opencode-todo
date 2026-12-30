import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "bun:test"
import plugin, { withPromptReminder } from "../src/index.ts"

type Hook = (event: any) => Promise<void>

function createAbortableSubscription() {
  return ({ signal }: { signal?: AbortSignal } = {}) => ({
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<unknown>>((resolve) => {
            if (signal?.aborted) {
              resolve({ done: true, value: undefined })
              return
            }
            signal?.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true })
          }),
      }
    },
  })
}

async function createPluginHarness() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "opencode-todo-plugin-test-"))
  const hooks = new Map<string, Hook>()
  const tools = new Map<string, any>()

  const ctx = {
    options: { dataDir },
    rpc: {
      register: async () => ({
        events: { emit: async () => {} },
      }),
    },
    tool: {
      transform: async (callback: (editor: any) => void | Promise<void>) => {
        await callback({
          add: (tool: any) => {
            tools.set(tool.name, tool)
          },
        })
      },
    },
    session: {
      hook: async (name: string, callback: Hook) => {
        hooks.set(name, callback)
        return { dispose: async () => {} }
      },
      get: async () => ({ data: {} }),
    },
    event: {
      subscribe: createAbortableSubscription(),
    },
  }

  const cleanup = await plugin.setup(ctx as any)
  return {
    hooks,
    tools,
    promptHook: hooks.get("prompt")!,
    contextHook: hooks.get("context")!,
    async dispose() {
      await cleanup?.()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

function userMessage(id: string, text: string) {
  return {
    id,
    role: "user",
    content: [{ type: "text", text }],
  }
}

test("keeps the stored prompt clean and attaches <todo_status> only to the request copy", async () => {
  const harness = await createPluginHarness()
  try {
    const emptyPrompt = {
      sessionID: "ses_plugin",
      messageID: "msg_0",
      prompt: { text: "Continue" },
      delivery: "steer",
    }
    await harness.promptHook(emptyPrompt)
    assert.equal(emptyPrompt.prompt.text, "Continue")

    await harness.tools.get("sql")!.execute(
      {
        description: "Add tasks",
        query: "INSERT INTO todos (id, title, description) VALUES ('a', 'First task', 'Do first');",
      },
      { sessionID: "ses_plugin", messageID: "msg_1" },
    )

    const firstPrompt = {
      sessionID: "ses_plugin",
      messageID: "msg_2",
      prompt: { text: "Continue" },
      delivery: "steer",
    }
    await harness.promptHook(firstPrompt)
    // The prompt is stored and displayed by OpenCode, so the hook must not edit it.
    assert.equal(firstPrompt.prompt.text, "Continue")

    const stored = userMessage("msg_2", "Continue")
    const requestEvent: any = {
      sessionID: "ses_plugin",
      agent: "build",
      system: [{ type: "text", text: "You are OpenCode." }],
      messages: [stored],
    }
    await harness.contextHook(requestEvent)

    assert.deepEqual(requestEvent.system, [{ type: "text", text: "You are OpenCode." }])
    assert.notEqual(requestEvent.messages[0], stored)
    assert.equal(
      requestEvent.messages[0].content[0].text,
      [
        "Continue",
        "",
        "<system_reminder>",
        "<todo_status>",
        "Todos: 1 pending, 1 ready (1 total)",
        "Use sql tool to query ready todos and update status as you work.",
        "</todo_status>",
        "</system_reminder>",
      ].join("\n"),
    )
    // The stored/session message is untouched.
    assert.equal(stored.content[0].text, "Continue")

    // Running the context hook again on the same request does not duplicate the reminder.
    await harness.contextHook(requestEvent)
    assert.equal(requestEvent.messages[0].content[0].text.split("<todo_status>").length, 2)
  } finally {
    await harness.dispose()
  }
})

test("pins each prompt's reminder so later todo changes keep the cached prefix stable", async () => {
  const harness = await createPluginHarness()
  try {
    await harness.tools.get("sql")!.execute(
      {
        description: "Add tasks",
        query: "INSERT INTO todos (id, title, description) VALUES ('a', 'First task', 'Do first');",
      },
      { sessionID: "ses_plugin", messageID: "msg_1" },
    )

    const firstPrompt = {
      sessionID: "ses_plugin",
      messageID: "msg_2",
      prompt: { text: "Continue" },
      delivery: "steer",
    }
    await harness.promptHook(firstPrompt)

    // The todo changes mid-turn.
    await harness.tools.get("sql")!.execute(
      {
        description: "Start task",
        query: "UPDATE todos SET status = 'in_progress' WHERE id = 'a';",
      },
      { sessionID: "ses_plugin", messageID: "msg_3" },
    )

    // The earlier user message keeps the reminder recorded when it was sent.
    const firstUser = userMessage("msg_2", "Continue")
    const firstRequest: any = {
      sessionID: "ses_plugin",
      agent: "build",
      system: [],
      messages: [firstUser],
    }
    await harness.contextHook(firstRequest)
    assert.match(firstRequest.messages[0].content[0].text, /Todos: 1 pending, 1 ready \(1 total\)/)

    // The next user prompt records the updated todo state.
    const secondPrompt = {
      sessionID: "ses_plugin",
      messageID: "msg_4",
      prompt: { text: "Next" },
      delivery: "steer",
    }
    await harness.promptHook(secondPrompt)
    assert.equal(secondPrompt.prompt.text, "Next")

    const secondUser = userMessage("msg_4", "Next")
    const secondRequest: any = {
      sessionID: "ses_plugin",
      agent: "build",
      system: [],
      messages: [firstUser, userMessage("msg_3", "done"), secondUser],
    }
    await harness.contextHook(secondRequest)
    assert.match(secondRequest.messages[0].content[0].text, /Todos: 1 pending, 1 ready \(1 total\)/)
    assert.equal(secondRequest.messages[1].content[0].text, "done")
    assert.match(secondRequest.messages[2].content[0].text, /^Next\n\n<system_reminder>\n<todo_status>\nTodos: 1 in progress \(First task\) \(1 total\)/)
  } finally {
    await harness.dispose()
  }
})

test("withPromptReminder appends to the last text part and preserves the prototype", () => {
  class MessageLike {
    id = "m1"
    role = "user"
    content: Array<{ type: string; text: string }> = [
      { type: "text", text: "Hello" },
      { type: "media" as any, text: "" },
    ]
    clone() {
      return "cloned"
    }
  }
  const message = new MessageLike()
  const next = withPromptReminder(message, "<system_reminder>status</system_reminder>")
  assert.ok(next instanceof MessageLike)
  assert.equal(next.clone(), "cloned")
  assert.equal(next.content[0].text, "Hello\n\n<system_reminder>status</system_reminder>")
  assert.equal(message.content[0].text, "Hello")
  assert.equal(next.content[1], message.content[1])
})
