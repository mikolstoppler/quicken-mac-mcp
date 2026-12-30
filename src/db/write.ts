import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { all, get, nowCoreData, openDatabase, resolveDataFile, roundCents } from "./coredata.js";
import { getTransaction, matchCategories, type Category, type Split, type TagIndex, type UserTag } from "./read.js";
import { loadSchema, type Schema } from "./schema.js";
import { appendChange, backupDataFile, type ChangeRecord, type FieldChange, type NewLine } from "../storage.js";
import { openInQuicken, openState, quitQuicken, type OpenState } from "../quicken/process.js";

/**
 * HOW EDITS STAY IN SYNC WITH QUICKEN CLOUD
 *
 * Tested on Quicken 9.3.1 with sync on: when Quicken syncs, the cloud sends back recently
 * changed records and Quicken keeps whichever copy has the newer ZMODIFICATIONTIMESTAMP.
 * So every edit must, in one SQLite transaction while Quicken is closed:
 *   1. change the field,
 *   2. bump Z_OPT on every changed row (and on the parent transaction),
 *   3. set ZMODIFICATIONTIMESTAMP = now on those rows, and ZUSERMODIFIEDTIMESTAMP = now on the transaction.
 * Skip step 3 and sync silently reverts the edit. Done right, Quicken pushes it to the cloud.
 *
 * TAGS: a tag is one row in a table linking split lines to tags. When you add or remove one by hand,
 * Quicken 9.4.0 inserts or deletes that row, treats the split line and its transaction as changed
 * (steps 2 and 3), and bumps Z_OPT on the tag itself without touching its timestamps.
 *
 * SPLITS: Quicken 9.4.0 shrinks the existing line and inserts another with the next key from
 * Z_PRIMARYKEY, the next ZQUICKENID, its own GUID and the next sequence number. A line it deletes
 * stays in the table with ZDELETIONCOUNT = 1 and its parent, category and tags cleared, so undo
 * does the same. No split line is ever removed from the table here.
 */

export interface Plan {
  summary: string;
  changes: FieldChange[];
  preview: Array<Record<string, unknown>>;
  skipped: Array<{ transactionId: number; reason: string }>;
}

export function resolveCategory(tags: TagIndex, input: string | number): Category {
  if (typeof input === "number" || /^\d+$/.test(String(input))) {
    const c = tags.categories.get(Number(input));
    if (!c) throw new Error(`No category with id ${input}.`);
    return c;
  }
  const q = String(input).trim().toLowerCase();
  const all = [...tags.categories.values()];
  const exact = all.filter((c) => c.path.toLowerCase() === q);
  const matches = exact.length ? exact : all.filter((c) => c.name.toLowerCase() === q);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`"${input}" is ambiguous: ${matches.map((c) => c.path).join(", ")}. Use the full path.`);
  }
  const near = matchCategories(tags, q.split(":")[0]!).slice(0, 8).map((c) => c.path);
  throw new Error(
    `No category "${input}".${near.length ? ` Did you mean: ${near.join(", ")}?` : " Use list_categories to see the names."} New categories must be created in Quicken.`,
  );
}

function resolveAssignable(tags: TagIndex, input: string | number): Category {
  const c = resolveCategory(tags, input);
  if (c.kind === "transfer" || c.kind === "investment") {
    throw new Error(`"${c.path}" is a transfer/investment category. Those can't be assigned with this tool.`);
  }
  return c;
}

