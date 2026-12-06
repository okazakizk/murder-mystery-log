import test from "node:test";
import assert from "node:assert/strict";
import {
  cleanTitle,
  dedupeCandidates,
  deterministicScore,
  fallbackQueries,
  parseJsonLoose,
  storeNameFor,
} from "../src/lib.js";

test("cleanTitle strips mixed-in dates", () => {
  assert.equal(cleanTitle("エイダ 2025/12/13 ホワイト"), "エイダ ホワイト");
  assert.equal(cleanTitle("裂き子さん"), "裂き子さん");
});

test("fallbackQueries builds up to 3 unique queries", () => {
  const qs = fallbackQueries("裂き子さん");
  assert.equal(qs[0], "裂き子さん");
  assert.ok(qs.length >= 2 && qs.length <= 3);
});

test("deterministicScore rewards title match and known store", () => {
  const good = deterministicScore(
    { url: "https://booth.pm/ja/items/123", title: "裂き子さん - BOOTH" },
    "裂き子さん"
  );
  const bad = deterministicScore(
    { url: "https://example.com/page", title: "関係ないページ" },
    "裂き子さん"
  );
  assert.ok(good >= 80, `good=${good}`);
  assert.ok(bad <= 10, `bad=${bad}`);
});

test("deterministicScore penalizes deep subdomain chains on unknown domains", () => {
  const spam = deterministicScore(
    {
      url: "https://www.rapsustech.com.saqibshabbir.com/2026/12/info/1",
      title: "鬼哭館の殺人事件",
    },
    "鬼哭館の殺人事件"
  );
  // Title match (+50) minus spam penalty (-30) must stay below a clean match.
  assert.ok(spam <= 30, `spam=${spam}`);
});

test("storeNameFor maps known domains", () => {
  assert.equal(storeNameFor("https://booth.pm/ja/items/1"), "BOOTH");
  assert.equal(storeNameFor("https://www.amazon.co.jp/dp/x"), "Amazon");
  assert.equal(storeNameFor("https://example.com/"), "example.com");
});

test("dedupeCandidates removes duplicate urls", () => {
  const out = dedupeCandidates([
    { url: "https://a.example/1", title: "A" },
    { url: "https://a.example/1", title: "A2" },
    { url: "https://b.example/2", title: "B" },
  ]);
  assert.equal(out.length, 2);
});

test("parseJsonLoose extracts an object from prose", () => {
  const parsed = parseJsonLoose('結果は {"queries": ["a"]} です');
  assert.deepEqual(parsed, { queries: ["a"] });
  assert.equal(parseJsonLoose("no json here"), null);
});
