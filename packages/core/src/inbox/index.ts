// Inbox of auto-capture candidates: one JSON file per item in `dir`, listed oldest first.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InboxItem, InboxStore } from "../types.ts";

const ID_RE = /^i[0-9a-z]{1,24}$/;
let lastMs = 0;
let seq = 0;

// "i" + base36(ms timestamp, fixed width) + counter + random: unique and sortable by creation.
function newInboxId(): string {
  const ms = Date.now();
  seq = ms === lastMs ? seq + 1 : 0;
  lastMs = ms;
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => (b % 36).toString(36)).join("");
  return "i" + ms.toString(36).padStart(9, "0") + seq.toString(36).padStart(2, "0") + rand;
}

export function createInbox(dir: string): InboxStore {
  const file = (id: string) => join(dir, `${id}.json`);

  function readItem(id: string): InboxItem | null {
    try {
      const it = JSON.parse(readFileSync(file(id), "utf8")) as InboxItem;
      return it && it.id === id && it.candidate ? it : null;
    } catch {
      return null;
    }
  }

  return {
    list() {
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((n) => n.endsWith(".json") && ID_RE.test(n.slice(0, -5)))
        .map((n) => readItem(n.slice(0, -5)))
        .filter((x): x is InboxItem => x !== null)
        .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
    },

    add(items) {
      mkdirSync(dir, { recursive: true });
      const created = new Date().toISOString().slice(0, 19) + "Z";
      return items.map((x) => {
        const item: InboxItem = { ...x, id: newInboxId(), created };
        const tmp = file(item.id) + ".tmp";
        writeFileSync(tmp, JSON.stringify(item, null, 2) + "\n");
        renameSync(tmp, file(item.id)); // atomic: list() never sees half-written items
        return item;
      });
    },

    remove(id) {
      if (!ID_RE.test(id)) return null;
      const item = readItem(id);
      if (!item) return null;
      rmSync(file(id), { force: true });
      return item;
    },
  };
}
