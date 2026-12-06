// 花費紀錄 + 每天的照片（LINE、KV 都是假的，D1 用 node:sqlite）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseCommand } from "../src/commands.js";
import { looksLikeNote } from "../src/capture.js";
import { fmtMoney, parseAmount, parseDay, extractAmount } from "../src/expenses.js";
import worker, { tick } from "../src/index.js";

const NOW = Date.parse("2026-12-07T04:00:00Z");     // 台北 12/7（一）12:00
const cmd = (t) => parseCommand(t, NOW);

// ── 解析 ──

test("expense: 各種記帳寫法", () => {
  const e = (t) => { const c = cmd(t); return c?.cmd === "expAdd" ? [c.cents, c.title, c.category, c.day] : c; };
  assert.deepEqual(e("花 85 午餐"), [8500, "午餐", "food", null]);
  assert.deepEqual(e("花85午餐"), [8500, "午餐", "food", null]);
  assert.deepEqual(e("花 午餐 85"), [8500, "午餐", "food", null]);
  assert.deepEqual(e("午餐 85"), [8500, "午餐", "food", null]);
  assert.deepEqual(e("warehouse 32.5"), [3250, "warehouse", "daily", null]);
  assert.deepEqual(e("加油 60"), [6000, "加油", "transport", null]);
  assert.deepEqual(e("花 80 尿布 牛奶"), [8000, "尿布 牛奶", "kids", null]);
  assert.deepEqual(e("昨天 午餐 85"), [8500, "午餐", "food", "2026-12-06"]);
  assert.deepEqual(e("12/5 加油 60"), [6000, "加油", "transport", "2026-12-05"]);
  assert.deepEqual(e("花 85 午餐 #小孩"), [8500, "午餐", "kids", null]);
  assert.deepEqual(e("花 1,200 房租"), [120000, "房租", "daily", null]);
  assert.deepEqual(e("花100元買菜"), [10000, "買菜", "other", null]);
  assert.deepEqual(e("Chemist Warehouse 45.5"), [4550, "Chemist Warehouse", "medical", null]);
  assert.deepEqual(e("花生 50"), [5000, "花生", "other", null]);
  // 年底打去年的日期
  assert.equal(parseDay("12/25", NOW), "2025-12-25");
  assert.equal(parseDay("2/30", NOW), null);
});

test("expense: 不跟其他指令、閒聊搶", () => {
  // 既有指令照舊
  assert.deepEqual(cmd("完成 3"), { cmd: "noteDone", ids: [3] });
  assert.deepEqual(cmd("完成 3 5 7"), { cmd: "noteDone", ids: [3, 5, 7] });
  assert.deepEqual(cmd("完成 #3 5"), { cmd: "noteDone", ids: [3, 5] });
  assert.deepEqual(cmd("刪除 3"), { cmd: "delete", ids: [3] });
  assert.equal(cmd("追蹤 25 王小明").cmd, "add");
  assert.equal(cmd("取消 3").cmd, "cancel");
  assert.equal(cmd("備註 3 帶健保卡").cmd, "label");
  assert.equal(cmd("附圖 3").cmd, "photoAsk");
  assert.equal(cmd("看圖 3").cmd, "photoShow");
  assert.equal(cmd("改 3 牛奶").cmd, "noteEdit");
  assert.equal(cmd("25").cmd, "number");
  assert.equal(cmd("提醒 明天 8點 帶傘").cmd, "remind");
  assert.equal(cmd("明天 8點 買牛奶").cmd, "noteAdd");
  assert.equal(cmd("買牛奶 85").cmd, "noteAdd");
  // 不是花費
  for (const t of ["列表 3", "說明 3", "明天 午餐 85", "午餐 8點", "午餐 12:30", "三樓 5", "第 3", "我 100", "ok 100", "午餐 85 好貴",
    "花了 3 個小時", "花了 3 天才好", "花費很高", "花 很多錢", "今天吃什麼 85", "午餐 007", "午餐 0", "午餐 1234567", "no 5", "8點 午餐 85",
    "晚餐吃什麼", "衛生紙沒了"]) {
    assert.equal(cmd(t), null, t);
  }
  // 受邀 / 閒聊的數字
  assert.equal(cmd("花費 85 午餐").cmd, "expAdd");
});

test("expense: 完成 N M 跟以前一樣，不記帳", () => {
  assert.deepEqual(cmd("完成 3 45"), { cmd: "noteDone", ids: [3, 45] });
  assert.deepEqual(cmd("完成 3 $45"), { cmd: "noteDone", ids: [3, 45] });
  assert.deepEqual(cmd("完成3 45元"), { cmd: "noteDone", ids: [3, 45] });
});

