import "../src/warnings.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openFixture, type TestFile } from "./helpers.js";
import { planMemo, planTags } from "../src/db/write.js";

// In the fixture: transaction 4 is tagged Vacation (tag 9), transaction 6 has lines 6 and 7,
// transaction 5 is a transfer, and tag 11 is "Test Tag".
let f: TestFile;
beforeEach(() => {
  f = openFixture();
});

type Args = Parameters<typeof planTags>[3];
const plan = (args: Args) => f.plan((db, schema, tags) => planTags(db, schema, tags, args));
const skipReason = (args: Args) => {
  const p = plan(args);
  assert.equal(p.changes.length, 0);
  return p.skipped[0]!.reason;
};

test("tags: preview names the tags before and after, and changes nothing", () => {
  const before = f.snapshot();
  const p = plan({ transactionIds: [4], add: ["test tag", "Vacation"] });
  assert.equal(p.changes.length, 1, "Vacation is already on it");
  assert.equal(p.summary, "Add tag Test Tag, add tag Vacation");
  assert.deepEqual([p.preview[0]!.from, p.preview[0]!.to], [["Vacation"], ["Test Tag", "Vacation"]]);
  const swap = plan({ transactionIds: [4], add: ["Test Tag"], remove: ["Vacation"] });
  assert.deepEqual([swap.preview[0]!.from, swap.preview[0]!.to], [["Vacation"], ["Test Tag"]]);
  assert.deepEqual(f.snapshot(), before);
});

test("tags: add writes what Quicken writes, and undo takes it off again", async () => {
  const before = { line: f.row("ZCASHFLOWTRANSACTIONENTRY", 4), txn: f.row("ZTRANSACTION", 4), tag: f.row("ZTAG", 11), other: f.row("ZTAG", 9) };
  await f.apply(plan({ transactionIds: [4], add: ["Test Tag"] }));
  assert.deepEqual(f.tagsOn(4), [9, 11], "the tag that was there is kept");

  const line = f.row("ZCASHFLOWTRANSACTIONENTRY", 4);
  const txn = f.row("ZTRANSACTION", 4);
  const now = txn.ZMODIFICATIONTIMESTAMP;
  assert.ok(Number(now) > Number(before.txn.ZMODIFICATIONTIMESTAMP));
  assert.deepEqual(line, { ...before.line, Z_OPT: Number(before.line.Z_OPT) + 1, ZMODIFICATIONTIMESTAMP: now });
  assert.deepEqual(txn, { ...before.txn, Z_OPT: Number(before.txn.Z_OPT) + 1, ZMODIFICATIONTIMESTAMP: now, ZUSERMODIFIEDTIMESTAMP: now });
  assert.deepEqual(f.row("ZTAG", 11), { ...before.tag, Z_OPT: Number(before.tag.Z_OPT) + 1 });
  assert.deepEqual(f.row("ZTAG", 9), before.other);

  await f.undoLast();
  assert.deepEqual(f.tagsOn(4), [9]);
});

test("tags: remove takes off only the named tag, and undo puts it back", async () => {
  await f.apply(plan({ transactionIds: [4], add: ["Test Tag"] }));
  const opt = Number(f.row("ZTAG", 9).Z_OPT);
  await f.apply(plan({ transactionIds: [4], remove: ["Vacation"] }));
  assert.deepEqual(f.tagsOn(4), [11]);
  assert.equal(f.row("ZTAG", 9).Z_OPT, opt + 1);
  await f.undoLast();
  assert.deepEqual(f.tagsOn(4), [9, 11]);
});

test("tags: one line of a split transaction", async () => {
  assert.match(skipReason({ transactionIds: [6], add: ["Vacation"] }), /pass split_id.*6, 7/);
  assert.match(skipReason({ transactionIds: [6], add: ["Vacation"], splitId: 4 }), /pass split_id/, "another transaction's line");
  await f.apply(plan({ transactionIds: [6], add: ["Vacation"], splitId: 7 }));
  assert.deepEqual([f.tagsOn(6), f.tagsOn(7)], [[], [9]]);
});

test("tags: only existing tags can be named", () => {
  assert.throws(() => plan({ transactionIds: [1], add: ["Nope"] }), /No tag "Nope"/);
  assert.throws(() => plan({ transactionIds: [1], add: ["Groceries"] }), /No tag "Groceries"/, "a category is not a tag");
  assert.throws(() => plan({ transactionIds: [1], add: ["Vacation"], remove: ["vacation"] }), /both add and remove/);
  assert.throws(() => plan({ transactionIds: [1] }), /at least one tag/);
  f.exec(`UPDATE ZTAG SET ZNAME = 'Vacation' WHERE Z_PK = 11`);
  assert.throws(() => plan({ transactionIds: [1], add: ["Vacation"] }), /Several tags/);
  f.exec(`UPDATE ZTAG SET ZDELETIONCOUNT = 1 WHERE Z_PK = 11`);
  assert.equal(plan({ transactionIds: [1], add: ["Vacation"] }).changes[0]!.after, 9, "the deleted one no longer counts");
  f.exec(`UPDATE ZTAG SET ZDELETIONCOUNT = 1 WHERE Z_PK = 9`);
  assert.throws(() => plan({ transactionIds: [1], add: ["Vacation"] }), /No tag "Vacation"/);
});

