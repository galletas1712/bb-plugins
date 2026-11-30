import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { createReadCache } from "./read-cache";

test("content eviction never removes named GitHub reads", async () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE read_cache (review_id TEXT NOT NULL, key TEXT NOT NULL, json TEXT NOT NULL, bytes INTEGER NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (review_id, key))");
  const reads = createReadCache(db, () => true, () => undefined, () => undefined);
  let loads = 0;
  const metadata = () => reads.read("r", "merge-options", async () => { loads++; return { method: "squash" }; }, 600_000);
  await metadata();
  // 17 patches of nearly 4 MiB exceed the 64 MiB content budget.
  const patch = "x".repeat(4 * 1024 * 1024 - 64);
  for (let i = 0; i < 17; i++) await reads.read("r", JSON.stringify(["patch", "base", "head", `f${i}`]), async () => ({ patch }), Infinity);
  await metadata();
  assert.equal(loads, 1);
  assert.equal(reads.peek("r", JSON.stringify(["patch", "base", "head", "f0"])), null);
  assert.ok(reads.peek("r", JSON.stringify(["patch", "base", "head", "f16"])));
});
