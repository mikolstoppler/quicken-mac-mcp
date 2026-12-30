import "../src/warnings.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeFixture } from "./fixture.js";
import { createServer } from "../src/server.js";

/** A server on a new synthetic file. `sql` stands for the user changing something in Quicken. */
async function open() {
  const { bundle, dataDir } = makeFixture();
  process.env.QUICKEN_MAC_MCP_DATA_DIR = dataDir;
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await createServer({ file: bundle, readOnly: false, allowQuit: false, checkUpdates: false }).connect(theirs);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(ours);
  const sql = (q: string) => {
    const db = new DatabaseSync(join(bundle, "data"));
    try {
      return db.prepare(q).all() as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  };
  return {
    sql,
    memo: () => sql("SELECT ZNOTE FROM ZTRANSACTION WHERE Z_PK = 2")[0]!.ZNOTE,
    async call(name: string, args: Record<string, unknown>) {
      const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> };
      return JSON.parse(res.content[0]!.text);
    },
  };
}

test("confirm: saves the preview it names, and undo works the same way", async () => {
  const f = await open();
  const edit = { transaction_ids: [2], memo: "new" };
  const preview = await f.call("set_memo", edit);
  assert.equal(preview.status, "preview");
  assert.equal(f.memo(), "weekly shop");
  assert.equal((await f.call("set_memo", { ...edit, confirm: true, preview_id: preview.preview_id })).status, "applied");
  assert.equal(f.memo(), "new");

  assert.equal((await f.call("undo_change", { confirm: true })).status, "preview");
  assert.equal(f.memo(), "new");
  const undo = await f.call("undo_change", {});
  assert.equal((await f.call("undo_change", { confirm: true, preview_id: undo.preview_id })).status, "applied");
  assert.equal(f.memo(), "weekly shop");
});

test("confirm: without a preview_id nothing is saved", async () => {
  const f = await open();
  const res = await f.call("set_memo", { transaction_ids: [2], memo: "new", confirm: true });
  assert.equal(res.status, "preview");
  assert.match(res.notSaved, /preview_id/);
  assert.equal(f.memo(), "weekly shop");
});

test("confirm: a memo that changed since the preview is not overwritten", async () => {
  const f = await open();
  const edit = { transaction_ids: [2], memo: "new" };
  const { preview_id } = await f.call("set_memo", edit);
  f.sql("UPDATE ZTRANSACTION SET ZNOTE = 'typed later' WHERE Z_PK = 2");

  const res = await f.call("set_memo", { ...edit, confirm: true, preview_id });
  assert.equal(res.status, "preview");
  assert.match(res.notSaved, /changed since/);
  assert.equal(res.changes[0].from, "typed later", "the new preview shows the file as it is now");
  assert.equal(f.memo(), "typed later");
  assert.equal((await f.call("set_memo", { ...edit, confirm: true, preview_id: res.preview_id })).status, "applied");
});

test("confirm: a transaction that matches a bulk edit only since the preview is not changed", async () => {
  const f = await open();
  const edit = { payee: "Starbucks", new_category: "Shopping" };
  const { preview_id } = await f.call("bulk_recategorize", edit); // transactions 1 and 4
  f.sql("UPDATE ZTRANSACTION SET ZUSERPAYEE = 1 WHERE Z_PK = 2");
  const before = f.sql("SELECT Z_PK, ZCATEGORYTAG FROM ZCASHFLOWTRANSACTIONENTRY");
  const res = await f.call("bulk_recategorize", { ...edit, confirm: true, preview_id });
  assert.equal(res.status, "preview");
  assert.deepEqual(f.sql("SELECT Z_PK, ZCATEGORYTAG FROM ZCASHFLOWTRANSACTIONENTRY"), before);
  assert.equal((await f.call("bulk_recategorize", { ...edit, confirm: true, preview_id: res.preview_id })).changed, 3);
});
