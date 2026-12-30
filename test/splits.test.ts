import "../src/warnings.js";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openFixture, type TestFile } from "./helpers.js";
import { planEdits, planMemo, planSplit, planUndo, type Edit, type SplitLine } from "../src/db/write.js";

// In the fixture: transaction 2 is -84.10 in Groceries, transaction 4 is -6.50 and tagged Vacation (tag 9),
// transaction 5 is a transfer, transaction 6 is already split, and tag 11 is "Test Tag".
let f: TestFile;
beforeEach(() => {
  f = openFixture();
});

const LINES: SplitLine[] = [
  { amount: -60, category: "Groceries", memo: "first part" },
  { amount: -24.1, category: "Shopping", memo: "second part", tags: ["Test Tag"] },
];
const split = (transactionId = 2, lines = LINES) => f.plan((db, schema, tags) => planSplit(db, schema, tags, { transactionId, lines }));
const edits = (...list: Edit[]) => f.plan((db, schema, tags) => planEdits(db, schema, tags, list));
const line = (pk: number) => f.row("ZCASHFLOWTRANSACTIONENTRY", pk);

test("split: preview shows every line, and changes nothing", () => {
  const before = f.snapshot();
  assert.deepEqual(
    split().preview.map((l) => [l.total, l.amount, l.category, l.memo, l.tags]),
    [
      [-84.1, -60, "Food & Dining:Groceries", "first part", []],
      [-84.1, -24.1, "Shopping", "second part", ["Test Tag"]],
    ],
  );
  // The first line keeps the memo and tags the line already has.
  f.exec(`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZNOTE = 'kept' WHERE Z_PK = 4`);
  const p = split(4, [
    { amount: -4, category: "Coffee Shops", tags: ["Test Tag"] },
    { amount: -2.5, category: "Shopping" },
  ]);
  assert.deepEqual(p.preview.map((l) => [l.memo, l.tags]), [["kept", ["Test Tag", "Vacation"]], [null, []]]);
  f.exec(`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZNOTE = NULL WHERE Z_PK = 4`);
  assert.deepEqual(f.snapshot(), before);
});

test("split: writes what Quicken writes", async () => {
  const before = { rows: f.rows(`SELECT * FROM ZCASHFLOWTRANSACTIONENTRY`), line: line(2), txn: f.row("ZTRANSACTION", 2), tag: f.row("ZTAG", 11) };
  await f.apply(split());
  const after = f.rows(`SELECT * FROM ZCASHFLOWTRANSACTIONENTRY ORDER BY Z_PK`);
  assert.equal(after.length, before.rows.length + 1);

  const txn = f.row("ZTRANSACTION", 2);
  const now = txn.ZMODIFICATIONTIMESTAMP;
  assert.ok(Number(now) > Number(before.txn.ZMODIFICATIONTIMESTAMP));
  assert.deepEqual(txn, { ...before.txn, Z_OPT: Number(before.txn.Z_OPT) + 1, ZMODIFICATIONTIMESTAMP: now, ZUSERMODIFIEDTIMESTAMP: now });
  assert.deepEqual(line(2), { ...before.line, ZAMOUNT: -60, ZNOTE: "first part", Z_OPT: Number(before.line.Z_OPT) + 1, ZMODIFICATIONTIMESTAMP: now });

  const { ZGUID, ...added } = after.at(-1)!;
  assert.match(String(ZGUID), /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/);
  assert.deepEqual(added, {
    Z_PK: 8,
    Z_ENT: 16,
    Z_OPT: 1,
    ZPARENT: 2,
    Z79_PARENT: 80,
    ZSEQUENCENUMBER: 1,
    ZAMOUNT: -24.1,
    ZCATEGORYTAG: 10,
    ZNOTE: "second part",
    ZTRANSFER: null,
    ZSYNCID: null,
    ZDELETIONCOUNT: 0,
    ZMISCFLAGS: 0,
    ZQUICKENID: 100,
    ZCREATIONTIMESTAMP: now,
    ZMODIFICATIONTIMESTAMP: now,
  });
  assert.equal(f.rows(`SELECT Z_MAX AS n FROM Z_PRIMARYKEY WHERE Z_ENT = 16`)[0]!.n, 8);
  assert.deepEqual(f.tagsOn(8), [11]);
  assert.equal(f.row("ZTAG", 11).Z_OPT, Number(before.tag.Z_OPT) + 1);
});