test("expense: 查詢、改、刪、幣別", () => {
  assert.deepEqual([cmd("花費").from, cmd("花費").to], ["2026-12-01", "2026-12-31"]);
  assert.deepEqual([cmd("花費 上個月").from, cmd("花費 上個月").to], ["2026-11-01", "2026-11-30"]);
  assert.deepEqual([cmd("花費 本週").from, cmd("花費 本週").to], ["2026-12-07", "2026-12-13"]);
  assert.equal(cmd("花費 餐飲").category, "food");
  assert.deepEqual([cmd("花費 上個月 交通").category, cmd("花費 上個月 交通").from], ["transport", "2026-11-01"]);
  assert.deepEqual([cmd("花費 12/7").day, cmd("花費 12/7").from], ["2026-12-07", "2026-12-07"]);
  assert.equal(cmd("花費 11月").from, "2026-11-01");
  assert.deepEqual(cmd("刪除花費 12"), { cmd: "expDelete", id: 12 });
  assert.equal(cmd("改花費 12 90").cents, 9000);
  assert.deepEqual(cmd("幣別 AUD"), { cmd: "currency", code: "AUD" });
  assert.deepEqual(cmd("幣別 澳幣"), { cmd: "currency", code: "AUD" });
  assert.deepEqual(cmd("幣別 清除"), { cmd: "currency", code: "" });
  assert.equal(cmd("幣別 XX").cmd, "usage");
  assert.equal(fmtMoney(8500), "$85");
  assert.equal(fmtMoney(3250), "$32.5");
  assert.equal(fmtMoney(123456, "AUD"), "A$1,234.56");
  assert.equal(parseAmount("32.555"), null);
});

// ── 自由格式：金額可以在前面、中間、後面，可帶幣別 ──

const add = (t) => { const c = cmd(t); return c?.cmd === "expAdd" ? [c.cents, c.currency ?? null, c.title, c.category, c.day] : c; };
const WOOL = "woolworths 牛奶、吐司、奶油、百香果淋醬、藍莓";

test("expense: 花費／記帳 後面接金額就是新增（Jack 回報的那句）", () => {
  assert.deepEqual(add("花費 woolworths 牛奶,吐司,奶油,百香果淋醬,藍莓 539台幣"), [53900, "TWD", WOOL, "food", null]);
  assert.deepEqual(add("記帳 woolworths 539"), [53900, null, "woolworths", "daily", null]);
  assert.deepEqual(add("剛剛花了 120 停車"), [12000, null, "停車", "transport", null]);
  assert.deepEqual(add("付了 50 咖啡"), [5000, null, "咖啡", "food", null]);
  assert.deepEqual(add("花了 85 午餐"), [8500, null, "午餐", "food", null]);
  assert.deepEqual(add("花費 午餐 85"), [8500, null, "午餐", "food", null]);
  assert.deepEqual(add("記帳 昨天 午餐 85"), [8500, null, "午餐", "food", "2026-12-06"]);
  assert.deepEqual(add("昨天 記帳 午餐 85"), [8500, null, "午餐", "food", "2026-12-06"]);
  assert.deepEqual(add("花費 12/5 加油 60"), [6000, null, "加油", "transport", "2026-12-05"]);
  assert.deepEqual(add("花費 午餐 #小孩 85"), [8500, null, "午餐", "kids", null]);
  assert.deepEqual(add("記帳 牛奶、吐司，奶油 共 120"), [12000, null, "牛奶、吐司、奶油", "food", null]);
  assert.deepEqual(add("記帳 全形　午餐　85"), [8500, null, "全形 午餐", "food", null]);
});

