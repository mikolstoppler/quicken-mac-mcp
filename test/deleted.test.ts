import "../src/warnings.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeFixture } from "./fixture.js";
import { openDatabase } from "../src/db/coredata.js";
import { loadSchema } from "../src/db/schema.js";
import { cashFlowByMonth, fileInfo, listAccounts, loadTags, searchTransactions } from "../src/db/read.js";
import { planRecategorize } from "../src/db/write.js";

/** A synthetic file whose tables have the column, with some rows marked as deleted. */
function open(marks = "") {
  const { bundle } = makeFixture();
  const file = new DatabaseSync(join(bundle, "data"));
  // NULL and 0 both mean not deleted.
  for (const [table, type] of [["ZTRANSACTION", "INTEGER"], ["ZTAG", "INTEGER DEFAULT 0"]]) {
    const has = file.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'ZDELETIONCOUNT'`).get();
    if (!has) file.exec(`ALTER TABLE ${table} ADD COLUMN ZDELETIONCOUNT ${type}`);
  }
  file.exec(marks);
  file.close();
  const db = openDatabase(bundle);
  const schema = loadSchema(db);
  return { db, schema, tags: loadTags(db, schema) };
}

test("deleted transactions are left out of searches, reports, balances and the file's totals", () => {
  const look = (marks?: string) => {
    const { db, schema, tags } = open(marks);
    const info = fileInfo(db, schema);
    const seen = {
      found: searchTransactions(db, schema, tags, {}).transactions.map((t) => t.id),
      april: cashFlowByMonth(db, schema, tags, { from: "2026-04-01" }).totals.expenses,
      visa: listAccounts(db, schema).find((a) => a.name === "Test Visa")!.registerBalance,
      count: info.transactions,
      last: info.lastTransaction,
    };
    db.close();
    return seen;
  };
  assert.deepEqual(look(), { found: [6, 5, 4, 3, 2, 1], april: -126.5, visa: -126.5, count: 6, last: "2026-04-20" });
  assert.deepEqual(look("UPDATE ZTRANSACTION SET ZDELETIONCOUNT = 1 WHERE Z_PK = 6"), {
    found: [5, 4, 3, 2, 1],
    april: -6.5,
    visa: -6.5,
    count: 5,
    last: "2026-04-05",
  });
});

test("deleted categories and tags can't be found or assigned", () => {
  const edit = { transactionIds: [4], category: "Shopping" };
  const a = open();
  assert.equal(planRecategorize(a.db, a.schema, a.tags, edit).changes.length, 1);
  assert.ok(a.tags.userTags.has(9));
  a.db.close();

  const b = open("UPDATE ZTAG SET ZDELETIONCOUNT = 1 WHERE Z_PK IN (9, 10)"); // Vacation and Shopping
  assert.throws(() => planRecategorize(b.db, b.schema, b.tags, edit), /No category "Shopping"/);
  assert.ok(!b.tags.userTags.has(9));
  b.db.close();
});
