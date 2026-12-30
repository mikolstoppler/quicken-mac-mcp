import "../src/warnings.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeFixture } from "./fixture.js";
import { openDatabase } from "../src/db/coredata.js";
import { loadSchema } from "../src/db/schema.js";
import { loadTags } from "../src/db/read.js";
import { planRecategorize } from "../src/db/write.js";

test("recategorize: a line linked to a transfer is skipped, whatever its category is", () => {
  const { bundle } = makeFixture();
  const file = new DatabaseSync(join(bundle, "data"));
  file.exec(`
    UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZTRANSFER = '99' WHERE Z_PK = 4; -- Coffee Shops
    UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZTRANSFER = '98', ZCATEGORYTAG = NULL WHERE Z_PK = 1;
    UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZTRANSFER = '' WHERE Z_PK = 2; -- not a link`);
  file.close();

  const db = openDatabase(bundle);
  const schema = loadSchema(db);
  const plan = planRecategorize(db, schema, loadTags(db, schema), { transactionIds: [4, 1, 2], category: "Shopping" });
  db.close();
  assert.deepEqual(plan.changes.map((c) => c.transactionId), [2]);
  assert.deepEqual(plan.skipped.map((s) => s.transactionId), [4, 1]);
  for (const s of plan.skipped) assert.match(s.reason, /linked to a transfer/);
});
