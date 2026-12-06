// Madamis link search worker.
// Receives a scenario title from the static app, searches the web via Tavily,
// ranks candidates with Groq, and returns up to 5 product page candidates.
// API keys live only in Worker Secrets; nothing about the caller's records
// is stored or logged beyond the title needed for the search.

import {
  cleanTitle,
  dedupeCandidates,
  deterministicReason,
  deterministicScore,
  fallbackQueries,
  parseJsonLoose,
  storeNameFor,
} from "./lib.js";

const DEFAULT_ORIGINS = "https://okazakizk.github.io,https://muse.ai";
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";
const GROQ_BASE = "https://api.groq.com/openai/v1";

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  const headers = { Vary: "Origin" };
  if (allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, X-App-Token";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

function jsonResponse(body, status, request, env) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request, env) },
  });
}

async function groqChat(env, messages, maxTokens) {
  const res = await fetch(`${GROQ_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: env.GROQ_MODEL || DEFAULT_GROQ_MODEL,
      messages,
      temperature: 0.2,
      max_tokens: maxTokens,
    }),
  });
  if (!res.ok) throw new Error(`groq http ${res.status}`);
  const data = await res.json();
  return data?.choices?.[0]?.message?.content || "";
}

async function generateQueries(env, title) {
  const fallback = fallbackQueries(title);
  if (!env.GROQ_API_KEY) return fallback;
  try {
    const content = await groqChat(
      env,
      [
        {
          role: "system",
          content:
            "あなたはマーダーミステリーの商品ページ検索を助けるアシスタントです。" +
            "与えられたシナリオ名から、商品ページ（BOOTH、UZU、Amazon等）を探すための検索クエリを最大3つ作ります。" +
            "タイトルに混入した日付や別作品名などのノイズは取り除き、表記ゆれも考慮してください。" +
            '出力はJSONのみ: {"queries": ["...", "..."]}',
        },
        { role: "user", content: `シナリオ名: ${title}` },
      ],
      300
    );
    const parsed = parseJsonLoose(content);
    const queries = Array.isArray(parsed?.queries)
      ? parsed.queries.filter((q) => typeof q === "string" && q.trim())
      : [];
    if (queries.length === 0) return fallback.slice(0, 2);
    return [...new Set([...queries, ...fallback])].slice(0, 2);
  } catch {
    return fallback;
  }
}

async function searchTavily(env, query) {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.TAVILY_API_KEY}`,
    },
    body: JSON.stringify({
      query,
      search_depth: "basic",
      max_results: 5,
      include_answer: false,
    }),
  });
  if (!res.ok) throw new Error(`tavily http ${res.status}`);
  const data = await res.json();
  return (data.results || []).map((r) => ({ url: r.url, title: r.title || r.url }));
}

async function rankWithAI(env, title, candidates) {
  // Returns a Map url -> { score, reason } or null when AI is unavailable.
  if (!env.GROQ_API_KEY || candidates.length === 0) return null;
  try {
    const list = candidates
      .map((c, i) => `${i + 1}. ${c.title}\n   ${c.url}`)
      .join("\n");
    const content = await groqChat(
      env,
      [
        {
          role: "system",
          content:
            "あなたはマーダーミステリーの商品ページ候補を判定するアシスタントです。" +
            "各候補について、そのシナリオの公式商品ページである確からしさを0〜100で採点し、短い理由を付けてください。" +
            "ページタイトルにシナリオ名を含むもの、BOOTH・UZU・Amazon等の販売/公式ページを高く評価し、" +
            "無関係なページや不審なドメインは低く評価してください。" +
            '出力はJSONのみ: {"ranked": [{"url": "...", "score": 0, "reason": "..."}]}',
        },
        {
          role: "user",
          content: `シナリオ名: ${cleanTitle(title)}\n候補:\n${list}`,
        },
      ],
      600
    );
    const parsed = parseJsonLoose(content);
    if (!parsed || !Array.isArray(parsed.ranked)) return null;
    const map = new Map();
    for (const item of parsed.ranked) {
      if (item && typeof item.url === "string") {
        map.set(item.url, {
          score: Math.max(0, Math.min(100, Number(item.score) || 0)),
          reason: typeof item.reason === "string" ? item.reason : "",
        });
      }
    }
    return map.size > 0 ? map : null;
  } catch {
    return null;
  }
}

async function handleSearch(request, env) {
  const token = request.headers.get("X-App-Token") || "";
  if (!env.APP_ACCESS_TOKEN) {
    return jsonResponse({ error: "server_not_configured" }, 500, request, env);
  }
  if (token !== env.APP_ACCESS_TOKEN) {
    return jsonResponse({ error: "unauthorized" }, 401, request, env);
  }
  if (!env.TAVILY_API_KEY) {
    return jsonResponse({ error: "server_not_configured" }, 500, request, env);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400, request, env);
  }
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 200) {
    return jsonResponse({ error: "invalid_title" }, 400, request, env);
  }

  // Same title searched before: return the cached result when available.
  const cache = typeof caches !== "undefined" ? caches.default : null;
  let cacheKey = null;
  if (cache) {
    try {
      cacheKey = new Request(
        new URL(`/search-cache/${encodeURIComponent(title)}`, request.url).toString()
      );
      const hit = await cache.match(cacheKey);
      if (hit) {
        const cached = await hit.json();
        return jsonResponse(cached, 200, request, env);
      }
    } catch {
      cacheKey = null;
    }
  }

  const queries = await generateQueries(env, title);
  // Run the searches in parallel; a failed query must not fail the whole search.
  const perQuery = await Promise.all(
    queries.map((q) => searchTavily(env, q).catch(() => []))
  );
  const found = perQuery.flat();
  const candidates = dedupeCandidates(found).slice(0, 8);
  if (candidates.length === 0) {
    return jsonResponse({ candidates: [] }, 200, request, env);
  }

  const ai = await rankWithAI(env, title, candidates);
  const ranked = candidates
    .map((c) => {
      const det = deterministicScore(c, title);
      const aiItem = ai?.get(c.url);
      const score = aiItem
        ? Math.round(aiItem.score * 0.6 + det * 0.4)
        : det;
      const reason =
        aiItem?.reason || deterministicReason(c, title);
      return {
        url: c.url,
        pageTitle: c.title,
        site: storeNameFor(c.url),
        score,
        reason,
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  const payload = { candidates: ranked };
  if (cache && cacheKey) {
    try {
      await cache.put(
        cacheKey,
        new Response(JSON.stringify(payload), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=604800",
          },
        })
      );
    } catch {
      // Caching is best-effort only.
    }
  }
  return jsonResponse(payload, 200, request, env);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request, env),
      });
    }
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/search") {
      try {
        return await handleSearch(request, env);
      } catch {
        return jsonResponse({ error: "internal_error" }, 500, request, env);
      }
    }
    return jsonResponse({ error: "not_found" }, 404, request, env);
  },
};