test("expense: 金額寫法（前面、中間、後面；元、塊、台幣、NT$、A$、$、澳幣、AUD）", () => {
  const amt = (t) => { const a = extractAmount(t); return [a.cents, a.currency]; };
  assert.deepEqual(amt("539台幣 woolworths"), [53900, "TWD"]);
  assert.deepEqual(amt("woolworths 539台幣 牛奶"), [53900, "TWD"]);
  assert.deepEqual(amt("woolworths 牛奶 539元"), [53900, null]);
  assert.deepEqual(amt("牛奶 539塊"), [53900, null]);
  assert.deepEqual(amt("牛奶 NT$539"), [53900, "TWD"]);
  assert.deepEqual(amt("牛奶 NT 539"), [53900, "TWD"]);
  assert.deepEqual(amt("牛奶 A$12.5"), [1250, "AUD"]);
  assert.deepEqual(amt("牛奶 $12.5"), [1250, null]);
  assert.deepEqual(amt("牛奶 12.5澳幣"), [1250, "AUD"]);
  assert.deepEqual(amt("牛奶 AUD 12.5"), [1250, "AUD"]);
  assert.deepEqual(amt("牛奶 12.5 aud"), [1250, "AUD"]);
  assert.deepEqual(amt("牛奶 US$3"), [300, "USD"]);
  assert.deepEqual(amt("牛奶 1,200 新台幣"), [120000, "TWD"]);
  assert.deepEqual(amt("牛奶 12 澳元"), [1200, "AUD"]);
  assert.deepEqual(amt("牛奶 85"), [8500, null]);
  assert.deepEqual(amt("85 牛奶"), [8500, null]);
  assert.deepEqual(amt("85牛奶"), [8500, null]);
  assert.deepEqual(amt("牛奶 85 吐司"), [8500, null]);
  assert.equal(extractAmount("牛奶 吐司"), null);
  assert.equal(extractAmount("牛奶 3 個"), null);
  assert.equal(extractAmount("12:30 到"), null);
  assert.equal(typeof extractAmount("牛奶 20元 吐司 30元"), "symbol");   // 兩個金額：分不出來
  // 金額在 add 指令裡
  assert.deepEqual(add("花費 牛奶 A$12.5"), [1250, "AUD", "牛奶", "food", null]);
  assert.deepEqual(add("花費 12.5澳幣 牛奶"), [1250, "AUD", "牛奶", "food", null]);
  assert.deepEqual(add("花費 NT$539 牛奶"), [53900, "TWD", "牛奶", "food", null]);
  assert.deepEqual(add("記帳 牛奶 $12.5"), [1250, null, "牛奶", "food", null]);
  assert.deepEqual(add("花 AUD 12.5 午餐"), [1250, "AUD", "午餐", "food", null]);
  assert.deepEqual(add("午餐 539台幣"), [53900, "TWD", "午餐", "food", null]);   // 沒有動詞的也能帶幣別
  assert.deepEqual(add("午餐 A$12.5"), [1250, "AUD", "午餐", "food", null]);
});

test("expense: 花費查詢照舊；看不懂的記帳句回格式提示，不沉默", () => {
  assert.equal(cmd("花費").cmd, "expQuery");
  assert.equal(cmd("花費 上個月").cmd, "expQuery");
  assert.equal(cmd("花費 本週").cmd, "expQuery");
  assert.equal(cmd("花費 餐飲").cmd, "expQuery");
  assert.equal(cmd("花費 12/7").cmd, "expQuery");
  assert.equal(cmd("花費 11月").cmd, "expQuery");
  assert.equal(cmd("花費 說明").cmd, "expHelp");
  assert.equal(cmd("記帳 說明").cmd, "expHelp");
  for (const t of ["花費 牛奶 20元 吐司 30元", "記帳 牛奶 5 吐司 6 奶油", "花費 abc 12345678", "花了 牛奶 0"]) {
    const c = cmd(t);
    assert.equal(c?.cmd, "usage", t);
    assert.match(c.reason, /記帳 woolworths/);
  }
  // 沒有金額（或是「3 個小時」這種）就不是記帳，也不吵人
  for (const t of ["花費很高", "花了 3 個小時", "花了 3 天才好", "記帳本在哪", "花了很多錢", "付了房租", "花了多少錢 100?"]) assert.equal(cmd(t), null, t);
  // 一定不送去 AI
  for (const t of ["花費 牛奶 20元 吐司 30元", "記帳 牛奶 5 吐司 6 奶油", WOOL + " 539台幣", "記帳 woolworths 539", "剛剛花了 120 停車", "付了 50 咖啡"]) {
    assert.equal(looksLikeNote(t), false, t);
  }
});

test("expense: 其他指令（記事、提醒、診所、完成…）不被新的記帳寫法搶走", () => {
  assert.equal(cmd("記 買 牛奶 539").cmd, "noteAdd");
  assert.equal(cmd("記一下 買牛奶 100").cmd, "noteAdd");
  assert.equal(cmd("買牛奶 100").cmd, "noteAdd");
  assert.equal(cmd("提醒 明天 8點 繳費 500").cmd, "remind");
  assert.equal(cmd("明天 8點 買牛奶").cmd, "noteAdd");
  assert.equal(cmd("追蹤 25 王小明").cmd, "add");
  assert.equal(cmd("燈號 王小明").cmd, "lookup");
  assert.equal(cmd("列表").cmd, "list");
  assert.deepEqual(cmd("完成 3 45"), { cmd: "noteDone", ids: [3, 45] });
  assert.deepEqual(cmd("刪除 3"), { cmd: "delete", ids: [3] });
  assert.equal(cmd("備註 3 帶健保卡").cmd, "label");
  assert.equal(cmd("25").cmd, "number");
  assert.equal(cmd("花生 50").cmd, "expAdd");        // 「花生」不是動詞「花」
  assert.equal(cmd("花生醬 200")?.title, "花生醬");
  assert.equal(cmd("付款提醒"), null);
});

