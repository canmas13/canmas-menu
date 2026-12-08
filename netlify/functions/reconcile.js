// 排程（每 10 分鐘，見 netlify.toml；只在正式部署執行）：
// 找出 26 小時內建立、尚未付款的信用卡訂單，主動向綠界查詢，已付款就結算。
// 用來補上「綠界伺服器通知沒送到、客人付款後又直接關掉頁面」的情況。
// 也負責補做建單當下沒完成的動作（寫入 Sheet、通知店主、寄確認信給客人，見 lib/followup.js）。
// 順便清掉超過保存期限（預設 90 天）的訂單暫存與過期的限流紀錄：客戶個資不永久留在 Netlify（正式紀錄在 Google Sheet）。
const { shop, ecpayConfig, notifyEmail } = require("../lib/config");
const { createBlobStore } = require("../lib/store");
const { callAppsScript } = require("../lib/sheet");
const { sendMail } = require("../lib/mailer");
const { verifyOrderPayment } = require("../lib/verify");
const { runFollowups, hasPending, MAX_ATTEMPTS, MAX_AGE_MS } = require("../lib/followup");

const defaultDeps = {
  shop,
  now: () => new Date(),
  openStore: (event) => createBlobStore(event),
  sheetUpdate: (payload) => callAppsScript(payload),
  sheetAppend: (row, opts) => callAppsScript(row, opts),
  sendMail: (msg) => sendMail(msg),
  ecpay: () => ecpayConfig(),
};

const RETENTION_DAYS = 90;

function makeHandler(deps = defaultDeps) {
  return async function handler(event) {
    const store = deps.openStore(event);
    const now = deps.now().getTime();
    const retentionMs = (Number(deps.retentionDays) || RETENTION_DAYS) * 86400 * 1000;
    let checked = 0, settled = 0, purged = 0, followed = 0;
    const keys = await store.list("order:");
    // 排程函式約 30 秒會被結束：補做的動作最多用到第 22 秒
    const clock = deps.clock || (() => Date.now());
    const followDeadline = clock() + (deps.followupBudgetMs || 22000);
    for (const key of keys) {
      const order = await store.get(key).catch(() => null);
      if (!order) continue;
      const age = now - Date.parse(order.createdAt || 0);
      if (age > retentionMs && purged < 100) {
        await store.delete(key).then(() => purged++).catch((e) => console.warn("清除過期訂單暫存失敗", key, e.message));
        continue;
      }
      if (hasPending(order) && age < MAX_AGE_MS && (order.followupAttempts || 0) < MAX_ATTEMPTS) {
        const remaining = followDeadline - clock();
        if (remaining > 3000) {
          const r = await runFollowups(order, deps, { timeoutMs: Math.min(20000, remaining), ownerTo: notifyEmail() });
          order.followupAttempts = (order.followupAttempts || 0) + 1;
          if (r.done.length) followed++;
          if (r.failed.length && order.followupAttempts >= MAX_ATTEMPTS) {
            console.error(`訂單 ${order.orderNo} 補做 ${MAX_ATTEMPTS} 次仍失敗：${r.failed.join("、")}，請人工確認`);
          }
          // 補做期間付款通知（callback）可能已更新這張單：重讀最新版，只合併補做相關欄位，避免蓋掉付款狀態
          try {
            const latest = (await store.get(key)) || order;
            latest.pending = order.pending;
            latest.followupAttempts = order.followupAttempts;
            latest.notified = { ...(latest.notified || {}), ...Object.fromEntries(Object.entries(order.notified || {}).filter(([, v]) => v)) };
            await store.set(key, latest);
            Object.assign(order, latest);
          } catch (e) {
            console.warn("更新補做狀態失敗", key, e.message);
          }
        }
      }
      if (checked >= 60 || order.paid || order.paymentMethod !== "card") continue;
      if (!(age > 2 * 60 * 1000 && age < 26 * 3600 * 1000)) continue;
      checked++;
      try {
        const r = await verifyOrderPayment(order.orderNo, { store, deps });
        if (r && r.paid) settled++;
      } catch (e) {
        console.error("對帳查詢失敗", order.orderNo, e.message);
      }
    }
    // 限流紀錄過期就沒用了，一併清掉
    for (const key of await store.list("rl:")) {
      const rec = await store.get(key).catch(() => null);
      if (rec && rec.resetAt && rec.resetAt < now) await store.delete(key).catch(() => {});
    }
    console.log(`對帳完成：查詢 ${checked} 筆，補登已付款 ${settled} 筆，補做通知 ${followed} 筆，清除過期暫存 ${purged} 筆`);
    return { statusCode: 200, body: JSON.stringify({ checked, settled, purged, followed }) };
  };
}

exports.handler = makeHandler();
exports.makeHandler = makeHandler;