export function planRecategorize(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  args: { transactionIds: number[]; category: string | number; splitId?: number },
): Plan {
  const target = resolveAssignable(tags, args.category);
  const plan: Plan = { summary: `Recategorize to ${target.path}`, changes: [], preview: [], skipped: [] };

  for (const id of [...new Set(args.transactionIds)]) {
    const t = getTransaction(db, schema, tags, id);
    if (!t) {
      plan.skipped.push({ transactionId: id, reason: "not found (or not a register transaction)" });
      continue;
    }
    let split = t.splits[0];
    if (t.splits.length > 1) {
      split = args.splitId !== undefined ? t.splits.find((s) => s.id === args.splitId) : undefined;
      if (!split) {
        plan.skipped.push({
          transactionId: id,
          reason: `split transaction with ${t.splits.length} lines; pass split_id (one of ${t.splits.map((s) => s.id).join(", ")})`,
        });
        continue;
      }
    }
    if (!split) {
      plan.skipped.push({ transactionId: id, reason: "transaction has no category line" });
      continue;
    }
    if (split.categoryKind === "transfer" || split.categoryKind === "investment") {
      plan.skipped.push({ transactionId: id, reason: `it's a ${split.categoryKind} (${split.category}); change it in Quicken` });
      continue;
    }
    if (split.categoryId === target.id) {
      plan.skipped.push({ transactionId: id, reason: `already ${target.path}` });
      continue;
    }
    plan.changes.push({
      table: "ZCASHFLOWTRANSACTIONENTRY",
      pk: split.id,
      column: "ZCATEGORYTAG",
      before: split.categoryId,
      after: target.id,
      transactionId: id,
    });
    plan.preview.push({
      transactionId: id,
      date: t.date,
      account: t.account,
      payee: t.payee,
      amount: split.amount,
      from: split.category ?? "(none)",
      to: target.path,
    });
  }
  return plan;
}

export function planMemo(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  args: { transactionIds: number[]; memo: string; mode?: "replace" | "append" },
): Plan {
  const plan: Plan = { summary: `Set memo`, changes: [], preview: [], skipped: [] };
  for (const id of [...new Set(args.transactionIds)]) {
    const t = getTransaction(db, schema, tags, id);
    if (!t) {
      plan.skipped.push({ transactionId: id, reason: "not found (or not a register transaction)" });
      continue;
    }
    const before = t.memo ?? null;
    const raw = args.mode === "append" && before ? `${before} ${args.memo}` : args.memo;
    const after = raw.trim() === "" ? null : raw;
    if (after === before) {
      plan.skipped.push({ transactionId: id, reason: "memo already matches" });
      continue;
    }
    plan.changes.push({ table: "ZTRANSACTION", pk: id, column: "ZNOTE", before, after, transactionId: id });
    plan.preview.push({ transactionId: id, date: t.date, payee: t.payee, amount: t.amount, from: before, to: after });
  }
  return plan;
}

/** Finds existing tags by name. Tags deleted in Quicken stay in the table for a while, so they're left out. */
function resolveTags(db: DatabaseSync, tags: TagIndex, names: string[] = []): UserTag[] {
  const live = (t: UserTag) => !!get(db, `SELECT 1 FROM ZTAG WHERE Z_PK = ? AND coalesce(ZDELETIONCOUNT, 0) = 0`, t.id);
  const found = names.map((name) => {
    const q = name.trim().toLowerCase();
    const matches = [...tags.userTags.values()].filter((t) => t.name.toLowerCase() === q && live(t));
    if (matches.length > 1) throw new Error(`Several tags are named "${name}". Rename one in Quicken first.`);
    if (!matches[0]) throw new Error(`No tag "${name}". Use list_tags to see the names. New tags must be created in Quicken.`);
    return matches[0];
  });
  return [...new Set(found)];
}

/** Why a split line can't be edited here, or null if it can. */
function lineProblem(db: DatabaseSync, line: Split): string | null {
  if (line.categoryKind === "transfer") return `it's a transfer (${line.category}); change it in Quicken`;
  if (line.categoryKind === "investment") return `it's an investment (${line.category}); change it in Quicken`;
  // A transfer's line points at its other half here, whatever its category is.
  const row = get<{ link: string | null }>(db, `SELECT ZTRANSFER AS link FROM ZCASHFLOWTRANSACTIONENTRY WHERE Z_PK = ?`, line.id);
  return row?.link ? "it's linked to a transfer in another account; change it in Quicken" : null;
}

function requireSupport(what: string, problems: string[]): void {
  if (problems.length) throw new Error(`${what} isn't supported with this Quicken data model (${problems.join(", ")}).`);
}

