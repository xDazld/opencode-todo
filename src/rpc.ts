import { Rpc } from "@opencode/plugin/rpc"
import { todoChangedSchema, todoSnapshotSchema } from "./protocol.ts"

export const TODO_RPC_ID = "opencode-todo"

export const TodoRpc = Rpc.define({
  id: TODO_RPC_ID,
  methods: {
    get: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: todoSnapshotSchema,
    },
  },
  events: {
    changed: {
      schema: todoChangedSchema,
    },
  },
})

export type TodoRpcDefinition = typeof TodoRpc
