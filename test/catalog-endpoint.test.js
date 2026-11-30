const test = require("node:test");
const assert = require("node:assert/strict");
const mod = require("../netlify/functions/catalog");
const CSV = "region,name,process,notes,half,one,price,soldOut\n非洲,耶加,水洗,花香,480,880,,FALSE\n";
const ev = (m = "GET", origin = "https://menu.canmas.com.tw") => ({ httpMethod: m, headers: { origin } });

test("catalog：回傳 CSV 與允許來源的 CORS；60 秒內用快取", async () => {
  mod._reset();
  let calls = 0, t = 1000;
  const h = mod.makeHandler({ fetchImpl: async () => { calls++; return { ok: true, status: 200, text: async () => CSV }; }, now: () => t, url: () => "u" });
  const r = await h(ev());
  assert.equal(r.statusCode, 200);
  assert.equal(r.body, CSV);
  assert.equal(r.headers["Access-Control-Allow-Origin"], "https://menu.canmas.com.tw");
  t += 30000; await h(ev()); assert.equal(calls, 1);
  t += 40000; await h(ev()); assert.equal(calls, 2);
});

test("catalog：來源失敗時回舊資料；從沒成功過則 502；空表或錯誤頁不當成功", async () => {
  mod._reset();
  let ok = true, t = 0;
  const h = mod.makeHandler({ fetchImpl: async () => (ok ? { ok: true, status: 200, text: async () => CSV } : { ok: false, status: 404, text: async () => "<html>" }), now: () => t, url: () => "u" });
  await h(ev()); ok = false; t = 999999;
  assert.equal((await h(ev())).body, CSV);
  mod._reset();
  assert.equal((await h(ev())).statusCode, 502);
  mod._reset();
  const empty = mod.makeHandler({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => "region,name\n" }), url: () => "u" });
  assert.equal((await empty(ev())).statusCode, 502);
});