/** Adds and removes tags on one split line of each transaction. Tags not named are kept. */
export function planTags(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  args: { transactionIds: number[]; add?: string[]; remove?: string[]; splitId?: number },
): Plan {
  requireSupport("Tag editing", schema.tagProblems);
  const join = schema.userTagJoin!;
  const add = resolveTags(db, tags, args.add);
  const remove = resolveTags(db, tags, args.remove);
  if (!add.length && !remove.length) throw new Error("Name at least one tag to add or remove.");
  const both = add.find((t) => remove.includes(t));
  if (both) throw new Error(`"${both.name}" is in both add and remove.`);

  const summary = [...add.map((t) => `add tag ${t.name}`), ...remove.map((t) => `remove tag ${t.name}`)].join(", ");
  const plan: Plan = { summary: summary[0]!.toUpperCase() + summary.slice(1), changes: [], preview: [], skipped: [] };

  for (const id of [...new Set(args.transactionIds)]) {
    const t = getTransaction(db, schema, tags, id);
    if (!t) {
      plan.skipped.push({ transactionId: id, reason: "not found (or not a register transaction)" });
      continue;
    }
    const line = args.splitId !== undefined ? t.splits.find((s) => s.id === args.splitId) : t.splits.length === 1 ? t.splits[0] : undefined;
    if (!line) {
      plan.skipped.push({
        transactionId: id,
        reason: t.splits.length
          ? `pass split_id to say which line (one of ${t.splits.map((s) => s.id).join(", ")})`
          : "transaction has no category line",
      });
      continue;
    }
    const problem = lineProblem(db, line);
    if (problem) {
      plan.skipped.push({ transactionId: id, reason: problem });
      continue;
    }
    const current = new Set(
      all<{ tag: number }>(db, `SELECT ${join.tagColumn} AS tag FROM ${join.table} WHERE ${join.entryColumn} = ?`, line.id).map((r) => r.tag),
    );
    const adding = add.filter((a) => !current.has(a.id));
    const removing = remove.filter((r) => current.has(r.id));
    if (!adding.length && !removing.length) {
      plan.skipped.push({ transactionId: id, reason: "tags already match" });
      continue;
    }
    const change = { table: "USERTAGS", pk: line.id, column: "TAG", transactionId: id } as const;
    plan.changes.push(
      ...adding.map((a) => ({ ...change, before: null, after: a.id })),
      ...removing.map((r) => ({ ...change, before: r.id, after: null })),
    );
    plan.preview.push({
      transactionId: id,
      date: t.date,
      account: t.account,
      payee: t.payee,
      amount: line.amount,
      from: [...line.tags].sort(),
      to: [...line.tags.filter((name) => !removing.some((r) => r.name === name)), ...adding.map((a) => a.name)].sort(),
    });
  }
  return plan;
}

export interface SplitLine {
  amount: number;
  category: string;
  memo?: string;
  tags?: string[];
}

const cents = (n: number) => Math.round(n * 100);

