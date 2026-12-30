# quicken-mac-mcp

[![CI](https://github.com/mikolstoppler/quicken-mac-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/mikolstoppler/quicken-mac-mcp/actions/workflows/ci.yml)
![macOS](https://img.shields.io/badge/platform-macOS-lightgrey)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

An [MCP](https://modelcontextprotocol.io) server that lets Claude read and edit your
**Quicken for Mac** data: ask questions about your spending, get reports, recategorize
and split transactions, tag them and add memos, with **Quicken Cloud sync left on**.

> Unofficial. Not affiliated with or supported by Quicken Inc. It edits Quicken's database
> directly, so it backs up the file before every change and keeps a log you can undo from.

## Why this was hard

Quicken for Mac has no API. Getting here meant:

- **Reverse-engineering the file format.** A `.quicken` file is a Core Data SQLite
  database. The table mapping came from making single edits in Quicken and diffing the
  database before and after each one.
- **Working out how Quicken Cloud sync resolves conflicts.** Controlled tests on a
  throwaway cloud dataset showed sync is last-write-wins on a modification timestamp: an
  edit that doesn't update Core Data's version and timestamp columns the way Quicken does
  is **silently reverted** on the next sync. Edits made here follow the exact recipe and
  show up in the Quicken web and mobile apps.
- **Making direct database writes safe.** Preview before saving, Quicken detected and
  quit gracefully, backup, one compare-and-swap transaction, an integrity check, and undo.

The full write-up, with the experiments behind each decision, is in
[docs/DESIGN.md](docs/DESIGN.md).

## What it can do

| Ask Claude... | Tool |
|---|---|
| "What did I spend on dining in Q3?" | `spending_by_category` |
| "Show my cash flow by month this year" | `cash_flow_by_month` |
| "Who did I pay the most at restaurants?" | `top_payees` |
| "Find Amazon charges over $100 in October" | `search_transactions` |
| "Put all Starbucks transactions under Coffee Shops" | `bulk_recategorize` |
| "Recategorize these three as Home Improvement" | `recategorize_transactions` |
| "Add the memo 'reimbursable' to that one" | `set_memo` |
| "Tag those two 'Vacation'" | `set_tags` |
| "Split that receipt: 60 groceries, the rest shopping" | `edit_transactions` |
| "Undo that" | `undo_change` |

Also: `quicken_status`, `list_accounts`, `list_categories`, `list_tags`, `get_transaction`,
`list_changes`, and `run_query` (read-only SQL for anything else).

## How edits work

1. Every edit tool returns a **preview** first. Nothing is saved until you approve it.
2. Quicken must be **closed** while an edit is saved (it keeps the data in memory and would
   overwrite the change). If it's open, Claude asks whether to quit it for you. It's quit
   the normal way, never force-killed, and reopened afterwards.
3. The database is **backed up** to `~/Library/Application Support/quicken-mac-mcp/backups/`.
4. The edit updates Quicken's version counters and timestamps exactly as Quicken does, so
   **Quicken Cloud sync picks it up** the next time Quicken opens. Edits show up in the
   Quicken web and mobile apps. (Tested on Quicken 9.3.1. Tags and
   splits were tested through a sync on 9.4.0, but not checked in those apps.)

Edits Quicken-only features can't be made here: transfers, investment transactions, and
creating new categories or tags stay in Quicken. So does changing the amounts of a transaction
that is already split.

## Install

Requires macOS. The Claude Desktop extension needs nothing else; the other ways need Node.js 22.13 or newer.

### Claude Desktop (one click)

1. Download `quicken-mac-mcp-<version>.mcpb` from the [latest release](https://github.com/mikolstoppler/quicken-mac-mcp/releases/latest).
2. Double-click it (or drag it onto Claude Desktop's Settings → Extensions) and click **Install**.
3. In the extension's settings, pick your `.quicken` file, or leave it empty if it's your only one.
   You can also turn on **Read only** there.

Claude Desktop runs it with its own built-in Node, so there's nothing else to install.
To update, install the newer `.mcpb` the same way; Claude mentions it when one is out.

### Claude Code

```bash
claude mcp add quicken -e QUICKEN_FILE="$HOME/Documents/My Finances.quicken" -- npx -y quicken-mac-mcp
```

### Claude Desktop (manual config)

Settings → Developer → Edit Config, then add:

```json
{
  "mcpServers": {
    "quicken": {
      "command": "npx",
      "args": ["-y", "quicken-mac-mcp"],
      "env": { "QUICKEN_FILE": "/Users/you/Documents/My Finances.quicken" }
    }
  }
}
```

### From source

```bash
git clone https://github.com/mikolstoppler/quicken-mac-mcp.git && cd quicken-mac-mcp && npm install && npm run build
node dist/index.js doctor --file "/path/to/My Finances.quicken"
```

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `QUICKEN_FILE` | found automatically if there's only one | Path to your `.quicken` file |
| `QUICKEN_MAC_MCP_READ_ONLY` | `false` | `true` hides every editing tool |
| `QUICKEN_MAC_MCP_ALLOW_QUIT` | `true` | `false` = never offer to quit Quicken |
| `QUICKEN_MAC_MCP_CHECK_UPDATES` | `true` | Check GitHub Releases for a newer version once a day |

## Troubleshooting

`npx quicken-mac-mcp doctor` checks the file, the data model, sync status and whether Quicken
has the file open.

- **Password-protected files** aren't supported yet.
- **File in another macOS account:** the account running Claude needs read and write access
  to the `.quicken` file. Quicken must be quit in the account that has it open.

## Development

```bash
npm install
npm test        # builds and runs tests against a made-up database (no real data)
npm run build
npm run build:mcpb   # makes quicken-mac-mcp-<version>.mcpb (Desktop extension)
```

Layout:

```
src/
  server.ts          MCP tool definitions (read tools, edit tools)
  db/coredata.ts     Opening the database, Core Data date handling
  db/schema.ts       Entity discovery and the schema check that gates editing
  db/read.ts         Search and report queries
  db/write.ts        The preview → backup → apply → verify → log pipeline
  quicken/process.ts Detecting, quitting and reopening Quicken
  storage.ts         Backups and the change log
test/                Tests against a synthetic database
```

See [docs/DESIGN.md](docs/DESIGN.md) for the design notes and the Quicken Cloud sync findings.

## License

MIT