test("expense: 改花費 — 金額、幣別、日期、分類、名稱，隨意搭配", () => {
  const ed = (t) => { const c = cmd(t); return c?.cmd === "expEdit" ? [c.id, c.cents, c.currency, c.day, c.category, c.title] : c; };
  assert.deepEqual(ed("改花費 12 90"), [12, 9000, undefined, null, null, null]);
  assert.deepEqual(ed("改花費 12 午餐"), [12, null, undefined, null, "food", "午餐"]);
  assert.deepEqual(ed("改花費 12 12/5"), [12, null, undefined, "2026-12-05", null, null]);
  assert.deepEqual(ed("改花費 12 昨天"), [12, null, undefined, "2026-12-06", null, null]);
  assert.deepEqual(ed("改花費 12 #小孩"), [12, null, undefined, null, "kids", null]);
  assert.deepEqual(ed("改花費 12 539台幣"), [12, 53900, "TWD", null, null, null]);
  assert.deepEqual(ed("改花費 12 A$12.5"), [12, 1250, "AUD", null, null, null]);
  assert.deepEqual(ed("改花費 12 12.5澳幣"), [12, 1250, "AUD", null, null, null]);
  assert.deepEqual(ed("改花費 12 昨天 #小孩 A$12.5"), [12, 1250, "AUD", "2026-12-06", "kids", null]);
  assert.deepEqual(ed("改花費 12 加油 12/5 60"), [12, 6000, undefined, "2026-12-05", "transport", "加油"]);
  assert.deepEqual(ed("改花費 12 午餐 #交通"), [12, null, undefined, null, "transport", "午餐"]);
  assert.deepEqual(ed("修改花費 12 90"), [12, 9000, undefined, null, null, null]);
  assert.deepEqual(ed("花費改 12 90"), [12, 9000, undefined, null, null, null]);
  assert.deepEqual(ed("花費 修改 12 昨天"), [12, null, undefined, "2026-12-06", null, null]);
  assert.deepEqual(ed("編輯花費 #12 牛奶"), [12, null, undefined, null, "food", "牛奶"]);
  assert.equal(cmd("改花費 12").cmd, "usage");
  assert.equal(cmd("改花費 12 牛奶 20元 吐司 30元").cmd, "usage");
  assert.equal(cmd("改 3 牛奶").cmd, "noteEdit");
});

test("photo: 指令解析（照片 12/7 是看，存到別天用「存照片」）", () => {
  assert.deepEqual(cmd("照片"), { cmd: "dayPhotoAsk", day: null });
  assert.deepEqual(cmd("收據"), { cmd: "dayPhotoAsk", day: null });
  assert.deepEqual(cmd("存照片 12/5"), { cmd: "dayPhotoAsk", day: "2026-12-05" });
  assert.deepEqual(cmd("收據 存 12/5"), { cmd: "dayPhotoAsk", day: "2026-12-05" });
  assert.deepEqual(cmd("照片 今天"), { cmd: "dayPhotoList", day: "2026-12-07", page: 1 });
  assert.deepEqual(cmd("收據 12/7"), { cmd: "dayPhotoList", day: "2026-12-07", page: 1 });
  assert.deepEqual(cmd("照片 12/7 第2頁"), { cmd: "dayPhotoList", day: "2026-12-07", page: 2 });
  assert.deepEqual(cmd("照片備註 2 超市"), { cmd: "dayPhotoCaption", day: "2026-12-07", n: 2, text: "超市" });
  assert.deepEqual(cmd("照片備註 12/5 2 超市"), { cmd: "dayPhotoCaption", day: "2026-12-05", n: 2, text: "超市" });
  assert.equal(cmd("照片備註 超市收據").n, null);
  assert.equal(cmd("照片備註 2").cmd, "usage");
  assert.deepEqual(cmd("刪除照片 12/7 2"), { cmd: "dayPhotoDelete", day: "2026-12-07", n: 2 });
  assert.equal(cmd("備註 3 帶健保卡").cmd, "label");
  assert.equal(cmd("備註 超市收據").cmd, "dayPhotoCaption");
  assert.equal(cmd("照片好美"), null);
  assert.equal(cmd("照片 好美"), null);
});

test("capture: 花費不會送去 AI", () => {
  for (const t of ["午餐 85", "加油 60", "花 85 午餐", "花了 3 個小時", "昨天 午餐 85", "花 80 買了一堆東西"]) assert.equal(looksLikeNote(t), false, t);
  assert.equal(looksLikeNote("衛生紙沒了"), true);
});

// ── 整個 webhook ──

function d1() {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  const prepare = (sql, args = []) => ({
    bind: (...a) => prepare(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
  });
  return { raw: db, prepare, batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; } };
}

function kv() {
  const m = new Map();
  return {
    m,
    put: async (k, v, o) => void m.set(k, { v, o }),
    delete: async (k) => void m.delete(k),
    getWithMetadata: async (k) => ({ value: m.get(k)?.v ?? null, metadata: m.get(k)?.o?.metadata }),
  };
}

