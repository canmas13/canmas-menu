// POST /.netlify/functions/create-order
// 前端「確認送出」唯一的入口：驗證 → 後端重算金額 → 建立訂單 → 通知 →（信用卡）回傳綠界表單參數
const { shop, ecpayConfig, sheetCsvUrl, notifyEmail, env } = require("../lib/config");
const { UserError } = require("../lib/errors");
const { header, json, corsHeaders, clientIp, readBody, isAllowedOrigin } = require("../lib/http");
const { validateCustomer, validatePaymentMethod } = require("../lib/validate");
const { fetchCatalog, STALE_MS } = require("../lib/catalog");
const { priceCart, generateOrderNo } = require("../lib/pricing");
const { createBlobStore, rateLimit } = require("../lib/store");
const { callAppsScript, toSheetRow } = require("../lib/sheet");
const { sendMail } = require("../lib/mailer");
const { buildCheckoutParams, formatTaipei } = require("../lib/ecpay");
const { runFollowups } = require("../lib/followup");

const defaultDeps = {
  shop,
  now: () => new Date(),
  openStore: (event) => createBlobStore(event),
  getProducts: () => fetchCatalog(sheetCsvUrl()),
  sheetAppend: (row, opts) => callAppsScript(row, opts),
  sendMail: (msg) => sendMail(msg),
  ecpay: () => ecpayConfig(),
  generateOrderNo: () => generateOrderNo(),
  // Netlify 同步函式約 10 秒就會被強制結束；建單後的動作要在這個時間內收尾，來不及的交給排程補做
  budgetMs: 8500,
  clock: () => Date.now(),
};

// 讀商品表（計價用）。Google 的 CSV 偶爾卡住：讀不到時改用存在 Blobs 的上一份快照（7 天內）
let lastSnapshot = null; // 同一份商品表（快取 60 秒內）只存一次快照
async function loadProducts(deps, store, clock) {
  try {
    const products = await deps.getProducts();
    if (products !== lastSnapshot) {
      try {
        await store.set("catalog:snapshot", { at: clock(), products });
        lastSnapshot = products;
      } catch (e) {
        console.warn("商品表快照儲存失敗", e.message);
      }
    }
    return products;
  } catch (e) {
    console.error("商品表讀取失敗，嘗試使用快照", e && e.message);
    const snap = await store.get("catalog:snapshot").catch(() => null);
    if (snap && Array.isArray(snap.products) && snap.products.length && clock() - snap.at < STALE_MS) return snap.products;
    throw new UserError("商品清單暫時讀取不到，請稍後再試，或直接聯繫我們", 503);
  }
}

// 綠界付款結果通知（ReturnURL）要打到「這個函式所在的網址」，部署預覽也能自己測
function callbackUrl(event) {
  const override = env("CALLBACK_BASE_URL");
  let base;
  if (override) base = override.replace(/\/$/, "");
  else {
    // 只信任自己的網域（正式站、分支預覽），避免偽造的 Host 標頭把付款通知導到別處
    const host = header(event, "x-forwarded-host") || header(event, "host") || "";
    base = /^[a-z0-9.-]+$/i.test(host) && isAllowedOrigin("https://" + host) ? "https://" + host : "https://menu.canmas.com.tw";
  }
  return base + "/.netlify/functions/callback";
}

