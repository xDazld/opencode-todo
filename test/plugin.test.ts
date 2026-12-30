import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "bun:test"
import plugin from "../src/index.ts"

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
    async dispose() {
      await cleanup?.()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

test("appends <todo_status> to the user prompt inside a <system_reminder>", async () => {
  const harness = await createPluginHarness()
  try {
    assert.equal(harness.hooks.has("context"), false)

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
    assert.equal(
      firstPrompt.prompt.text,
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

    await harness.tools.get("sql")!.execute(
      {
        description: "Start task",
        query: "UPDATE todos SET status = 'in_progress' WHERE id = 'a';",
      },
      { sessionID: "ses_plugin", messageID: "msg_3" },
    )

    const secondPrompt = {
      sessionID: "ses_plugin",
      messageID: "msg_4",
      prompt: { text: "Next" },
      delivery: "steer",
    }
    await harness.promptHook(secondPrompt)
    assert.match(secondPrompt.prompt.text, /^Next\n\n<system_reminder>\n<todo_status>\nTodos: 1 in progress \(First task\) \(1 total\)/)
    // The earlier user message is not retroactively changed when todos change mid-turn.
    assert.match(firstPrompt.prompt.text, /Todos: 1 pending, 1 ready \(1 total\)/)
  } finally {
    await harness.dispose()
  }
})
