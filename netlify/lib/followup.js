// 訂單成立後的「後續動作」：寫入 Google Sheet、通知店主、寄確認信給客人。
// 這些動作任何一個慢或失敗，都不該讓客人的訂單失敗：訂單已存進 Netlify Blobs，
// 沒完成的動作記在 order.pending，由排程（reconcile，每 10 分鐘）自動補做。
// Apps Script 以訂單編號去重，重送不會多一列；所以「逾時但其實已寫入」時重送也安全。
const { toSheetRow } = require("./sheet");
const { renderCustomerEmail, renderOwnerEmail } = require("./emailTemplates");

const MAX_ATTEMPTS = 8; // 排程補做的上限（約 80 分鐘內重試 8 次）
const MAX_AGE_MS = 3 * 24 * 3600 * 1000; // 超過 3 天的訂單不再補做

function withTimeout(promise, ms, label) {
  let timer;
  const t = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 逾時（${ms}ms）`)), ms);
  });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

function hasPending(order) {
  return Boolean(order && order.pending && Object.values(order.pending).some(Boolean));
}

// 依 order.pending 執行尚未完成的動作（同時進行），完成的從 pending 移除。
// 直接修改傳入的 order，回傳 { done: [...], failed: [...] }
async function runFollowups(order, deps, { timeoutMs, ownerTo }) {
  const tasks = {
    sheet: () => deps.sheetAppend(toSheetRow(order, order.status), { timeoutMs }),
    ownerMail: () => {
      const m = renderOwnerEmail(order, deps.shop);
      return deps.sendMail({ to: ownerTo, subject: m.subject, html: m.html, text: m.text });
    },
    customerMail: () => {
      const m = renderCustomerEmail(order, deps.shop);
      return deps.sendMail({ to: order.customer.email, subject: m.subject, html: m.html, text: m.text });
    },
  };
  const keys = Object.keys(order.pending || {}).filter((k) => order.pending[k] && tasks[k]);
  const results = await Promise.allSettled(keys.map((k) => withTimeout(Promise.resolve().then(tasks[k]), timeoutMs, k)));
  const done = [];
  const failed = [];
  results.forEach((r, i) => {
    const k = keys[i];
    if (r.status === "fulfilled") {
      done.push(k);
      delete order.pending[k];
      if (k === "ownerMail") order.notified.owner = true;
      if (k === "customerMail") order.notified.customer = true;
    } else {
      failed.push(k);
      console.error(`訂單 ${order.orderNo} 的 ${k} 未完成：`, r.reason && r.reason.message);
    }
  });
  return { done, failed };
}

module.exports = { runFollowups, hasPending, withTimeout, MAX_ATTEMPTS, MAX_AGE_MS };