/** Splits an unsplit transaction. The first line keeps the existing row, with its memo and tags; the others are new rows. */
export function planSplit(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  args: { transactionId: number; lines: SplitLine[] },
): Plan {
  requireSupport("Splitting", schema.splitProblems);
  const id = args.transactionId;
  const t = getTransaction(db, schema, tags, id);
  if (!t) throw new Error(`Transaction ${id} not found (or not a register transaction).`);
  if (t.splits.length > 1) throw new Error(`Transaction ${id} is already split. Change its lines in Quicken.`);
  const line = t.splits[0];
  if (!line) throw new Error(`Transaction ${id} has no category line.`);
  const problem = lineProblem(db, line);
  if (problem) throw new Error(`Transaction ${id} can't be split here: ${problem}.`);

  if (args.lines.length < 2) throw new Error("A split needs at least two lines.");
  for (const { amount } of args.lines) {
    if (amount === 0 || roundCents(amount) !== amount) {
      throw new Error(`${amount} can't be the amount of a line: use whole cents, and not zero.`);
    }
  }
  const sum = args.lines.reduce((n, l) => n + cents(l.amount), 0);
  if (sum !== cents(t.amount)) {
    throw new Error(`The lines add up to ${sum / 100}, but the transaction is ${t.amount}. Spending is negative.`);
  }

  const lines = args.lines.map((l) => ({
    amount: roundCents(l.amount),
    category: resolveAssignable(tags, l.category),
    memo: l.memo?.trim() ? l.memo : null,
    tags: resolveTags(db, tags, l.tags),
  }));
  const first = lines[0]!;
  const added = lines.slice(1);
  if (args.lines[0]!.memo === undefined) first.memo = line.memo;

  const plan: Plan = { summary: `Split into ${lines.length} lines`, changes: [], preview: [], skipped: [] };
  const change = { table: "ZCASHFLOWTRANSACTIONENTRY", pk: line.id, transactionId: id } as const;
  const stored = get<{ amount: number | null; last: number | null }>(
    db,
    `SELECT ZAMOUNT AS amount, ZSEQUENCENUMBER AS last FROM ZCASHFLOWTRANSACTIONENTRY WHERE Z_PK = ?`,
    line.id,
  )!;
  // Category and memo are listed even when they stay the same, so a stale preview is noticed.
  plan.changes.push(
    { ...change, column: "ZAMOUNT", before: stored.amount, after: first.amount },
    { ...change, column: "ZCATEGORYTAG", before: line.categoryId, after: first.category.id },
    { ...change, column: "ZNOTE", before: line.memo, after: first.memo },
  );
  if (first.tags.length) {
    plan.changes.push(...planTags(db, schema, tags, { transactionIds: [id], add: first.tags.map((tag) => tag.name) }).changes);
  }
  added.forEach((l, i) => {
    const row: NewLine = {
      amount: l.amount,
      categoryId: l.category.id,
      note: l.memo,
      tagIds: l.tags.map((tag) => tag.id),
      sequence: (stored.last ?? 0) + i + 1,
    };
    plan.changes.push({ ...change, pk: 0, column: "LINE", before: null, after: JSON.stringify(row) });
  });
  plan.preview = lines.map((l) => ({
    transactionId: id,
    date: t.date,
    account: t.account,
    payee: t.payee,
    total: t.amount,
    amount: l.amount,
    category: l.category.path,
    memo: l.memo,
    tags: [...new Set([...(l === first ? line.tags : []), ...l.tags.map((tag) => tag.name)])].sort(),
  }));
  return plan;
}

export interface Edit {
  transactionId: number;
  category?: string;
  memo?: string;
  addTags?: string[];
  removeTags?: string[];
  /** For a split transaction: the line the category and tags go on. */
  splitId?: number;
  /** Split it into these lines. Categories and tags then go on the lines. */
  split?: SplitLine[];
}

/** Different edits to many transactions as one plan, so they're saved, and undone, together. */
export function planEdits(db: DatabaseSync, schema: Schema, tags: TagIndex, edits: Edit[]): Plan {
  const plan: Plan = { summary: "", changes: [], preview: [], skipped: [] };
  const seen = new Map<number, Edit[]>();
  for (const e of edits) seen.set(e.transactionId, [...(seen.get(e.transactionId) ?? []), e]);
  for (const [id, same] of seen) {
    const lines = new Set(same.map((e) => e.splitId));
    if (same.length > 1 && (lines.size < same.length || lines.has(undefined) || same.filter((e) => e.memo !== undefined).length > 1)) {
      throw new Error(`Transaction ${id} is listed more than once. Only do that for the lines of a split: each with its own split_id, and the memo once.`);
    }
  }

  for (const e of edits) {
    const transactionIds = [e.transactionId];
    const hasTags = !!(e.addTags?.length || e.removeTags?.length);
    const parts: Array<[string, Plan]> = [];
    if (e.split) {
      if (e.category !== undefined || hasTags || e.splitId !== undefined) {
        throw new Error(`Transaction ${e.transactionId}: with split, put the categories and tags on its lines.`);
      }
      parts.push(["split", planSplit(db, schema, tags, { transactionId: e.transactionId, lines: e.split })]);
    }
    if (e.category !== undefined) {
      parts.push(["category", planRecategorize(db, schema, tags, { transactionIds, category: e.category, splitId: e.splitId })]);
    }
    if (e.memo !== undefined) parts.push(["memo", planMemo(db, schema, tags, { transactionIds, memo: e.memo })]);
    if (hasTags) {
      parts.push(["tags", planTags(db, schema, tags, { transactionIds, add: e.addTags, remove: e.removeTags, splitId: e.splitId })]);
    }
    if (!parts.length) plan.skipped.push({ transactionId: e.transactionId, reason: "no change was given for it" });
    for (const [field, p] of parts) {
      plan.changes.push(...p.changes);
      plan.preview.push(...p.preview.map((row) => ({ field, ...row })));
      plan.skipped.push(...p.skipped.map((s) => ({ ...s, reason: `${field}: ${s.reason}` })));
    }
  }
  const n = new Set(plan.changes.map((c) => c.transactionId)).size;
  plan.summary = `Edit ${n} transaction${n === 1 ? "" : "s"}`;
  return plan;
}

