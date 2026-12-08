// 第二輪試用（住國外的家庭、合租群組）找到的 N1～N11 回歸測試。LINE、AI 都是假的，D1 用 node:sqlite
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker, { tick } from "../src/index.js";
import { parseCommand } from "../src/commands.js";
import { parseWhen, formatWhen } from "../src/when.js";
import { parseZone, dayIn } from "../src/tz.js";
import { signChatToken, __clearIdCacheForTest, __clearMemberCacheForTest } from "../src/appauth.js";

function d1(skip = "") {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) if (!skip || !f.startsWith(skip)) db.exec(readFileSync(new URL(f, dir), "utf8"));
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
  return { m, put: async (k, v) => void m.set(k, v), delete: async (k) => void m.delete(k), getWithMetadata: async (k) => ({ value: m.get(k) ?? null }) };
}

const FAMILY = "Cfamily";
const NOW = Date.parse("2026-12-07T01:00:00Z");     // 台北 12/7（一）09:00＝雪梨 12:00
const iso = (ms) => new Date(ms).toISOString().slice(0, 16);
const taipei = (ms) => iso(ms + 8 * 3600_000);
const makeEnv = (o = {}) => ({
  LINE_CHANNEL_SECRET: "s", ALLOWED_CHAT_IDS: FAMILY, DB: d1(), IMAGES: kv(), LIFF_ID: "1-a", LINE_LOGIN_CHANNEL_ID: "999", ...o,
});
const rows = (env, sql, ...a) => env.DB.raw.prepare(sql).all(...a).map((r) => ({ ...r }));

function mockLine(t, { now = NOW, members = null } = {}) {
  const seen = { replies: [], pushes: [] };
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.endsWith("/message/reply")) seen.replies.push(...JSON.parse(init.body).messages);
    if (u.endsWith("/message/push")) seen.pushes.push(JSON.parse(init.body));
    if (u.endsWith("/oauth2/v2.1/verify")) {
      const sub = new URLSearchParams(init.body).get("id_token");
      return new Response(JSON.stringify({ sub, aud: "999", exp: now / 1000 + 3600, name: sub }));
    }
    const m = u.match(/\/group\/[^/]+\/member\/(\w+)$/);
    if (m && members) {
      if (members.status) return new Response("", { status: members.status });
      if (!members.ids.includes(m[1])) return new Response("", { status: 404 });
    }
    return new Response(JSON.stringify({ displayName: "阿明" }));
  });
  return seen;
}

/** 送一則訊息或 postback，回傳 { text, msg } */
async function say(t, env, ev, { now = NOW, user = "U1", chat = FAMILY } = {}) {
  const seen = mockLine(t, { now });
  const e = typeof ev === "string" ? { type: "message", message: { type: "text", text: ev, id: "1" } }
    : { type: "postback", postback: { data: JSON.stringify(ev.data), params: ev.params } };
  const body = JSON.stringify({ events: [{ ...e, replyToken: "r", source: { type: "group", groupId: chat, userId: user } }] });
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", { method: "POST", body, headers: { "x-line-signature": createHmac("sha256", "s").update(body).digest("base64") } }),
    env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  const msg = seen.replies[0];
  return { text: msg?.text ?? "", msg };
}
const button = (r, label) => r.msg.quickReply.items.map((i) => i.action).find((a) => a.label.includes(label));
const press = (t, env, r, label, params, o) => say(t, env, { data: JSON.parse(button(r, label).data), params }, o);

