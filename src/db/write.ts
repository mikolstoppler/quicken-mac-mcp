import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { all, get, nowCoreData, openDatabase, resolveDataFile } from "./coredata.js";
import { getTransaction, matchCategories, type Category, type Split, type TagIndex, type UserTag } from "./read.js";
import { loadSchema, type Schema } from "./schema.js";
import { appendChange, backupDataFile, type ChangeRecord, type FieldChange } from "../storage.js";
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

export function planRecategorize(
  db: DatabaseSync,
  schema: Schema,
  tags: TagIndex,
  args: { transactionIds: number[]; category: string | number; splitId?: number },
): Plan {
  const target = resolveCategory(tags, args.category);
  if (target.kind === "transfer" || target.kind === "investment") {
    throw new Error(`"${target.path}" is a transfer/investment category. Those can't be assigned with this tool.`);
  }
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

/** The reverse of a logged change set. Applied with the same steps, so the undo syncs too. */
export function planUndo(rec: ChangeRecord, tags?: TagIndex): Plan {
  const tagName = (id: FieldChange["before"]) => tags?.userTags.get(Number(id))?.name ?? id;
  return {
    summary: `Undo: ${rec.summary}`,
    changes: rec.changes.map((c) => ({ ...c, before: c.after, after: c.before })).reverse(),
    preview: rec.changes.map((c) =>
      c.table === "USERTAGS"
        ? { transactionId: c.transactionId, field: c.column, ...(c.before === null ? { remove: tagName(c.after) } : { restore: tagName(c.before) }) }
        : { transactionId: c.transactionId, field: c.column, restore: c.before },
    ),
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
  const db = openDatabase(dataFile, { write: true });
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const schema = loadSchema(db);
      requireSupport("Editing", schema.writeProblems);
      if (plan.changes.some((c) => c.table === "USERTAGS")) requireSupport("Tag editing", schema.tagProblems);

      const now = nowCoreData();
      const touchedRows = new Map<string, { table: string; pk: number }>();
      const touchedTxns = new Set<number>();
      const touchedTags = new Set<number>();

      for (const c of plan.changes) {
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
      }
      for (const id of touchedTxns) touchedRows.set(`ZTRANSACTION:${id}`, { table: "ZTRANSACTION", pk: id });

      for (const { table, pk } of touchedRows.values()) {
        db.prepare(`UPDATE ${table} SET Z_OPT = coalesce(Z_OPT, 0) + 1, ZMODIFICATIONTIMESTAMP = ? WHERE Z_PK = ?`).run(now, pk);
      }
      for (const id of touchedTxns) {
        db.prepare(`UPDATE ZTRANSACTION SET ZUSERMODIFIEDTIMESTAMP = ? WHERE Z_PK = ?`).run(now, id);
      }
      for (const id of touchedTags) db.prepare(`UPDATE ZTAG SET Z_OPT = coalesce(Z_OPT, 0) + 1 WHERE Z_PK = ?`).run(id);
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
    changes: plan.changes,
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
