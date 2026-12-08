// Pure helper functions for the madamis link search worker.
// No Cloudflare APIs are used here so this file can be unit-tested with Node.

export const KNOWN_STORES = [
{ domain: "booth.pm", name: "BOOTH"},
{ domain: "uzu-app.com", name: "UZU"},
{ domain: "amazon.co.jp", name: "Amazon"},
{ domain: "yodobashi.com", name: "ヨドバシ"},
{ domain: "rakuten.co.jp", name: "楽天市場"},
{ domain: "melonbooks.co.jp", name: "メロンブックス"},
{ domain: "animate-onlineshop.jp", name: "アニメイト"},
{ domain: "suruga-ya.jp", name: "駿河屋"},
{ domain: "group-sneaker.com", name: "グループSNE"},
];

export function hostOf(url) {
try {
return new URL(url).hostname.toLowerCase();
} catch {
return "";
}
}

export function storeNameFor(url) {
const host = hostOf(url);
for (const store of KNOWN_STORES) {
if (host === store.domain || host.endsWith("." + store.domain)) {
return store.name;
}
}
return host;
}

export function isKnownStore(url) {
const host = hostOf(url);
return KNOWN_STORES.some(
(store) => host === store.domain || host.endsWith("." + store.domain)
);
}

function normalize(text) {
return String(text || "")
.toLowerCase()
.replace(/[\s　・:：/／\-―ー「」『』()（）]/g, "");
}

// Strip dates and other noise that tends to be mixed into imported titles.
export function cleanTitle(title) {
return String(title || "")
.replace(/\d{4}[\/年-]\d{1,2}([\/月-]\d{1,2}日?)?/g, " ")
.replace(/\s+/g, " ")
.trim();
}

export function fallbackQueries(title) {
const base = cleanTitle(title);
if (!base) return [];
const queries = [base, `${base} マダミス`, `${base} BOOTH`];
return [...new Set(queries)].slice(0, 3);
}

// Deterministic part of the candidate score (0-100).
// AI scoring is merged on top of this in the worker entry point.
export function deterministicScore(candidate, scenarioTitle) {
let score = 0;
const pageNorm = normalize(candidate.title);
const titleNorm = normalize(cleanTitle(scenarioTitle));
const titleContained =
titleNorm.length >= 2 && pageNorm.includes(titleNorm);
if (titleContained) score += 50;
if (isKnownStore(candidate.url)) score += 30;
if (/\/(items?|products?|detail|goods)\b/i.test(candidate.url)) score += 5;

const host = hostOf(candidate.url);
const labels = host.split(".").filter(Boolean);
// Deep subdomain chains on unknown domains are a spam signal
// (a look-alike store domain was attached by an earlier bulk run).
if (!isKnownStore(candidate.url) && labels.length >= 4) score -= 30;

return Math.max(0, Math.min(100, score));
}

export function deterministicReason(candidate, scenarioTitle) {
const parts = [];
const pageNorm = normalize(candidate.title);
const titleNorm = normalize(cleanTitle(scenarioTitle));
if (titleNorm.length >= 2 && pageNorm.includes(titleNorm)) {
parts.push("ページタイトルにシナリオ名を含む");
}
if (isKnownStore(candidate.url)) {
parts.push(`${storeNameFor(candidate.url)}のページ`);
}
if (parts.length === 0) parts.push("関連ページの候補");
return parts.join("・");
}

export function dedupeCandidates(candidates) {
const seen = new Set();
const out = [];
for (const c of candidates) {
if (!c ||!c.url || seen.has(c.url)) continue;
seen.add(c.url);
out.push({ url: c.url, title: c.title || c.url});
}
return out;
}

// Extract the first JSON object from an LLM reply and parse it.
export function parseJsonLoose(text) {
if (!text) return null;
const start = text.indexOf("{");
const end = text.lastIndexOf("}");
if (start < 0 || end <= start) return null;
try {
return JSON.parse(text.slice(start, end + 1));
} catch {
return null;
}
}

/* ---------- Cross-device sync (data stored in KV, keyed by passphrase) ---------- */

// Upper bound for one sync payload. The app holds at most a few hundred
// records in practice; this guards the KV value size (25 MiB limit).
export const SYNC_MAX_RECORDS = 5000;

// SHA-256 of the sync passphrase, hex encoded. The passphrase itself is
// never stored on the server; only this hash becomes part of the KV key.
// Uses Web Crypto, which exists both in Workers and in Node 19+.
export async function sha256Hex(text) {
const data = new TextEncoder().encode(String(text || ""));
const digest = await crypto.subtle.digest("SHA-256", data);
return [...new Uint8Array(digest)]
.map((b) => b.toString(16).padStart(2, "0"))
.join("");
}

export function syncKvKey(hash) {
return `data:${hash}`;
}

// Validate a PUT /sync body. Returns { ok: true, value } with a normalized
// payload, or { ok: false, error } with a short machine-readable reason.
// Top-level updatedAt must be a number (milliseconds since epoch) so the
// server can compare freshness without date parsing. Each record must
// carry a string id and a present updatedAt (ISO string or number).
export function validateSyncPayload(body) {
if (!body || typeof body !== "object" || Array.isArray(body)) {
return { ok: false, error: "invalid_body" };
}
if (typeof body.updatedAt !== "number" || !Number.isFinite(body.updatedAt)) {
return { ok: false, error: "invalid_updated_at" };
}
if (!Array.isArray(body.records)) {
return { ok: false, error: "invalid_records" };
}
if (body.records.length > SYNC_MAX_RECORDS) {
return { ok: false, error: "too_many_records" };
}
for (const r of body.records) {
if (!r || typeof r !== "object" || Array.isArray(r)) {
return { ok: false, error: "invalid_record" };
}
if (typeof r.id !== "string" || !r.id) {
return { ok: false, error: "invalid_record_id" };
}
const u = r.updatedAt;
if (!(typeof u === "string" && u) && !(typeof u === "number" && Number.isFinite(u))) {
return { ok: false, error: "invalid_record_updated_at" };
}
}
return {
ok: true,
value: {
version: 3,
updatedAt: body.updatedAt,
records: body.records,
},
};
}