test("split: three lines get their own keys and numbers, and the first can change category and get tags", async () => {
  await f.apply(
    split(2, [
      { amount: -50.05, category: "Shopping", memo: "", tags: ["Vacation"] },
      { amount: -40.05, category: "Groceries" },
      { amount: 6, category: "Coffee Shops" }, // a refund on the same receipt
    ]),
  );
  assert.deepEqual(
    f.rows(`SELECT Z_PK pk, ZSEQUENCENUMBER seq, ZQUICKENID qid, ZAMOUNT amount, ZCATEGORYTAG cat FROM ZCASHFLOWTRANSACTIONENTRY WHERE ZPARENT = 2 ORDER BY 1`),
    [
      { pk: 2, seq: 0, qid: 98, amount: -50.05, cat: 10 },
      { pk: 8, seq: 1, qid: 100, amount: -40.05, cat: 3 },
      { pk: 9, seq: 2, qid: 101, amount: 6, cat: 2 },
    ],
  );
  assert.deepEqual([f.tagsOn(2), f.tagsOn(8), f.tagsOn(9)], [[9], [], []]);
});

test("split: undo restores the line and deletes the new one the way Quicken does; a key is never used twice", async () => {
  const before = line(2);
  await f.apply(split());
  assert.equal(f.lastChange().changes.at(-1)!.pk, 8, "the log knows the new line");
  const added = line(8);
  await f.undoLast();
  const { Z_OPT, ZMODIFICATIONTIMESTAMP, ...restored } = line(2);
  assert.equal(Z_OPT, Number(before.Z_OPT) + 2);
  assert.ok(Number(ZMODIFICATIONTIMESTAMP) > Number(before.ZMODIFICATIONTIMESTAMP));
  assert.deepEqual({ ...restored, Z_OPT: before.Z_OPT, ZMODIFICATIONTIMESTAMP: before.ZMODIFICATIONTIMESTAMP }, before);
  assert.deepEqual(line(8), {
    ...added,
    ZDELETIONCOUNT: 1,
    ZPARENT: null,
    Z79_PARENT: null,
    ZCATEGORYTAG: null,
    Z_OPT: Number(added.Z_OPT) + 1,
    ZMODIFICATIONTIMESTAMP: line(2).ZMODIFICATIONTIMESTAMP,
  });
  assert.deepEqual(f.tagsOn(8), []);

  await f.undoLast(); // undoing the undo splits it again
  assert.equal(line(2).ZAMOUNT, -60);
  assert.equal(line(9).ZAMOUNT, -24.1);
  assert.deepEqual(f.tagsOn(9), [11]);
});