function makeHandler(deps = defaultDeps) {
  const clock = deps.clock || (() => Date.now());
  const budgetMs = deps.budgetMs || 8500;
  return async function handler(event) {
    const origin = header(event, "origin");
    if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: corsHeaders(origin), body: "" };
    if (event.httpMethod !== "POST") return json(405, { status: "error", message: "Method Not Allowed" }, origin);

    const startedAt = clock();
    try {
      const raw = readBody(event);
      if (raw.length > 20000) throw new UserError("資料過大", 413);
      let input;
      try {
        input = JSON.parse(raw);
      } catch {
        throw new UserError("資料格式錯誤");
      }
      // 蜜罐欄位：真人看不到也不會填，機器人填了就假裝成功並丟棄
      if (input.hp) return json(200, { status: "ok", ignored: true }, origin);

      const paymentMethod = validatePaymentMethod(input.paymentMethod);
      const customer = validateCustomer(input.customer);
      const now = deps.now();
      const store = deps.openStore(event);

      const ipOk = await rateLimit(store, "ip:" + clientIp(event), { limit: 8, windowSec: 3600, nowMs: now.getTime() });
      const mailOk = await rateLimit(store, "mail:" + customer.email, { limit: 4, windowSec: 3600, nowMs: now.getTime() });
      // 全站總量上限：就算攻擊者換 IP、換 Email，也無法大量觸發寄信
      const globalOk = ipOk && mailOk && (await rateLimit(store, "global", { limit: 40, windowSec: 3600, nowMs: now.getTime() }));
      if (!ipOk || !mailOk || !globalOk) throw new UserError("操作過於頻繁，請稍後再試，或直接聯繫我們", 429);

      const products = await loadProducts(deps, store, clock);
      const quote = priceCart(input.items, products, deps.shop);

      const orderNo = deps.generateOrderNo();
      const order = {
        orderNo,
        createdAt: now.toISOString(),
        createdAtText: formatTaipei(now).slice(0, 16),
        customer,
        lines: quote.lines,
        subtotal: quote.subtotal,
        shipping: quote.shipping,
        total: quote.total,
        paymentMethod,
        paid: false,
        status: paymentMethod === "card" ? "待付款（信用卡）" : "待匯款",
        notified: { customer: false, owner: false },
        // 付款後導回的網站：從預覽站下單就回預覽站，否則回正式站
        returnBase: origin && isAllowedOrigin(origin) ? origin.replace(/\/$/, "") : deps.shop.brand.shopUrl,
      };

      // 建單後要做的事：寫入 Sheet；ATM 另外通知店主、寄確認信給客人
      //（信用卡：客人可能放棄付款，店主與客人都等付款成功才由 callback 通知）
      const isCard = paymentMethod === "card";
      order.pending = isCard ? { sheet: true } : { sheet: true, ownerMail: true, customerMail: true };
      order.followupAttempts = 0;

      // 先存一份：之後綠界的付款通知、排程補做都靠它找回訂單內容
      let saved = true;
      try {
        await store.set("order:" + orderNo, order);
      } catch (e) {
        saved = false;
        console.error("訂單暫存失敗", orderNo, e);
        if (isCard) throw new UserError("系統暫時無法建立付款，請稍後再試，或改用 ATM 匯款", 503);
      }

      const timeoutMs = Math.max(2500, budgetMs - (clock() - startedAt));
      const { failed } = await runFollowups(order, deps, { timeoutMs, ownerTo: notifyEmail() });
      order.followupAttempts = failed.length ? 1 : 0;
      // 沒存進 Blobs、又沒寫進 Sheet、也沒通知到店主：店家完全不知道這張單，只能請客人重下
      if (!saved && failed.includes("sheet") && (isCard || failed.includes("ownerMail"))) {
        throw new Error("訂單暫存、Sheet 與店主通知都失敗，訂單 " + orderNo + " 未能送達店家");
      }
      if (failed.length) console.warn(`訂單 ${orderNo} 已成立，以下動作交由排程補做：${failed.join("、")}`);
      const emailStatus = isCard ? "pending" : order.notified.customer ? "sent" : "failed";
      if (saved) {
        try {
          await store.set("order:" + orderNo, order);
        } catch (e) {
          console.warn("更新通知狀態失敗", orderNo, e.message);
        }
      }

      const result = {
        status: "ok",
        orderNo,
        paymentMethod,
        subtotal: order.subtotal,
        shipping: order.shipping,
        total: order.total,
        email: emailStatus,
      };
      if (paymentMethod === "card") {
        result.ecpay = buildCheckoutParams(order, {
          cfg: deps.ecpay(),
          returnUrl: callbackUrl(event),
          orderResultUrl: callbackUrl(event).replace(/\/callback$/, "/payment-result"),
          clientBackUrl: order.returnBase + "/?order=" + orderNo,
          now,
        });
      }
      return json(200, result, origin);
    } catch (e) {
      if (e instanceof UserError) return json(e.status, { status: "error", message: e.message }, origin);
      const ref = Date.now().toString(36);
      console.error("create-order 失敗 ref=" + ref, e);
      return json(500, { status: "error", message: `系統忙碌，訂單未成立，請稍後再試或直接聯繫我們（代碼 ${ref}）` }, origin);
    }
  };
}

exports.handler = makeHandler();
exports.makeHandler = makeHandler;