const FAMILY = "Cfamily", GUEST = "Cguest";
const makeEnv = (o = {}) => ({
  LINE_CHANNEL_SECRET: "s", ALLOWED_CHAT_IDS: FAMILY, INVITE_CODE: "open", DB: d1(), IMAGES: kv(), ...o,
});

let clock = NOW;
let msgId = 1;
/** 送一批事件（同一個 webhook 裡的事件同時處理）；回傳每個事件的回覆 */
async function sendEvents(t, env, events, { chat = FAMILY, user = "U1", names = { U1: "Jack", U2: "媽媽" } } = {}) {
  const replies = [];
  t.mock.method(Date, "now", () => clock);
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.endsWith("/message/reply")) {
      const body = JSON.parse(init.body);
      replies.push({ token: body.replyToken, messages: body.messages });
      return new Response("{}");
    }
    if (u.includes("/content")) return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "image/jpeg" } });
    const who = u.split("/").pop();
    return new Response(JSON.stringify({ displayName: names[who] ?? "某人" }));
  });
  const body = JSON.stringify({ events: events.map((e, i) => {
    const source = { type: "group", groupId: chat, userId: e.user ?? user };
    const base = { replyToken: `r${i}`, source };
    if (e.image) return { ...base, type: "message", message: { type: "image", id: String(msgId++) } };
    if (e.postback) return { ...base, type: "postback", postback: { data: JSON.stringify(e.postback) } };
    return { ...base, type: "message", message: { type: "text", text: e.text } };
  }) });
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", {
    method: "POST", body, headers: { "x-line-signature": createHmac("sha256", "s").update(body).digest("base64") },
  }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  t.mock.restoreAll();
  return replies.sort((a, b) => a.token.localeCompare(b.token));
}
const say = async (t, env, text, o) => {
  const r = await sendEvents(t, env, [{ text, user: o?.user }], o);
  return { text: r.flatMap((x) => x.messages).map((m) => m.text ?? m.altText).join("\n"), msgs: r.flatMap((x) => x.messages) };
};
const rows = (env, sql, ...a) => env.DB.raw.prepare(sql).all(...a).map((r) => ({ ...r }));

