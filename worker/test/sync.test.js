import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { sha256Hex, syncKvKey, validateSyncPayload } from "../src/lib.js";

// Minimal in-memory stand-in for a Workers KV namespace binding.
function makeEnv() {
  const store = new Map();
  return {
    store,
    env: {
      MADAMIS_DATA: {
        async get(key) {
          return store.has(key) ? store.get(key) : null;
        },
        async put(key, value) {
          store.set(key, value);
        },
      },
    },
  };
}

function req(method, key, body) {
  const headers = { "Content-Type": "application/json" };
  if (key !== null && key !== undefined)
    headers["X-Sync-Key"] = encodeURIComponent(key);
  return new Request("https://worker.example/sync", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const sample = {
  version: 3,
  updatedAt: 2000,
  records: [
    { id: "r1", title: "作品A", updatedAt: "2026-12-01T00:00:00.000Z" },
    { id: "r2", title: "作品B", updatedAt: "2026-12-02T00:00:00.000Z" },
  ],
};

test("sha256Hex is stable and syncKvKey prefixes the hash", async () => {
  const h1 = await sha256Hex("あいことば");
  const h2 = await sha256Hex("あいことば");
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(syncKvKey(h1), `data:${h1}`);
  assert.notEqual(await sha256Hex("別の合言葉"), h1);
});

test("validateSyncPayload accepts a well-formed payload", () => {
  const r = validateSyncPayload(sample);
  assert.equal(r.ok, true);
  assert.equal(r.value.version, 3);
  assert.equal(r.value.records.length, 2);
});

test("validateSyncPayload rejects bad shapes", () => {
  assert.equal(validateSyncPayload(null).ok, false);
  assert.equal(validateSyncPayload({ records: [] }).ok, false); // updatedAt missing
  assert.equal(
    validateSyncPayload({ updatedAt: "2026-12-09", records: [] }).ok,
    false
  ); // updatedAt must be a number
  assert.equal(validateSyncPayload({ updatedAt: 1, records: {} }).ok, false);
  assert.equal(
    validateSyncPayload({ updatedAt: 1, records: [{ title: "x" }] }).ok,
    false
  ); // id missing
  assert.equal(
    validateSyncPayload({ updatedAt: 1, records: [{ id: 42, updatedAt: "t" }] })
      .ok,
    false
  ); // id must be a string
  assert.equal(
    validateSyncPayload({ updatedAt: 1, records: [{ id: "a" }] }).ok,
    false
  ); // record updatedAt missing
  const many = {
    updatedAt: 1,
    records: Array.from({ length: 5001 }, (_, i) => ({
      id: `r${i}`,
      updatedAt: "2026-12-01T00:00:00.000Z",
    })),
  };
  assert.equal(validateSyncPayload(many).error, "too_many_records");
});

test("PUT then GET round-trips the stored data", async () => {
  const { env } = makeEnv();
  const put = await worker.fetch(req("PUT", "ひみつの合言葉", sample), env);
  assert.equal(put.status, 200);
  const get = await worker.fetch(req("GET", "ひみつの合言葉"), env);
  assert.equal(get.status, 200);
  const data = await get.json();
  assert.equal(data.updatedAt, 2000);
  assert.equal(data.records.length, 2);
  assert.equal(data.records[0].title, "作品A");
});

test("GET with an unknown passphrase returns an empty dataset", async () => {
  const { env } = makeEnv();
  const get = await worker.fetch(req("GET", "まだ何もない合言葉"), env);
  assert.equal(get.status, 200);
  const data = await get.json();
  assert.deepEqual(data, { version: 3, updatedAt: 0, records: [] });
});

test("PUT with older updatedAt is refused with 409 stale", async () => {
  const { env } = makeEnv();
  await worker.fetch(req("PUT", "合言葉", sample), env);
  const older = { version: 3, updatedAt: 1000, records: [] };
  const res = await worker.fetch(req("PUT", "合言葉", older), env);
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, "stale");
  // Stored data is untouched.
  const get = await worker.fetch(req("GET", "合言葉"), env);
  const data = await get.json();
  assert.equal(data.records.length, 2);
});

test("PUT with the same or newer updatedAt is accepted", async () => {
  const { env } = makeEnv();
  await worker.fetch(req("PUT", "合言葉", sample), env);
  const newer = { version: 3, updatedAt: 3000, records: [] };
  const res = await worker.fetch(req("PUT", "合言葉", newer), env);
  assert.equal(res.status, 200);
  const get = await worker.fetch(req("GET", "合言葉"), env);
  assert.equal((await get.json()).updatedAt, 3000);
});

test("PUT with an invalid body is refused with 400", async () => {
  const { env } = makeEnv();
  const res = await worker.fetch(
    req("PUT", "合言葉", { updatedAt: "not-a-number", records: [] }),
    env
  );
  assert.equal(res.status, 400);
  const res2 = await worker.fetch(
    req("PUT", "合言葉", { updatedAt: 1, records: [{ id: 7 }] }),
    env
  );
  assert.equal(res2.status, 400);
});

test("missing X-Sync-Key header is refused with 400", async () => {
  const { env } = makeEnv();
  const get = await worker.fetch(req("GET", null), env);
  assert.equal(get.status, 400);
  const put = await worker.fetch(req("PUT", null, sample), env);
  assert.equal(put.status, 400);
});

test("different passphrases use different storage slots", async () => {
  const { env, store } = makeEnv();
  await worker.fetch(req("PUT", "合言葉A", sample), env);
  const getB = await worker.fetch(req("GET", "合言葉B"), env);
  assert.deepEqual(await getB.json(), { version: 3, updatedAt: 0, records: [] });
  assert.equal(store.size, 1);
  // The KV key is a hash, never the plain passphrase.
  const [onlyKey] = [...store.keys()];
  assert.match(onlyKey, /^data:[0-9a-f]{64}$/);
  assert.ok(!onlyKey.includes("合言葉A"));
});

test("sync endpoints fail cleanly when KV is not bound", async () => {
  const get = await worker.fetch(req("GET", "合言葉"), {});
  assert.equal(get.status, 500);
  const put = await worker.fetch(req("PUT", "合言葉", sample), {});
  assert.equal(put.status, 500);
});
