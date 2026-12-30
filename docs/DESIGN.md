# Design notes

How quicken-mac-mcp reads and edits a Quicken for Mac data file safely, and the experiments
behind each decision. Findings were made against Quicken for Mac 9.3.1 (Core Data model 7),
and those about tags and splits against 9.4.0.

## The problem

Quicken for Mac has no public API for reading or editing data. Its web and mobile apps talk
to Quicken Cloud through an undocumented service, and the desktop app keeps everything in a
local file. The goal was a tool that lets an AI assistant answer questions about that data
and make small, reviewable edits (categories, memos, tags, splits), **without** turning
off Quicken Cloud sync and without any risk of corrupting the user's financial records.

## Constraints

- **Local only.** The server runs on the Mac as the user who owns the file. No financial
  data leaves the machine, and none ever goes into this repository (`.gitignore` blocks
  Quicken file types; tests use a synthetic database).
- **Zero install for most users.** TypeScript on Node, using the built-in `node:sqlite`
  module, so there is no native dependency to compile. Claude Desktop ships its own Node,
  so the `.mcpb` extension needs nothing else.
- **Edits must survive sync.** An edit that Quicken Cloud later reverts is worse than no
  edit, because the user believes it happened.
- **Never corrupt the file.** Every write must be reversible and verified.

## Reverse-engineering the file format

A `.quicken` file is a macOS bundle. Inside, `data` is a plain, unencrypted SQLite database
written by Core Data (journal mode `delete`, no WAL, no triggers).

| Table | Holds |
|---|---|
| `ZTRANSACTION` | One row per transaction: memo (`ZNOTE`), dates, account, payee, amount, cloud id (`ZSYNCID`), version (`Z_OPT`) |
| `ZCASHFLOWTRANSACTIONENTRY` | Split lines (`ZPARENT` → transaction): category (`ZCATEGORYTAG`), amount, split memo, transfer link |
| `ZTAG` | Categories (hierarchy via `ZPARENTCATEGORY`) and user tags |
| `Z_16USERTAGS` | Which tags are on which split line: one row per line and tag (the numbers in its name and columns are entity numbers) |
| `ZACCOUNT`, `ZUSERPAYEE` | Accounts and payees |
| `ZCLOUDSYNCDATA` | One row per synced resource type, with a local timestamp and a server watermark |
| `Z_PRIMARYKEY` | Core Data's entity table: maps entity names to `Z_ENT` numbers |

Details that matter:

- Dates are Core Data timestamps (seconds since 2001-01-01 UTC). Quicken stores calendar
  dates at noon UTC, so they map to the same day in every time zone.
- Entity numbers (`Z_ENT`) can differ between model versions, so they are looked up by name
  from `Z_PRIMARYKEY`, never hard-coded.
- A deleted row can stay in its table for a while, with `ZDELETIONCOUNT` above 0. A deleted tag
  can still be found by name, so tag edits check for it.
- `locks/<uuid>.plist` records the process that has the file open (pid, user, host). Locks
  are left behind after Quicken quits, so a lock only counts if its pid is still alive.

The mapping was built by making single edits in the Quicken app and diffing the database
before and after each one.

## Making edits survive Quicken Cloud sync

`ZCLOUDSYNCDATA` shows that sync is incremental and timestamp-based. Three ways to write
were considered:

1. **Through the cloud service.** Works with Quicken open, but the API is undocumented,
   needs the user's Quicken ID session, and could break at any time.
2. **Local write that sync picks up.** Edit the database with Quicken closed and make the
   record look like Quicken changed it itself.
3. **Drive the Quicken UI** with Accessibility automation. Always correct, but slow and brittle.

Option 2 was tested on a throwaway cloud dataset (any copy of a synced file is tied to the
same cloud dataset, so a copy is not a safe sandbox):

| Edit | Timestamps updated | After reopening Quicken and syncing |
|---|---|---|
| Recategorize | yes | Kept, and visible in the Quicken web app |
| Memo | yes | Kept, and visible in the Quicken web app |
| Recategorize + memo | **no** (control) | **Silently reverted** to the cloud's copy |
| Memo made in the web app | n/a | Pulled into desktop (`Z_OPT` bumped, mod time = pull time) |

So sync is last-write-wins on `ZMODIFICATIONTIMESTAMP`. The write recipe that follows from it:

1. Change the field (`ZCASHFLOWTRANSACTIONENTRY.ZCATEGORYTAG` or `ZTRANSACTION.ZNOTE`).
2. Increment `Z_OPT` on every changed row and on its parent transaction.
3. Set `ZMODIFICATIONTIMESTAMP` to now on those rows, and `ZUSERMODIFIEDTIMESTAMP` on the transaction.

Skipping step 3 is exactly the control case: the edit looks fine until the next sync
quietly undoes it.

### Tags

Adding and removing a tag by hand in Quicken 9.4.0, and comparing the database before and after,
showed three things:

