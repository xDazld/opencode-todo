import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { SessionDatabaseManager } from "../src/database.ts"
import type { TodoChangedPayload } from "../src/protocol.ts"
import { TodoService } from "../src/todo-service.ts"

export interface TestHarness {
  dir: string
  manager: SessionDatabaseManager
  service: TodoService
  notifications: TodoChangedPayload[]
  cleanup: () => void
}

export function createHarness(prefix = "opencode-todo-test-"): TestHarness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const manager = new SessionDatabaseManager(dir)
  const notifications: TodoChangedPayload[] = []
  const service = new TodoService(manager, {
    onChanged: (payload) => {
      notifications.push(payload)
    },
  })
  return {
    dir,
    manager,
    service,
    notifications,
    cleanup: () => {
      manager.closeAll()
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}