/** The reverse of a logged change set. Applied with the same steps, so the undo syncs too. */
export function planUndo(rec: ChangeRecord, tags?: TagIndex): Plan {
  const tagName = (id: FieldChange["before"]) => tags?.userTags.get(Number(id))?.name ?? id;
  return {
    summary: `Undo: ${rec.summary}`,
    changes: rec.changes.map((c) => ({ ...c, before: c.after, after: c.before })).reverse(),
    preview: rec.changes.map((c) => {
      const row = { transactionId: c.transactionId, field: c.column };
      if (c.table === "USERTAGS") return { ...row, ...(c.before === null ? { remove: tagName(c.after) } : { restore: tagName(c.before) }) };
      if (c.column === "LINE") return { ...row, [c.before === null ? "remove" : "restore"]: JSON.parse(String(c.after ?? c.before)) };
      return { ...row, restore: c.before };
    }),
    skipped: [],
  };
}

export interface ApplyOptions {
  /** Ask Quicken to quit (normally) if it has the file open. Only works for the same macOS user. */
  quitQuicken?: boolean;
  /** Reopen the file in Quicken afterwards if this call quit it. */
  reopen?: boolean;
  /** For tests: replaces the "is Quicken open?" check. */
  checkOpen?: (bundle: string) => Promise<OpenState>;
  undoOf?: string;
}

export interface ApplyResult {
  applied: number;
  changeId: string;
  backup: string;
  quitQuicken: boolean;
  reopenedQuicken: boolean;
}

/** Links a tag to a split line, or unlinks it. False if the file no longer holds what was previewed. */
function changeTag(db: DatabaseSync, join: NonNullable<Schema["userTagJoin"]>, c: FieldChange): boolean {
  const res =
    c.after === null
      ? db.prepare(`DELETE FROM ${join.table} WHERE ${join.entryColumn} = ? AND ${join.tagColumn} = ?`).run(c.pk, c.before)
      : db
          .prepare(
            `INSERT INTO ${join.table} (${join.entryColumn}, ${join.tagColumn})
             SELECT e.Z_PK, t.Z_PK FROM ZCASHFLOWTRANSACTIONENTRY e, ZTAG t
              WHERE e.Z_PK = ? AND e.ZPARENT = ? AND t.Z_PK = ? AND coalesce(t.ZDELETIONCOUNT, 0) = 0
                AND NOT EXISTS (SELECT 1 FROM ${join.table} j WHERE j.${join.entryColumn} = e.Z_PK AND j.${join.tagColumn} = t.Z_PK)`,
          )
          .run(c.pk, c.transactionId, c.after);
  return Number(res.changes) === 1;
}

