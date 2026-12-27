import assert from "node:assert/strict"
import { test } from "bun:test"
import { splitSqlStatements } from "../src/sql.ts"

test("splitSqlStatements splits on top-level semicolons only", () => {
  const statements = splitSqlStatements(`
    SELECT 'a;b' AS value;
    -- a comment with ; and 'quotes'
    INSERT INTO todos (id, title) VALUES ('x', 'has ; semicolon');
    /* block ; comment */
    SELECT "col;name" FROM [some;table];
  `)
  assert.equal(statements.length, 3)
  assert.match(statements[0], /^SELECT 'a;b' AS value$/)
  assert.match(statements[1], /^INSERT INTO todos/)
  assert.match(statements[2], /^SELECT "col;name" FROM \[some;table\]$/)
})

test("splitSqlStatements handles escaped quotes and backticks", () => {
  const statements = splitSqlStatements(
    "SELECT 'it''s; fine'; INSERT INTO `todos` (id, title) VALUES ('a', 'b''c;d'); SELECT `x;y` FROM `todos`",
  )
  assert.equal(statements.length, 3)
  assert.equal(statements[0], "SELECT 'it''s; fine'")
  assert.match(statements[1], /^INSERT INTO `todos`/)
  assert.equal(statements[2], "SELECT `x;y` FROM `todos`")
})

test("splitSqlStatements drops trailing semicolons, comments and whitespace", () => {
  assert.deepEqual(splitSqlStatements(" ; ; -- nothing\n /* still nothing */ "), [])
  assert.deepEqual(splitSqlStatements("SELECT 1;"), ["SELECT 1"])
})
