// GET /.netlify/functions/catalog
// 由後端讀取 Google Sheet 發佈的商品 CSV，原樣回傳給前端（前端解析方式不變）。
// 取代原本經由第三方 Cloudflare Worker 代理讀取的做法：少一個會壞的環節，也不再有公開代理。
const { shop } = require("../lib/config");
const { header, corsHeaders } = require("../lib/http");
const { parseCatalog } = require("../lib/catalog");

let cache = { at: 0, text: "" };
const TTL_MS = 60 * 1000;

function makeHandler({ fetchImpl = fetch, now = () => Date.now(), url = () => shop.catalog.sheetCsvUrl } = {}) {
  return async function handler(event) {
    const origin = header(event, "origin");
    const cors = corsHeaders(origin);
    if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: cors, body: "" };
    if (event.httpMethod !== "GET") return { statusCode: 405, headers: cors, body: "Method Not Allowed" };
    const t = now();
    if (!cache.text || t - cache.at > TTL_MS) {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 8000);
        const res = await fetchImpl(url(), { redirect: "follow", signal: ctl.signal }).finally(() => clearTimeout(timer));
        const text = await res.text();
        if (!res.ok || !parseCatalog(text).length) throw new Error(`商品表讀取失敗 HTTP ${res.status}：${text.slice(0, 120)}`);
        cache = { at: t, text };
      } catch (e) {
        console.error("catalog 讀取失敗", e.message);
        if (!cache.text) return { statusCode: 502, headers: { ...cors, "Content-Type": "text/plain; charset=utf-8" }, body: "catalog unavailable" };
        // 讀取失敗但有舊資料：先回舊資料，商品頁不會整個空掉
      }
    }
    return {
      statusCode: 200,
      headers: { ...cors, "Content-Type": "text/csv; charset=utf-8", "Cache-Control": "public, max-age=60" },
      body: cache.text,
    };
  };
}

exports.handler = makeHandler();
exports.makeHandler = makeHandler;
exports._reset = () => { cache = { at: 0, text: "" }; };