/** Adds a split line the way Quicken does and returns its key. */
function insertLine(db: DatabaseSync, schema: Schema, parent: number, line: NewLine, now: number): number {
  const ent = schema.ent.cashFlowTransactionEntry;
  const next = get<{ row: number; key: number; quickenId: number }>(
    db,
    `SELECT coalesce(max(Z_PK), 0) + 1 AS row, coalesce(max(ZQUICKENID), 0) + 1 AS quickenId,
            coalesce((SELECT Z_MAX FROM Z_PRIMARYKEY WHERE Z_ENT = ?), 0) + 1 AS key
       FROM ZCASHFLOWTRANSACTIONENTRY`,
    ent,
  )!;
  if (next.key < next.row) {
    throw new Error("Quicken's own row counter doesn't match its split lines. Nothing was saved.");
  }
  const values: Record<string, string | number | null> = {
    Z_PK: next.key,
    Z_ENT: ent,
    Z_OPT: 1,
    ZDELETIONCOUNT: 0,
    ZMISCFLAGS: 0,
    ZQUICKENID: next.quickenId,
    ZSEQUENCENUMBER: line.sequence,
    ZCATEGORYTAG: line.categoryId,
    ZPARENT: parent,
    [`Z${schema.ent.transaction}_PARENT`]: schema.ent.cashFlowTransaction,
    ZCREATIONTIMESTAMP: now,
    ZMODIFICATIONTIMESTAMP: now,
    ZAMOUNT: line.amount,
    ZGUID: randomUUID().toUpperCase(),
    ZNOTE: line.note,
  };
  const names = Object.keys(values);
  db.prepare(`INSERT INTO ZCASHFLOWTRANSACTIONENTRY (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(
    ...Object.values(values),
  );
  db.prepare(`UPDATE Z_PRIMARYKEY SET Z_MAX = ? WHERE Z_ENT = ?`).run(next.key, ent);
  return next.key;
}

/** Deletes a split line this tool added, the way Quicken does. False if it was changed since. */
function deleteLine(db: DatabaseSync, schema: Schema, pk: number, parent: number, line: NewLine, now: number): boolean {
  const join = schema.userTagJoin!;
  const linked = all<{ tag: number }>(db, `SELECT ${join.tagColumn} AS tag FROM ${join.table} WHERE ${join.entryColumn} = ?`, pk);
  if (linked.length !== line.tagIds.length || !linked.every((l) => line.tagIds.includes(l.tag))) return false;
  const res = db
    .prepare(
      `UPDATE ZCASHFLOWTRANSACTIONENTRY
          SET ZDELETIONCOUNT = 1, ZPARENT = NULL, Z${schema.ent.transaction}_PARENT = NULL, ZCATEGORYTAG = NULL,
              Z_OPT = coalesce(Z_OPT, 0) + 1, ZMODIFICATIONTIMESTAMP = ?
        WHERE Z_PK = ? AND ZPARENT = ? AND ZCATEGORYTAG = ? AND ZAMOUNT = ? AND ZNOTE IS ?`,
    )
    .run(now, pk, parent, line.categoryId, line.amount, line.note);
  db.prepare(`DELETE FROM ${join.table} WHERE ${join.entryColumn} = ?`).run(pk);
  return Number(res.changes) === 1;
}

export async function applyPlan(filePath: string, plan: Plan, opts: ApplyOptions = {}): Promise<ApplyResult> {
  if (!plan.changes.length) throw new Error("Nothing to change.");
  const { bundle, dataFile } = resolveDataFile(filePath);

  // 1. Quicken must not have the file open: it keeps the data in memory and would overwrite us.
  const state = await (opts.checkOpen ?? openState)(bundle);
  let quit = false;
  if (state.fileInUse) {
    if (!opts.quitQuicken || !state.canQuit || !state.holder) {
      throw new QuickenOpenError(state);
    }
    await quitQuicken(state.holder);
    quit = true;
  }

  // 2. Back up first.
  const backup = backupDataFile(bundle, dataFile);

  // 3. Apply all changes in one transaction, checking each row still holds the previewed value.
  const changes = plan.changes.map((c) => ({ ...c })); // a new split line gets its key here, for the log
  const db = openDatabase(dataFile, { write: true });
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const schema = loadSchema(db);
      requireSupport("Editing", schema.writeProblems);
      if (plan.changes.some((c) => c.table === "USERTAGS")) requireSupport("Tag editing", schema.tagProblems);
      if (plan.changes.some((c) => c.column === "LINE")) requireSupport("Splitting", schema.splitProblems);

      const now = nowCoreData();
      const touchedRows = new Map<string, { table: string; pk: number }>();
      const touchedTxns = new Set<number>();
      const touchedTags = new Set<number>();
      const resized = new Set<number>(); // transactions whose split lines must be added up again

      for (const c of changes) {
        if (c.column === "LINE") {
          const line = JSON.parse(String(c.after ?? c.before)) as NewLine;
          if (c.after === null) {
            if (!deleteLine(db, schema, c.pk, c.transactionId, line, now)) {
              throw new Error(
                `A split line of transaction ${c.transactionId} changed since it was added. Nothing was saved; change it in Quicken.`,
              );
            }
          } else {
            c.pk = insertLine(db, schema, c.transactionId, line, now);
            for (const tag of line.tagIds) {
              if (!changeTag(db, schema.userTagJoin!, { ...c, table: "USERTAGS", column: "TAG", before: null, after: tag })) {
                throw new Error(`A tag for transaction ${c.transactionId} no longer exists. Nothing was saved; preview again.`);
              }
            }
          }
          for (const tag of line.tagIds) touchedTags.add(tag);
          touchedTxns.add(c.transactionId);
          resized.add(c.transactionId);
          continue;
        }
        if (c.table === "USERTAGS") {
          if (!changeTag(db, schema.userTagJoin!, c)) {
            throw new Error(
              `The tags of transaction ${c.transactionId} changed since the preview (or it no longer exists). Nothing was saved; preview again.`,
            );
          }
          touchedRows.set(`ZCASHFLOWTRANSACTIONENTRY:${c.pk}`, { table: "ZCASHFLOWTRANSACTIONENTRY", pk: c.pk });
          touchedTxns.add(c.transactionId);
          touchedTags.add(Number(c.after ?? c.before));
          continue;
        }
        const res = db
          .prepare(`UPDATE ${c.table} SET ${c.column} = ? WHERE Z_PK = ? AND ${c.column} IS ?`)
          .run(c.after as never, c.pk, c.before as never);
        if (Number(res.changes) !== 1) {
          throw new Error(
            `Transaction ${c.transactionId} changed since the preview (or no longer exists). Nothing was saved; preview again.`,
          );
        }
        touchedRows.set(`${c.table}:${c.pk}`, { table: c.table, pk: c.pk });
        touchedTxns.add(c.transactionId);
        if (c.column === "ZAMOUNT") resized.add(c.transactionId);
      }
      for (const id of touchedTxns) touchedRows.set(`ZTRANSACTION:${id}`, { table: "ZTRANSACTION", pk: id });

      for (const { table, pk } of touchedRows.values()) {
        db.prepare(`UPDATE ${table} SET Z_OPT = coalesce(Z_OPT, 0) + 1, ZMODIFICATIONTIMESTAMP = ? WHERE Z_PK = ?`).run(now, pk);
      }
      for (const id of touchedTxns) {
        db.prepare(`UPDATE ZTRANSACTION SET ZUSERMODIFIEDTIMESTAMP = ? WHERE Z_PK = ?`).run(now, id);
      }
      for (const id of touchedTags) db.prepare(`UPDATE ZTAG SET Z_OPT = coalesce(Z_OPT, 0) + 1 WHERE Z_PK = ?`).run(id);
      for (const id of resized) {
        const sum = get<{ total: number; lines: number }>(
          db,
          `SELECT t.ZAMOUNT AS total, (SELECT sum(ZAMOUNT) FROM ZCASHFLOWTRANSACTIONENTRY WHERE ZPARENT = t.Z_PK) AS lines
             FROM ZTRANSACTION t WHERE t.Z_PK = ?`,
          id,
        );
        if (!sum || cents(sum.total) !== cents(sum.lines)) {
          throw new Error(`The split lines of transaction ${id} wouldn't add up to its amount. Nothing was saved; change it in Quicken.`);
        }
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    const check = all<{ quick_check: string }>(db, "PRAGMA quick_check");
    if (check[0]?.quick_check !== "ok") {
      throw new Error(`Database check failed after the edit (${JSON.stringify(check)}). Restore from backup: ${backup}`);
    }
  } finally {
    db.close();
  }

  // 4. Log for list_changes / undo.
  const changeId = randomUUID().slice(0, 8);
  appendChange({
    id: changeId,
    at: new Date().toISOString(),
    file: bundle,
    summary: plan.summary,
    backup,
    changes,
    ...(opts.undoOf ? { undoOf: opts.undoOf } : {}),
  });

  // 5. Reopen Quicken if we closed it; it will push the edits to Quicken Cloud on its next sync.
  let reopened = false;
  if (quit && opts.reopen !== false) {
    await openInQuicken(bundle);
    reopened = true;
  }
  return { applied: plan.changes.length, changeId, backup, quitQuicken: quit, reopenedQuicken: reopened };
}

export class QuickenOpenError extends Error {
  constructor(public state: OpenState) {
    super(
      state.canQuit
        ? `${state.message} Call again with quit_quicken: true to have it quit Quicken normally (it saves first), apply the change, and reopen it.`
        : state.message,
    );
  }
}
