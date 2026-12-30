import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeFixture } from "./fixture.js";
import { openDatabase } from "../src/db/coredata.js";
import { loadSchema, type Schema } from "../src/db/schema.js";
import { loadTags, type TagIndex } from "../src/db/read.js";
import { applyPlan, planUndo, type Plan } from "../src/db/write.js";
import { createServer } from "../src/server.js";
import { readChanges } from "../src/storage.js";
import type { OpenState } from "../src/quicken/process.js";

export type Row = Record<string, number | string | null>;

const closed = async (): Promise<OpenState> => ({ running: [], holder: null, fileInUse: false, canQuit: false, message: "closed" });

/** A fresh made-up Quicken file, with shortcuts for looking at it and changing it behind the tool's back. */
export function openFixture() {
  const { bundle, dataDir } = makeFixture();
  process.env.QUICKEN_MAC_MCP_DATA_DIR = dataDir;

  function rows(sql: string, ...p: unknown[]): Row[] {
    const db = new DatabaseSync(join(bundle, "data"), { readOnly: true });
    try {
      return db.prepare(sql).all(...(p as never[])).map((r) => ({ ...r })) as Row[];
    } finally {
      db.close();
    }
  }
  return {
    bundle,
    rows,
    row: (table: string, pk: number) => rows(`SELECT * FROM ${table} WHERE Z_PK = ?`, pk)[0]!,
    exec(sql: string) {
      const db = new DatabaseSync(join(bundle, "data"));
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    },
    /** Everything an edit may change, for "nothing was saved" checks. */
    snapshot: () =>
      ["ZTRANSACTION", "ZCASHFLOWTRANSACTIONENTRY", "ZTAG", "Z_16USERTAGS", "Z_PRIMARYKEY"].map((t) => rows(`SELECT * FROM ${t} ORDER BY 1, 2`)),
    tagsOn: (line: number) =>
      rows(`SELECT Z_77USERTAGS AS tag FROM Z_16USERTAGS WHERE Z_16CASHFLOWTRANSACTIONENTRIES = ? ORDER BY 1`, line).map((r) => r.tag),
    plan(fn: (db: DatabaseSync, schema: Schema, tags: TagIndex) => Plan): Plan {
      const db = openDatabase(bundle);
      try {
        const schema = loadSchema(db);
        return fn(db, schema, loadTags(db, schema));
      } finally {
        db.close();
      }
    },
    apply: (plan: Plan) => applyPlan(bundle, plan, { checkOpen: closed }),
    /** Talks to the MCP server about this file. Only for previews: a confirmed edit would look for a real Quicken. */
    async connect(readOnly = false) {
      const [ours, theirs] = InMemoryTransport.createLinkedPair();
      await createServer({ file: bundle, readOnly, allowQuit: false, checkUpdates: false }).connect(theirs);
      const client = new Client({ name: "test", version: "0" });
      await client.connect(ours);
      return {
        async call(name: string, args: Record<string, unknown>) {
          const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> };
          return JSON.parse(res.content[0]!.text);
        },
        toolNames: async () => (await client.listTools()).tools.map((t) => t.name),
        close: () => client.close(),
      };
    },
    lastChange: () => readChanges(bundle).at(-1)!,
    async undoLast() {
      const rec = readChanges(bundle).at(-1)!;
      await applyPlan(bundle, planUndo(rec), { checkOpen: closed, undoOf: rec.id });
    },
  };
}

export type TestFile = ReturnType<typeof openFixture>;