- The tag is a row in the link table, inserted or deleted. It has no version or timestamp of its own.
- The split line and its transaction count as changed, so steps 2 and 3 apply to both.
- `Z_OPT` also goes up on the tag's own `ZTAG` row.

Writing the same thing with Quicken closed gave, on 9.4.0:

| Edit | After reopening Quicken and syncing |
|---|---|
| Add a tag | Kept |
| Remove a tag | Kept (the same steps, written by a separate script) |
| Undo either one after it has synced | Not tested |

### Splits

Every transaction has at least one split line, so splitting one means shrinking that line and
adding others. Doing it by hand in Quicken 9.4.0 gave the recipe for a new line:

- Its key is the next one from `Z_PRIMARYKEY.Z_MAX`, which moves up with it. If that counter is
  behind the table, nothing is saved.
- It gets the next `ZQUICKENID` and `ZSEQUENCENUMBER`, its own `ZGUID`, `Z_OPT` 1, and now as both
  its creation and modification time.
- `ZPARENT` is the transaction, and `Z79_PARENT` is that transaction's entity number (79 is the
  entity number of `Transaction`, so the column name is looked up too).

When Quicken deletes a split line, the row stays: `ZDELETIONCOUNT` becomes 1, and its parent,
category and tags are cleared. Undoing a split does the same, and never removes a row.

| Edit | After reopening Quicken and syncing (9.4.0) |
|---|---|
| Split a transaction | Kept |
| Undo a split after it has synced | Not tested |

When you split by hand, Quicken also updates its QuickFill rules. This tool leaves those alone.

The lines have to add up to the transaction to the cent. That's checked for the preview, and again
inside the write transaction, so a file that changed in between is left as it was. Undo refuses if
an added line was edited since.

`edit_transactions` puts different edits to many transactions, splits included, into one plan, so
they share one backup, one database transaction and one undo.

All of this lives in [`src/db/write.ts`](../src/db/write.ts) and is covered by tests.

## Safety model for writes

Each edit tool goes through the same pipeline:

1. **Preview.** The tool computes the exact field changes (row, column, before, after) and
   returns them without touching the file. Nothing is saved until the user confirms.
2. **Quicken must be closed.** Quicken holds the data in memory and would overwrite outside
   changes. The server checks both the process list and the lock file's pid, including a
   Quicken running under another macOS account. If it's open, the assistant can offer to
   quit it with a normal AppleScript `quit` (which lets Quicken save), never a force-kill.
3. **Backup.** The database is copied first (refused if a SQLite journal shows an
   unfinished write). The last 30 backups per file are kept.
4. **Compare-and-swap in one transaction.** All updates run in a single `BEGIN IMMEDIATE`
   transaction, and each `UPDATE` only matches if the row still holds the previewed value.
   If anything changed since the preview, the whole edit rolls back.
5. **Verify.** `PRAGMA quick_check` runs after the commit; a failure points at the backup.
6. **Log.** Every change (with before/after values) is appended to a change log, which
   powers `list_changes` and `undo_change`. Undo is itself an edit, so it goes through the
   same pipeline.
7. **Reopen** Quicken if it was closed for the edit. It pushes the change to the cloud on
   its next sync.

A schema check gates the whole write path: if any column the recipe relies on is missing
(an unknown model version), editing tools refuse to run while reading still works.

Tag edits and splits need a few more columns and the link table, which get the same check.

Edits the tool deliberately does not make: transfers (two linked transactions), investment
transactions (they don't sync the same way), creating categories or tags, and changing the
amounts of a transaction that is already split. Each would need its own sync experiment first.

## Read path and reports

Reports (spending by category, cash flow by month, top payees) are SQL over split lines,
so split transactions are counted per line. Transfers between the user's own accounts are
excluded so they don't show up as spending. Scheduled/reminder transactions, which share
tables with real ones, are filtered out by entity. `run_query` allows ad-hoc SQL on a
read-only connection for anything the built-in tools don't cover.

## Testing

`npm test` builds a synthetic database with the same schema and runs the server's logic
against it: schema discovery, search, report math, the preview/apply/undo cycle, stale-
preview detection, the sync-safe field updates, and refusing to write while the file is
open. No real financial data is used anywhere.

## Packaging

One codebase, two install paths:

- **Claude Desktop extension (`.mcpb`).** `npm run build:mcpb` stages the compiled code
  with production dependencies only, validates `manifest.json`, and packs it. The manifest
  declares a settings screen (file picker, read-only mode, allow quitting Quicken, update
  checks). Some hosts pass blank settings as literal `${user_config.x}` text, so the server
  treats those as unset.
- **CLI / npm** for Claude Code and manual config, with `doctor` and `find` helper commands.

The server checks GitHub Releases at most once a day and tells the user when a newer
version is out, since extensions installed from a file don't update themselves.

## Roadmap

- Release workflow that attaches the `.mcpb`, CI on every push, npm publish.
- Payee renames and changing existing splits, each after its own sync test.
- Password-protected files.
- A Claude Code plugin bundling the server with report and cleanup commands.