test("split: refuses what doesn't add up or can't be split", () => {
  const [a, b] = LINES as [SplitLine, SplitLine];
  assert.throws(() => split(2, [a, { ...b, amount: -24 }]), /add up to -84, but the transaction is -84.1/);
  assert.throws(() => split(2, [a, { ...b, amount: -24.09 }]), /add up to -84.09/, "one cent off");
  assert.throws(() => split(2, [a, { ...b, amount: -24.101 }]), /whole cents/);
  assert.throws(() => split(2, [{ ...a, amount: -84.1 }, { ...b, amount: 0 }]), /not zero/);
  assert.throws(() => split(2, [a, { ...b, amount: Number.NaN }]), /whole cents/);
  assert.throws(() => split(2, [{ ...a, amount: -84.1 }]), /at least two/);
  assert.throws(() => split(2, [a, { ...b, category: "Transfer:Credit Card Payment" }]), /transfer\/investment category/);
  assert.throws(() => split(2, [{ ...a, category: "Transfer" }, b]), /transfer\/investment category/);
  assert.throws(() => split(2, [a, { ...b, category: "Nope" }]), /No category "Nope"/);
  assert.throws(() => split(2, [a, { ...b, tags: ["Nope"] }]), /No tag "Nope"/);
  assert.throws(() => split(6), /already split/);
  assert.throws(() => split(5), /it's a transfer/);
  assert.throws(() => split(7), /not a register transaction/, "scheduled");
  f.exec(`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZTRANSFER = '5' WHERE Z_PK = 2`);
  assert.throws(() => split(2), /linked to a transfer/);
  f.exec(`
    INSERT INTO ZTAG (Z_PK, Z_ENT, ZNAME, ZINTERNALNAME, ZTYPE) VALUES (12, 76, 'Investments', 'Investments', 0);
    UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZCATEGORYTAG = 12 WHERE Z_PK = 1;
    INSERT INTO Z_PRIMARYKEY VALUES (82, 'InvestmentTransaction', 79, 0);
    UPDATE ZTRANSACTION SET Z_ENT = 82 WHERE Z_PK = 3;
    DELETE FROM ZCASHFLOWTRANSACTIONENTRY WHERE Z_PK = 4;
  `);
  assert.throws(() => split(1), /it's an investment/);
  assert.throws(() => split(3), /not a register transaction/);
  assert.throws(() => split(4), /no category line/);
});

/** Makes a plan, changes the file behind its back, and expects the save to be refused with nothing written. */
async function refused(make: () => ReturnType<typeof split>, behindOurBack: string, message: RegExp) {
  const p = make();
  f.exec(behindOurBack);
  const before = f.snapshot();
  await assert.rejects(f.apply(p), message);
  assert.deepEqual(f.snapshot(), before);
}

test("split: a stale preview saves nothing", async () => {
  for (const [behindOurBack, message] of [
    [`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZAMOUNT = -90 WHERE Z_PK = 2`, /changed since the preview/],
    [`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZCATEGORYTAG = 8 WHERE Z_PK = 2`, /changed since the preview/], // now a transfer
    [`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZNOTE = 'edited' WHERE Z_PK = 2`, /changed since the preview/],
    [`UPDATE ZTRANSACTION SET ZAMOUNT = -90 WHERE Z_PK = 2`, /wouldn't add up/],
    [`DELETE FROM ZTRANSACTION WHERE Z_PK = 2`, /wouldn't add up/],
    [`UPDATE ZTAG SET ZDELETIONCOUNT = 1 WHERE Z_PK = 11`, /tag for transaction 2 no longer exists/],
    [`UPDATE Z_PRIMARYKEY SET Z_MAX = 5 WHERE Z_ENT = 16`, /row counter/],
    [`UPDATE Z_PRIMARYKEY SET Z_MAX = NULL WHERE Z_ENT = 16`, /row counter/],
  ] as const) {
    f = openFixture();
    // "Groceries" and no memo leave the first line's own category and memo as they are.
    await refused(() => split(2, [{ amount: -60, category: "Groceries" }, LINES[1]!]), behindOurBack, message);
  }
});

test("split: undo is refused once the lines were changed in Quicken", async () => {
  for (const [behindOurBack, message] of [
    [`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZNOTE = 'edited' WHERE Z_PK = 8`, /changed since it was added/],
    [`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZCATEGORYTAG = 3 WHERE Z_PK = 8`, /changed since it was added/],
    [`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZAMOUNT = -20 WHERE Z_PK = 8`, /changed since it was added/],
    [`UPDATE ZCASHFLOWTRANSACTIONENTRY SET ZPARENT = NULL WHERE Z_PK = 8`, /changed since it was added/],
    [`DELETE FROM Z_16USERTAGS WHERE Z_16CASHFLOWTRANSACTIONENTRIES = 8`, /changed since it was added/],
    [`INSERT INTO Z_16USERTAGS VALUES (8, 9)`, /changed since it was added/],
    [`UPDATE Z_16USERTAGS SET Z_77USERTAGS = 9 WHERE Z_16CASHFLOWTRANSACTIONENTRIES = 8`, /changed since it was added/],
    [`INSERT INTO ZCASHFLOWTRANSACTIONENTRY (Z_PK, Z_ENT, ZPARENT, ZAMOUNT) VALUES (20, 16, 2, -5)`, /wouldn't add up/],
  ] as const) {
    f = openFixture();
    await f.apply(split());
    await refused(() => planUndo(f.lastChange()), behindOurBack, message);
  }
});

test("split: refused when the data model lacks something new lines need", async () => {
  const p = split();
  const memo = f.plan((db, schema, tags) => planMemo(db, schema, tags, { transactionIds: [3], memo: "test memo" }));
  for (const [breakIt, message] of [
    ...["Z_ENT", "ZDELETIONCOUNT", "ZMISCFLAGS", "ZQUICKENID", "ZSEQUENCENUMBER", "ZCREATIONTIMESTAMP", "ZAMOUNT", "ZGUID", "ZNOTE", "Z79_PARENT"].map(
      (c) => [`ALTER TABLE ZCASHFLOWTRANSACTIONENTRY DROP COLUMN ${c}`, new RegExp(`Splitting isn't supported.*missing column ZCASHFLOWTRANSACTIONENTRY.${c}`)] as const,
    ),
    [`ALTER TABLE Z_PRIMARYKEY DROP COLUMN Z_MAX`, /Splitting isn't supported.*missing column Z_PRIMARYKEY.Z_MAX/],
    [`DROP TABLE Z_16USERTAGS`, /Splitting isn't supported.*no table linking/],
  ] as const) {
    f = openFixture();
    f.exec(breakIt);
    assert.throws(() => split(), message);
    await assert.rejects(f.apply(p), message);
    await f.apply(memo); // memos don't need any of that
  }
});

test("edit_transactions: one save and one undo for different edits, all or nothing", async () => {
  const state = () => [line(2).ZCATEGORYTAG, f.row("ZTRANSACTION", 2).ZNOTE, f.tagsOn(2), f.row("ZTRANSACTION", 3).ZNOTE, line(4).ZAMOUNT];
  const before = state();
  const p = edits(
    { transactionId: 2, category: "Shopping", memo: "test memo", addTags: ["Test Tag"] },
    { transactionId: 3, memo: "another" },
    { transactionId: 4, memo: "in two", split: [{ amount: -4, category: "Coffee Shops" }, { amount: -2.5, category: "Shopping" }] },
  );
  assert.equal(p.summary, "Edit 3 transactions");
  assert.deepEqual(p.preview.map((r) => [r.transactionId, r.field]), [[2, "category"], [2, "memo"], [2, "tags"], [3, "memo"], [4, "split"], [4, "split"], [4, "memo"]]);

  const untouched = f.snapshot();
  const stale = { ...p, changes: p.changes.map((c) => (c.transactionId === 3 ? { ...c, before: "old" } : c)) };
  await assert.rejects(f.apply(stale), /changed since the preview/);
  assert.deepEqual(f.snapshot(), untouched);

  const opt = Number(f.row("ZTRANSACTION", 2).Z_OPT);
  await f.apply(p);
  assert.deepEqual(state(), [10, "test memo", [11], "another", -4]);
  assert.equal(f.row("ZTRANSACTION", 2).Z_OPT, opt + 1, "once per save");
  await f.undoLast();
  assert.deepEqual(state(), before);
});

test("edit_transactions: the lines of a split, and entries that contradict each other", () => {
  const p = edits({ transactionId: 6, splitId: 6, addTags: ["Vacation"] }, { transactionId: 6, splitId: 7, category: "Groceries", memo: "both" });
  assert.deepEqual(p.changes.map((c) => [c.table, c.pk]), [["USERTAGS", 6], ["ZCASHFLOWTRANSACTIONENTRY", 7], ["ZTRANSACTION", 6]]);
  assert.equal(p.summary, "Edit 1 transaction");

  const twice = /listed more than once/;
  assert.throws(() => edits({ transactionId: 2, memo: "a" }, { transactionId: 2, category: "Shopping" }), twice);
  assert.throws(() => edits({ transactionId: 6, splitId: 6, addTags: ["Vacation"] }, { transactionId: 6, splitId: 6, category: "Shopping" }), twice);
  assert.throws(() => edits({ transactionId: 6, splitId: 6, addTags: ["Vacation"] }, { transactionId: 6, memo: "a" }), twice);
  assert.throws(() => edits({ transactionId: 6, splitId: 6, memo: "a" }, { transactionId: 6, splitId: 7, memo: "b" }), twice);
  const onLines = /put the categories and tags on its lines/;
  assert.throws(() => edits({ transactionId: 2, category: "Shopping", split: LINES }), onLines);
  assert.throws(() => edits({ transactionId: 2, addTags: ["Vacation"], split: LINES }), onLines);
  assert.throws(() => edits({ transactionId: 2, removeTags: ["Vacation"], split: LINES }), onLines);
  assert.throws(() => edits({ transactionId: 2, splitId: 2, split: LINES }), onLines);

  const skipped = edits({ transactionId: 1 }, { transactionId: 5, addTags: ["Vacation"], category: "Shopping" });
  assert.equal(skipped.changes.length, 0);
  assert.deepEqual(skipped.skipped.map((s) => s.reason.split(":")[0]), ["no change was given for it", "category", "tags"]);
});

test("edit_transactions: preview and undo preview through the server", async () => {
  const server = await f.connect();
  const before = f.snapshot();
  const res = await server.call("edit_transactions", {
    edits: [
      { transaction_id: 1, category: "Shopping", memo: "test memo", add_tags: ["Test Tag"] },
      { transaction_id: 4, remove_tags: ["Vacation"] },
      { transaction_id: 6, split_id: 7, category: "Groceries" },
      { transaction_id: 2, split: LINES },
    ],
  });
  assert.equal(res.status, "preview");
  assert.deepEqual(
    res.changes.map((c: Record<string, unknown>) => [c.transactionId, c.field, c.to ?? c.amount]),
    [
      [1, "category", "Shopping"],
      [1, "memo", "test memo"],
      [1, "tags", ["Test Tag"]],
      [4, "tags", []],
      [6, "category", "Food & Dining:Groceries"],
      [2, "split", -60],
      [2, "split", -24.1],
    ],
  );
  assert.deepEqual(f.snapshot(), before);

  await f.apply(split());
  const undo = await server.call("undo_change", {});
  assert.deepEqual(undo.changes.at(-1), {
    transactionId: 2,
    field: "LINE",
    remove: { amount: -24.1, categoryId: 10, note: "second part", tagIds: [11], sequence: 1 },
  });
  assert.deepEqual(undo.changes[0], { transactionId: 2, field: "ZAMOUNT", restore: -84.1 });
  await server.close();
});