test("ledger: 記帳、撤銷、改、刪、查詢（含付款人名稱與 📷）", async (t) => {
  const env = makeEnv();
  const a = await say(t, env, "花 85 午餐");
  assert.match(a.text, /^💰 已記 #1 午餐 \$85（餐飲｜Jack｜12\/7）/);
  assert.equal(a.msgs[0].quickReply.items[0].action.label, "↩️ 撤銷");
  await say(t, env, "加油 60.5", { user: "U2" });
  await say(t, env, "昨天 warehouse 32.5");
  await say(t, env, "花 300 尿布 #小孩");
  assert.deepEqual(rows(env, "SELECT cents, category, spent_on FROM expenses ORDER BY id").map((r) => [r.cents, r.category, r.spent_on]),
    [[8500, "food", "2026-12-07"], [6050, "transport", "2026-12-07"], [3250, "daily", "2026-12-06"], [30000, "kids", "2026-12-07"]]);

  assert.match((await say(t, env, "改花費 1 90")).text, /午餐 \$85（餐飲｜12\/7）\n→ 午餐 \$90（餐飲｜12\/7）/);
  const q = await say(t, env, "花費");
  assert.match(q.text, /花費 \$483（4 筆）/);
  assert.match(q.text, /🍼 小孩 \$300/);
  assert.match(q.text, /Jack \$422\.5｜媽媽 \$60\.5|媽媽 \$60\.5/);
  assert.match((await say(t, env, "花費 餐飲")).text, /餐飲 12月花費 \$90（1 筆）/);
  assert.match((await say(t, env, "花費 上個月")).text, /還沒有花費紀錄/);
  const day = (await say(t, env, "花費 12/6")).text;
  assert.match(day, /花費 \$32\.5（1 筆）[\s\S]*#3 warehouse \$32\.5/);

  assert.match((await say(t, env, "刪除花費 4")).text, /已刪除花費 #4/);
  assert.match((await say(t, env, "刪除花費 4")).text, /找不到/);
  const undo = await sendEvents(t, env, [{ postback: { a: "expundo", id: 2 } }]);
  assert.match(undo[0].messages[0].text, /已撤銷花費 #2/);
  assert.equal(rows(env, "SELECT * FROM expenses").length, 2);
});

test("ledger: 幣別", async (t) => {
  const env = makeEnv();
  assert.match((await say(t, env, "幣別")).text, /還沒設定幣別/);
  assert.match((await say(t, env, "幣別 AUD")).text, /A\$123\.45/);
  assert.match((await say(t, env, "花 85 午餐")).text, /午餐 A\$85（/);
  assert.match((await say(t, env, "花費")).text, /A\$85/);
  await say(t, env, "幣別 清除");
  assert.match((await say(t, env, "午餐 10")).text, /午餐 \$10（/);
});

test("ledger: 自由格式記帳＋別的幣別（逐筆標示，總額依幣別分開）", async (t) => {
  const env = makeEnv();
  await say(t, env, "幣別 AUD");
  const a = await say(t, env, "花費 woolworths 牛奶,吐司,奶油,百香果淋醬,藍莓 539台幣");
  assert.match(a.text, /^💰 已記 #1 woolworths 牛奶、吐司、奶油、百香果淋醬、藍莓 NT\$539（餐飲｜Jack｜12\/7）/);
  assert.match((await say(t, env, "午餐 85")).text, /午餐 A\$85（/);                 // 沒寫幣別＝聊天室的
  assert.match((await say(t, env, "記帳 加油 A$60")).text, /加油 A\$60（/);           // 同聊天室幣別
  assert.match((await say(t, env, "剛剛花了 120 停車")).text, /停車 A\$120（/);
  assert.deepEqual(rows(env, "SELECT currency FROM expenses ORDER BY id").map((r) => r.currency), ["TWD", null, null, null]);

  const q = (await say(t, env, "花費")).text;
  assert.match(q, /花費 A\$265｜NT\$539（4 筆）/);                                    // 不相加、不換算
  assert.match(q, /#1 12\/7 woolworths[^\n]* NT\$539｜/);
  assert.match(q, /#2 12\/7 午餐 A\$85｜/);
  assert.match((await say(t, env, "花費 餐飲")).text, /花費 A\$85｜NT\$539（2 筆）/);
  assert.match((await say(t, env, "花費 12/7")).text, /花費 A\$265｜NT\$539（4 筆）/);
  assert.match((await say(t, env, "照片 12/7")).text, /這天花費 A\$265｜NT\$539（4 筆）/);
  assert.match((await say(t, env, "刪除花費 1")).text, /NT\$539/);
  assert.match(JSON.stringify((await say(t, env, "選單")).msgs), /本月花費 A\$265\）/);

  // 改：金額＋幣別、日期、分類
  const e = (await say(t, env, "改花費 2 昨天 #小孩 12.5澳幣")).text;
  assert.match(e, /午餐 A\$85（餐飲｜12\/7）\n→ 午餐 A\$12\.5（小孩｜12\/6）/);
  const f = (await say(t, env, "改花費 2 539台幣")).text;
  assert.match(f, /→ 午餐 NT\$539（小孩｜12\/6）/);
  assert.deepEqual(rows(env, "SELECT cents, currency, category, spent_on FROM expenses WHERE id = 2").map((r) => [r.cents, r.currency, r.category, r.spent_on]),
    [[53900, "TWD", "kids", "2026-12-06"]]);
  const g = (await say(t, env, "改花費 2 A$20")).text;                                    // 回到聊天室的幣別
  assert.match(g, /NT\$539（小孩｜12\/6）\n→ 午餐 A\$20（/);
  assert.equal(rows(env, "SELECT currency FROM expenses WHERE id = 2")[0].currency, null);
  assert.match((await say(t, env, "花費 修改 2 12/1")).text, /→ 午餐 A\$20（小孩｜12\/1）/);
});

test("ledger: 聊天室沒設幣別、訊息寫了幣別 → 照訊息記；看不懂的記帳句回提示、不進 AI", async (t) => {
  const env = makeEnv();
  assert.match((await say(t, env, "記帳 牛奶 A$12.5")).text, /牛奶 A\$12\.5（/);
  assert.match((await say(t, env, "記帳 麵包 $4")).text, /麵包 \$4（/);
  assert.match((await say(t, env, "花費")).text, /花費 \$4｜A\$12\.5（2 筆）/);
  const hint = (await say(t, env, "花費 牛奶 20元 吐司 30元")).text;
  assert.match(hint, /看不懂這筆花費[\s\S]*記帳 woolworths/);
  assert.equal(rows(env, "SELECT * FROM expenses").length, 2);
  assert.equal(env.calls?.length ?? 0, 0);
});

test("ledger: 完成 N M 完成兩筆記事，不會記帳", async (t) => {
  const env = makeEnv();
  await say(t, env, "記 買 牛奶");          // #1
  await say(t, env, "記 買 麵");            // #2
  const r = await say(t, env, "完成 1 2");
  assert.match(r.text, /完成：牛奶、麵/);
  await say(t, env, "記 買 衛生紙");        // #3
  assert.match((await say(t, env, "完成 3 45")).text, /完成：衛生紙/);
  assert.equal(rows(env, "SELECT * FROM notes").length, 0);
  assert.equal(rows(env, "SELECT * FROM expenses").length, 0);
});

test("ledger: 不影響既有指令（備註 3、刪除 3、追蹤）", async (t) => {
  const env = makeEnv();
  await say(t, env, "記 買 牛奶");
  assert.match((await say(t, env, "刪除 1")).text, /已刪除記事/);
  assert.equal(rows(env, "SELECT * FROM expenses").length, 0);
  assert.match((await say(t, env, "備註 超市收據")).text, /格式：備註 3/);   // 還沒存過照片
  assert.equal(rows(env, "SELECT * FROM expenses").length, 0);
});

test("photos: 說「照片」後 5 分鐘內多張都存到今天，別人的不收", async (t) => {
  const env = makeEnv();
  const ask = await say(t, env, "照片");
  assert.match(ask.text, /5 分鐘[\s\S]*今天 12\/7/);
  // 一次傳 4 張（同時處理）＋別人 1 張
  const out = await sendEvents(t, env, [{ image: 1 }, { image: 1 }, { image: 1 }, { image: 1 }, { image: 1, user: "U2" }]);
  assert.equal(out.length, 4);   // U2 的照片沒回應
  const saved = rows(env, "SELECT seq, day, user_id FROM day_photos ORDER BY seq");
  assert.deepEqual(saved.map((r) => r.seq), [1, 2, 3, 4]);
  assert.ok(saved.every((r) => r.day === "2026-12-07" && r.user_id === "U1"));
  assert.equal(env.IMAGES.m.size, 8);   // 原圖 + 預覽
  assert.match(out.map((o) => o.messages[0].text).sort().join("|"), /第 1 張[\s\S]*第 4 張/);

  // 備註：最後存的那張、指定第 2 張、「備註 xxx」
  assert.match((await say(t, env, "照片備註 超市收據")).text, /已備註 今天 12\/7（一） 第 4 張：超市收據/);
  assert.match((await say(t, env, "照片備註 2 價目牌")).text, /第 2 張：價目牌/);
  assert.match((await say(t, env, "備註 超市 2")).text, /第 4 張：超市 2/);
  assert.match((await say(t, env, "照片備註 9 x")).text, /沒有第 9 張/);
  assert.deepEqual(rows(env, "SELECT seq, caption FROM day_photos ORDER BY seq").map((r) => r.caption), [null, "價目牌", null, "超市 2"]);

  // 5 分鐘後過期：照片不再存
  clock = NOW + 5 * 60_000 + 1000;
  assert.equal((await sendEvents(t, env, [{ image: 1 }])).length, 0);
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 4);
  clock = NOW;
});

test("photos: 存到指定日期、看那天（輪播＋花費）、刪除", async (t) => {
  const env = makeEnv();
  await say(t, env, "存照片 12/5");
  await sendEvents(t, env, [{ image: 1 }, { image: 1 }]);
  await say(t, env, "昨天 午餐 85");
  await say(t, env, "12/5 加油 60");
  await say(t, env, "12/5 午餐 40");
  await say(t, env, "照片備註 12/5 1 加油單");
  const list = await say(t, env, "照片 12/5");
  assert.match(list.text, /12\/5（六）[\s\S]*照片／單據 2 張[\s\S]*#1 加油單[\s\S]*這天花費 \$100（2 筆）[\s\S]*加油 \$60[\s\S]*午餐 \$40/);
  const carousel = list.msgs.find((m) => m.type === "flex");
  assert.equal(carousel.contents.contents.length, 2);
  assert.match(carousel.contents.contents[0].hero.url, /^https:\/\/x\/img\/[0-9a-f]{32}_p$/);
  // 花費摘要在有照片的日子旁標 📷
  assert.match((await say(t, env, "花費 12/5")).text, /📷 這天有 2 張/);
  assert.match((await say(t, env, "花費")).text, /12\/5📷2 午餐 \$40/);
  // 看原圖
  const one = await say(t, env, "看照片 12/5 2");
  assert.equal(one.msgs[1].type, "image");
  // 刪除
  assert.match((await say(t, env, "刪除照片 12/5 1")).text, /已刪除 12\/5（六） 第 1 張/);
  assert.equal(env.IMAGES.m.size, 2);
  assert.match((await say(t, env, "照片 12/5")).text, /照片／單據 1 張/);
  assert.match((await say(t, env, "刪除照片 12/5 1")).text, /沒有第 1 張/);
  // 沒有照片也沒花費
  assert.match((await say(t, env, "照片 11/1")).text, /沒有照片，也沒有花費/);
});

test("photos: 每天上限 30 張，滿了客氣地拒絕", async (t) => {
  const env = makeEnv();
  await say(t, env, "照片");
  for (let i = 0; i < 3; i++) await sendEvents(t, env, Array.from({ length: 10 }, () => ({ image: 1 })));
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 30);
  const over = await sendEvents(t, env, [{ image: 1 }, { image: 1 }]);
  assert.ok(over.every((o) => /最多 30 張/.test(o.messages[0].text)));
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 30);
  assert.equal(env.IMAGES.m.size, 60);        // 沒有多存
  assert.match((await say(t, env, "照片")).text, /已經 30 張[\s\S]*存照片 12\/5/);
  // 別天還可以
  await say(t, env, "存照片 12/5");
  assert.equal((await sendEvents(t, env, [{ image: 1 }]))[0].messages[0].text.includes("12/5"), true);
});

test("photos: 同一個人先要附圖給記事 / 先要存照片，只會有一種在等", async (t) => {
  const env = makeEnv();
  await say(t, env, "記 買 牛奶");
  await say(t, env, "附圖 1");
  await say(t, env, "照片");
  await sendEvents(t, env, [{ image: 1 }]);
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 1);
  assert.equal(rows(env, "SELECT image_key FROM notes")[0].image_key, null);
  await say(t, env, "附圖 1");
  await sendEvents(t, env, [{ image: 1 }]);
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 1);
  assert.ok(rows(env, "SELECT image_key FROM notes")[0].image_key);
});

test("invited: 每個聊天室各自的帳、各自的照片，互看不到", async (t) => {
  const env = makeEnv();
  await say(t, env, "加入 open", { chat: GUEST });
  await say(t, env, "花 85 午餐");
  await say(t, env, "花 10 咖啡", { chat: GUEST });
  await say(t, env, "幣別 AUD", { chat: GUEST });
  assert.match((await say(t, env, "花費")).text, /花費 \$85（1 筆）/);
  const g = await say(t, env, "花費", { chat: GUEST });
  assert.match(g.text, /花費 A\$10（1 筆）/);
  assert.doesNotMatch(g.text, /午餐/);
  // 別的聊天室不能刪我的花費
  assert.match((await say(t, env, "刪除花費 1", { chat: GUEST })).text, /找不到/);
  assert.match((await sendEvents(t, env, [{ postback: { a: "expundo", id: 1 } }], { chat: GUEST }))[0].messages[0].text, /已經刪除/);
  assert.equal(rows(env, "SELECT * FROM expenses").length, 2);

  await say(t, env, "存照片 12/5");
  await sendEvents(t, env, [{ image: 1 }]);
  await say(t, env, "存照片 12/5", { chat: GUEST });
  await sendEvents(t, env, [{ image: 1 }], { chat: GUEST });
  assert.deepEqual(rows(env, "SELECT chat_id, seq FROM day_photos ORDER BY id").map((r) => [r.chat_id, r.seq]), [[FAMILY, 1], [GUEST, 1]]);
  assert.match((await say(t, env, "照片 12/5", { chat: GUEST })).text, /照片／單據 1 張/);
  assert.match((await say(t, env, "刪除照片 12/5 1", { chat: GUEST })).text, /已刪除/);
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 1);
  assert.equal(rows(env, "SELECT chat_id FROM day_photos")[0].chat_id, FAMILY);
});

test("invited: 受邀聊天室每天照片張數較少", async (t) => {
  const env = makeEnv({ INVITED_PHOTO_DAILY_LIMIT: "2" });
  await say(t, env, "加入 open", { chat: GUEST });
  await say(t, env, "照片", { chat: GUEST });
  const out = await sendEvents(t, env, [{ image: 1 }, { image: 1 }, { image: 1 }], { chat: GUEST });
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 2);
  assert.ok(out.some((o) => /今天最多存 2 張/.test(o.messages[0].text)));
});

test("retention: PHOTO_RETENTION_DAYS 清掉太舊的照片，花費保留；沒設就永久保留", async (t) => {
  const env = makeEnv();
  await say(t, env, "存照片 11/1");
  await sendEvents(t, env, [{ image: 1 }]);
  await say(t, env, "存照片 12/6");
  await sendEvents(t, env, [{ image: 1 }]);
  await say(t, env, "11/1 午餐 85");
  const hour = Math.ceil(NOW / 3_600_000) * 3_600_000;
  t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  await tick(env, hour);
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 2);
  env.PHOTO_RETENTION_DAYS = "30";
  await tick(env, hour);
  assert.deepEqual(rows(env, "SELECT day FROM day_photos").map((r) => r.day), ["2026-12-06"]);
  assert.equal(env.IMAGES.m.size, 2);
  assert.equal(rows(env, "SELECT * FROM expenses").length, 1);
});

test("menu / 說明 有花費與單據", async (t) => {
  const env = makeEnv();
  await say(t, env, "花 85 午餐");
  const menu = await say(t, env, "選單");
  assert.match(JSON.stringify(menu.msgs[0]), /💰 花費[\s\S]*本月 \$85[\s\S]*📷 單據/);
  assert.match((await say(t, env, "說明")).text, /💰 花費[\s\S]*照片/);
  assert.match((await say(t, env, "花費 說明")).text, /花費 12\/7/);
});