test("tags: transfers, investments and scheduled transactions are left alone", () => {
  const add = ["Test Tag"];
  assert.match(skipReason({ transactionIds: [4], add: ["Vacation"] }), /already match/);
  assert.match(skipReason({ transactionIds: [5], add }), /it's a transfer/);
  assert.match(skipReason({ transactionIds: [7], add }), /not a register transaction/);
  assert.match(skipReason({ transactionIds: [99], add }), /not found/);
  f.exec(`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZTRANSFER = '5' WHERE Z_PK = 1`);
  assert.match(skipReason({ transactionIds: [1], add }), /linked to a transfer/, "a transfer without a transfer category");
  f.exec(`
    INSERT INTO ZTAG (Z_PK, Z_ENT, ZNAME, ZINTERNALNAME, ZTYPE) VALUES (12, 76, 'Investments', 'Investments', 0);
    UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZCATEGORYTAG = 12 WHERE Z_PK = 2;
    INSERT INTO Z_PRIMARYKEY VALUES (82, 'InvestmentTransaction', 79, 0);
    UPDATE ZTRANSACTION SET Z_ENT = 82 WHERE Z_PK = 3;
    DELETE FROM ZCASHFLOWTRANSACTIONENTRY WHERE Z_PK = 4;
  `);
  assert.match(skipReason({ transactionIds: [2], add }), /it's an investment/);
  assert.match(skipReason({ transactionIds: [3], add }), /not a register transaction/);
  assert.match(skipReason({ transactionIds: [4], add }), /no category line/);
});

test("tags: a stale preview saves nothing", async () => {
  const stale = async (args: Args, behindOurBack: string) => {
    f = openFixture();
    // A memo in the same save must be rolled back too.
    const memo = f.plan((db, schema, tags) => planMemo(db, schema, tags, { transactionIds: [3], memo: "test memo" }));
    const p = plan(args);
    f.exec(behindOurBack);
    const before = f.snapshot();
    await assert.rejects(f.apply({ ...p, changes: [...memo.changes, ...p.changes] }), /tags of transaction 4 changed since the preview/);
    assert.deepEqual(f.snapshot(), before);
  };
  const add: Args = { transactionIds: [4], add: ["Test Tag"] };
  await stale(add, `INSERT INTO Z_16USERTAGS VALUES (4, 11)`); // already added
  await stale(add, `UPDATE ZTAG SET ZDELETIONCOUNT = 1 WHERE Z_PK = 11`); // tag deleted
  await stale(add, `DELETE FROM ZTAG WHERE Z_PK = 11`);
  await stale(add, `UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZPARENT = NULL WHERE Z_PK = 4`); // transaction deleted
  await stale({ transactionIds: [4], remove: ["Vacation"] }, `DELETE FROM Z_16USERTAGS`); // already removed
});

test("tags: refused when the data model lacks something they rely on", async () => {
  const p = plan({ transactionIds: [4], add: ["Test Tag"] });
  const undoable = plan({ transactionIds: [4], remove: ["Vacation"] });
  const memo = f.plan((db, schema, tags) => planMemo(db, schema, tags, { transactionIds: [3], memo: "test memo" }));
  for (const [breakIt, message] of [
    [`ALTER TABLE ZTAG DROP COLUMN ZDELETIONCOUNT`, /Tag editing isn't supported.*missing column ZTAG.ZDELETIONCOUNT/],
    [`ALTER TABLE ZCASHFLOWTRANSACTIONENTRY DROP COLUMN ZTRANSFER`, /Tag editing isn't supported.*missing column ZCASHFLOWTRANSACTIONENTRY.ZTRANSFER/],
    [`ALTER TABLE ZTAG DROP COLUMN Z_OPT`, /Tag editing isn't supported.*missing column ZTAG.Z_OPT/],
    [`DROP TABLE Z_16USERTAGS`, /Tag editing isn't supported.*no table linking/],
  ] as const) {
    f = openFixture();
    f.exec(breakIt);
    assert.throws(() => plan({ transactionIds: [4], add: ["Test Tag"] }), message);
    await assert.rejects(f.apply(p), message);
    await assert.rejects(f.apply(undoable), message);
    await f.apply(memo); // memos don't need any of that
    assert.equal(f.row("ZTRANSACTION", 3).ZNOTE, "test memo");
  }
  // A column every edit needs stops them all.
  f = openFixture();
  f.exec(`ALTER TABLE ZTRANSACTION DROP COLUMN ZUSERMODIFIEDTIMESTAMP`);
  assert.throws(() => plan({ transactionIds: [4], add: ["Test Tag"] }), /missing column ZTRANSACTION.ZUSERMODIFIEDTIMESTAMP/);
  await assert.rejects(f.apply(memo), /Editing isn't supported.*missing column ZTRANSACTION.ZUSERMODIFIEDTIMESTAMP/);
});

test("set_tags: preview and undo preview through the server, hidden when read only", async () => {
  const server = await f.connect();
  const res = await server.call("set_tags", { transaction_ids: [6], split_id: 7, add: ["Test Tag"] });
  assert.deepEqual([res.status, res.changes[0].from, res.changes[0].to], ["preview", [], ["Test Tag"]]);
  assert.deepEqual(f.tagsOn(7), []);
  const drop = await server.call("set_tags", { transaction_ids: [4], remove: ["Vacation"] });
  assert.deepEqual(drop.changes[0].to, []);

  await f.apply(plan({ transactionIds: [4], add: ["Test Tag"], remove: ["Vacation"] }));
  const undo = await server.call("undo_change", {});
  assert.deepEqual(undo.changes, [
    { transactionId: 4, field: "TAG", remove: "Test Tag" },
    { transactionId: 4, field: "TAG", restore: "Vacation" },
  ]);
  await server.close();

  const reader = await f.connect(true);
  const names = await reader.toolNames();
  assert.ok(names.includes("list_tags") && !names.includes("set_tags"));
  await reader.close();
});