async function api(t, env, method, path, { user = "U1", body, now = NOW, members = { ids: ["U1", "U2"] } } = {}) {
  mockLine(t, { now, members });
  __clearIdCacheForTest();
  const res = await worker.fetch(new Request(`https://x/app/api/${path}`, {
    method, headers: { Authorization: `Bearer ${user}`, "X-Chat-Token": await signChatToken(env, FAMILY, now), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }), env, { waitUntil: () => {} });
  return { status: res.status, body: await res.json() };
}

test("N1: am／pm", () => {
  for (const [text, at, rest] of [
    ["明天 3pm 接小孩", "2026-12-08T15:00", "接小孩"], ["明天 3:30pm 接小孩", "2026-12-08T15:30", "接小孩"],
    ["明天 8am 帶便當", "2026-12-08T08:00", "帶便當"], ["明天 8 PM 倒垃圾", "2026-12-08T20:00", "倒垃圾"],
    ["明天 12am 看流星", "2026-12-08T00:00", "看流星"], ["明天 12pm 午餐", "2026-12-08T12:00", "午餐"],
    ["tomorrow at 8a.m. bins", "2026-12-08T08:00", "bins"], ["3pm提醒我接小孩", "2026-12-07T15:00", "提醒我接小孩"],
  ]) {
    const w = parseWhen(text, NOW);
    assert.equal(taipei(w.at), at, text);
    assert.equal(w.rest, rest, text);
  }
  assert.equal(parseWhen("明天 13pm 開會", NOW), null);
});

test("N11: 明確要提醒的說法不會沒反應", () => {
  const set = (t, at, what) => { const c = parseCommand(t, NOW); assert.equal(c?.cmd, "remind", t); assert.equal(taipei(c.at), at, t); assert.equal(c.text, what, t); };
  set("十分鐘以後提醒我關瓦斯", "2026-12-07T09:10", "關瓦斯");
  set("3pm提醒我接小孩", "2026-12-07T15:00", "接小孩");
  set("明天 3pm 提醒我接小孩", "2026-12-08T15:00", "接小孩");
  set("remind me tomorrow 8am bins", "2026-12-08T08:00", "bins");
});

test("N11: 看不懂時間就明說；沒寫時間就回問", () => {
  for (const t of ["remind me next week bins", "remind me at 25:00 bins", "大概下午提醒我一下繳費喔"]) {
    assert.notEqual(parseCommand(t, NOW), null, t);
  }
  assert.equal(parseCommand("remind me next week bins", NOW).cmd, "usage");
  assert.equal(parseCommand("remind me bins", NOW).cmd, "remindAsk");
  for (const t of ["他昨天提醒我很多事", "謝謝你提醒我"]) assert.equal(parseCommand(t, NOW), null, t);
});

test("英文日期字不影響原本的花費與內容", () => {
  for (const t of ["today lunch 12", "Sunday roast 25", "sun screen 15"]) assert.equal(parseCommand(t, NOW)?.cmd, "expAdd", t);
  assert.equal(parseCommand("提醒 sun screen", NOW).cmd, "remindAsk");
  assert.equal(taipei(parseWhen("Friday 交表", NOW).at), "2026-12-11T08:00");
});

test("N10: 聊價格、打注音、只有 emoji 不會被記下", async (t) => {
  assert.equal(parseCommand("rent is 250", NOW), null);
  assert.equal(parseCommand("woolworths牛奶 3.5", NOW), null);
  assert.equal(parseCommand("Coles 20", NOW).cmd, "expAdd");
  assert.equal(parseCommand("要買ㄉ都買好了", NOW).cmd, "noteBulkDone");
  assert.equal(parseCommand("提醒我🎂", NOW).cmd, "remindAsk");
  const env = makeEnv();
  for (const x of ["rent is 250", "woolworths牛奶 3.5", "要買ㄉ都買好了", "提醒我🎂"]) await say(t, env, x);
  assert.equal(rows(env, "SELECT * FROM notes").length + rows(env, "SELECT * FROM expenses").length, 0);
});

test("N2: 時區指令、提醒與選擇器用當地時間、回覆標時區；台北聊天室不變", async (t) => {
  assert.equal(parseZone("雪梨"), "Australia/Sydney");
  assert.equal(parseZone("australia/sydney"), "Australia/Sydney");
  assert.equal(parseZone("America/Denver"), "America/Denver");
  assert.equal(parseZone("火星"), null);
  const env = makeEnv();
  assert.doesNotMatch((await say(t, env, "提醒 明天 8點 帶傘")).text, /時間）/);
  assert.match((await say(t, env, "時區 雪梨")).text, /時區設為 雪梨，現在是 12\/7（一）12:00/);
  const r = await say(t, env, "提醒 明天 8點 lunchbox");
  assert.match(r.text, /12\/8（二）08:00（雪梨時間） 提醒/);
  assert.equal(iso(rows(env, "SELECT due_at FROM reminders WHERE text = 'lunchbox'")[0].due_at), "2026-12-07T21:00");   // UTC+11
  assert.equal(button(r, "改時間").initial, "2026-12-07T13:00");
  await press(t, env, r, "改時間", { datetime: "2026-12-09T07:30" });
  assert.equal(iso(rows(env, "SELECT due_at FROM reminders WHERE text = 'lunchbox'")[0].due_at), "2026-12-08T20:30");
  assert.match((await say(t, env, "提醒列表")).text, /（雪梨時間）[\s\S]*12\/9（三）07:30　lunchbox/);
});

test("N2: 花費、照片、小程式的「今天」是當地日期；日光節約", async (t) => {
  const env = makeEnv();
  await say(t, env, "時區 雪梨");
  const late = Date.parse("2026-12-08T13:30:00Z");     // 台北 12/8 21:30＝雪梨 12/9 00:30
  assert.match((await say(t, env, "花 5 夜宵", { now: late })).text, /12\/9（雪梨時間）/);
  assert.equal((await api(t, env, "GET", "me", { now: late })).body.today, "2026-12-09");
  assert.equal((await api(t, env, "POST", "expenses", { now: late, body: { amount: "5", title: "x", date: "2026-12-09" } })).status, 201);
  // 雪梨冬天是 UTC+10
  assert.equal(iso(parseWhen("明天 8點", Date.parse("2027-06-01T00:00:00Z"), 8, 0, "Australia/Sydney").at), "2027-06-01T22:00");
  // 10/4 開始日光節約：切換前一天設隔天 8 點仍是當地 8 點
  const at = parseWhen("明天 8點", Date.parse("2026-10-03T02:00:00Z"), 8, 0, "Australia/Sydney").at;
  assert.match(formatWhen(at, at, "Australia/Sydney"), /10\/4（日）08:00/);
  assert.equal(dayIn(late), "2026-12-08");
});

test("N2: 還沒跑 migration 0016 也照常運作（台北），改時區會提示", async (t) => {
  const env = makeEnv({ DB: d1("0016") });
  assert.match((await say(t, env, "提醒 明天 8點 帶傘")).text, /12\/8（二）08:00 提醒/);
  assert.match((await say(t, env, "花 5 糖")).text, /已記/);
  assert.match((await say(t, env, "時區 雪梨")).text, /0016_chat_timezone/);
});

test("N6: 選擇器／快速回覆按兩次、兩個人各按一次都只設一個", async (t) => {
  const env = makeEnv();
  const ask = await say(t, env, "提醒 吃血壓藥");
  assert.match((await press(t, env, ask, "明天")).text, /好的/);
  assert.match((await press(t, env, ask, "明天", undefined, { user: "U2" })).text, /已經設過了 #1/);
  assert.equal(rows(env, "SELECT * FROM reminders").length, 1);
  // 同一張卡片設好後改過時間，再按原按鈕也不會多一個
  env.DB.raw.prepare("UPDATE reminders SET due_at = due_at + 3600000").run();
  assert.match((await press(t, env, ask, "明天")).text, /已經設過了 #1/);
  const note = await say(t, env, "記得買牛奶");
  await press(t, env, note, "設提醒", { datetime: "2026-12-08T17:00" });
  assert.match((await press(t, env, note, "設提醒", { datetime: "2026-12-08T17:00" })).text, /已經設過了/);
  assert.equal(rows(env, "SELECT * FROM reminders").length, 2);
});

test("N7: 授權列表／移除授權／回報列表只有管理者本人", async (t) => {
  const env = makeEnv({ ADMIN_USER_ID: "Ujack" });
  for (const x of ["授權列表", "移除授權 1", "回報列表"]) assert.match((await say(t, env, x)).text, /只有管理者本人/, x);
  assert.match((await say(t, env, "授權列表", { user: "Ujack" })).text, /受邀/);
  assert.match((await say(t, env, "回報列表", { user: "Ujack" })).text, /回報/);
});

test("N9: 改幣別只影響新的帳", async (t) => {
  const env = makeEnv();
  await say(t, env, "幣別 AUD");
  await say(t, env, "花 50 加油");
  env.DB.raw.prepare("INSERT INTO expenses (chat_id, num, cents, title, category, spent_on, created_at) VALUES (?, 9, 1000, '舊資料', 'other', '2026-12-01', 1)").run(FAMILY);
  assert.match((await say(t, env, "幣別 TWD")).text, /以前記的維持 澳幣（AUD）/);
  await say(t, env, "花 30 便當");
  const cur = Object.fromEntries(rows(env, "SELECT title, currency FROM expenses").map((r) => [r.title, r.currency]));
  assert.deepEqual(cur, { 加油: "AUD", 舊資料: "AUD", 便當: "TWD" });
});

test("N3: 小程式用內部 id，舊畫面不會動到重用編號的別筆", async (t) => {
  const env = makeEnv();
  const a = (await api(t, env, "POST", "notes", { body: { text: "A" } })).body.note;
  await say(t, env, `完成 ${a.num}`);
  const b = (await api(t, env, "POST", "notes", { body: { text: "阿公的藥" } })).body.note;
  assert.equal(b.num, a.num);
  const stale = await api(t, env, "POST", `notes/${a.id}/done`);
  assert.deepEqual([stale.status, stale.body.message], [404, "這筆已經不在了"]);
  assert.equal(rows(env, "SELECT text FROM notes")[0].text, "阿公的藥");

  const x = (await api(t, env, "POST", "expenses", { body: { amount: "1", title: "x" } })).body;
  await say(t, env, `刪除花費 ${x.num}`);
  await say(t, env, "花 99 阿公的藥");
  assert.equal((await api(t, env, "DELETE", `expenses/${x.id}`)).status, 404);
  assert.equal((await api(t, env, "PATCH", `expenses/${x.id}`, { body: { amount: "2" } })).status, 404);
  assert.equal(rows(env, "SELECT * FROM expenses").length, 1);
});

test("N5: 完成→復原會帶回附圖和提醒；過了 24 小時才刪圖", async (t) => {
  const env = makeEnv();
  await say(t, env, "明天帶 passport");
  env.DB.raw.prepare("UPDATE notes SET image_key = 'k1'").run();
  await env.IMAGES.put("img:k1", "x"); await env.IMAGES.put("img:k1_p", "x");
  const [{ id }] = rows(env, "SELECT id FROM notes");
  await api(t, env, "POST", `notes/${id}/done`);
  // 復原期間提醒到期：排程會因為記事不在而略過刪掉，復原要一起帶回來
  env.DB.raw.prepare("DELETE FROM reminders").run();
  const r = await api(t, env, "POST", "notes/restore", { body: { id } });
  assert.equal(r.status, 201);
  assert.equal(r.body.note.hasImage, true);
  assert.ok(r.body.note.dueAt);
  assert.equal(rows(env, "SELECT note_ids FROM reminders")[0].note_ids, String(id));
  assert.equal(env.IMAGES.m.size, 2);
  assert.equal((await api(t, env, "POST", "notes/restore", { body: { id } })).status, 400);

  await api(t, env, "POST", `notes/${id}/done`);
  mockLine(t);
  await tick(env, NOW + 23 * 3_600_000);
  assert.equal(env.IMAGES.m.size, 2);
  await tick(env, NOW + 25 * 3_600_000);
  assert.equal(env.IMAGES.m.size, 0);
  assert.equal((await api(t, env, "POST", "notes/restore", { body: { id }, now: NOW + 25 * 3_600_000 })).status, 400);
});

test("N8: 群組小程式只給現在還在群組的人；LINE 問不到時先擋", async (t) => {
  const env = makeEnv();
  __clearMemberCacheForTest();
  assert.equal((await api(t, env, "GET", "notes", { user: "Ustranger" })).status, 403);
  assert.equal((await api(t, env, "GET", "notes")).status, 200);
  // 快取過期後退群的人被擋
  const later = NOW + 6 * 60_000;
  assert.equal((await api(t, env, "GET", "notes", { now: later, members: { ids: [] } })).status, 403);
  const down = await api(t, env, "GET", "notes", { now: later, user: "U2", members: { status: 500, ids: [] } });
  assert.deepEqual([down.status, down.body.error], [503, "member_check_failed"]);
});
