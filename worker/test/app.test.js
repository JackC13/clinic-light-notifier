// LINE 小程式（LIFF）：token 簽章、ID token 驗證（假的 LINE）、授權、API 增刪改查
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { parseCommand } from "../src/commands.js";
import { signChatToken, verifyChatToken, appLink, appConfigured, __clearIdCacheForTest, __clearMemberCacheForTest, TOKEN_TTL_MS, PINNED_TTL_MS } from "../src/appauth.js";
import { appHtml } from "../src/appui.js";
import { storageLimit, storedBytes, measureImages } from "../src/storage.js";

const NOW = Date.parse("2026-12-07T04:00:00Z");     // 台北 12/7（一）12:00
const FAMILY = "Cfamily", GUEST = "Cguest", STRANGER = "Cstranger";
const LOGIN = "1234567890";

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

const kv = () => {
  const m = new Map();
  return { m, put: async (k, v) => void m.set(k, v), delete: async (k) => void m.delete(k), getWithMetadata: async (k) => ({ value: m.get(k) ?? null }) };
};

const makeEnv = (o = {}) => ({
  LINE_CHANNEL_SECRET: "chan-secret", ALLOWED_CHAT_IDS: FAMILY, INVITE_CODE: "open", DB: d1(), IMAGES: kv(),
  LIFF_ID: "1234-abcd", LINE_LOGIN_CHANNEL_ID: LOGIN, ...o,
});
const rows = (env, sql, ...a) => env.DB.raw.prepare(sql).all(...a).map((r) => ({ ...r }));

/** 假的 LINE：ID token 驗證、成員資料；記下所有呼叫（確認沒有推播） */
function fakeLine(t, { users = { "tok-U1": { sub: "U1", name: "Jack" }, "tok-U2": { sub: "U2", name: "媽媽" }, "tok-U9": { sub: "U9", name: "路人" } }, aud = LOGIN, exp = Math.floor(NOW / 1000) + 3600 } = {}) {
  const calls = [];
  t.mock.method(Date, "now", () => NOW);
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    calls.push(u);
    if (u.endsWith("/oauth2/v2.1/verify")) {
      const p = new URLSearchParams(init.body);
      assert.equal(p.get("client_id"), LOGIN);
      const u = users[p.get("id_token")];
      if (!u) return new Response(JSON.stringify({ error: "invalid_request" }), { status: 400 });
      return new Response(JSON.stringify({ iss: "https://access.line.me", sub: u.sub, aud, exp, iat: exp - 3600, name: u.name }));
    }
    if (/\/(group|room)\/[^/]+\/member\//.test(u) || u.includes("/profile/")) return new Response(JSON.stringify({ displayName: "LINE名字" }));
    if (u.includes("/summary")) return new Response(JSON.stringify({ groupName: "Hamilton homestead" }));
    return new Response("{}");
  });
  return calls;
}

async function call(env, method, path, { chat = FAMILY, id = "tok-U1", body, token, headers = {} } = {}) {
  const tok = token ?? (chat ? await signChatToken(env, chat, NOW) : "");
  const res = await worker.fetch(new Request(`https://x/app/api/${path}`, {
    method,
    headers: { ...(id ? { Authorization: `Bearer ${id}` } : {}), "X-Chat-Token": tok, "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, { waitUntil: () => {} });
  return { status: res.status, body: await res.json() };
}

// ───────────────────────── token ─────────────────────────

test("app token: 簽章、驗證、30 天效期", async () => {
  const env = makeEnv();
  const tok = await signChatToken(env, FAMILY, NOW);
  assert.deepEqual(await verifyChatToken(env, tok, NOW), { chatId: FAMILY });
  assert.deepEqual(await verifyChatToken(env, tok, NOW + TOKEN_TTL_MS - 1000), { chatId: FAMILY });
  assert.deepEqual(await verifyChatToken(env, tok, NOW + TOKEN_TTL_MS + 2000), { error: "expired" });
  assert.equal(TOKEN_TTL_MS, 30 * 86400_000);
  // 網址安全（可直接放進連結）
  assert.match(tok, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
});

test("app token: 竄改、換金鑰、亂字串都不過", async () => {
  const env = makeEnv();
  const tok = await signChatToken(env, FAMILY, NOW);
  const [payload, sig] = tok.split(".");
  // 把聊天室換成別人的、簽章不變
  const forged = Buffer.from(JSON.stringify({ c: GUEST, e: Math.floor(NOW / 1000) + 99999 })).toString("base64url");
  for (const bad of [`${forged}.${sig}`, `${payload}.${sig.slice(0, -2)}AA`, `${payload}.`, `.${sig}`, payload, "", "a.b.c", "????.????", null, undefined, `${payload}.${sig}.x`]) {
    assert.deepEqual(await verifyChatToken(env, bad, NOW), { error: "bad_token" }, String(bad));
  }
  assert.deepEqual(await verifyChatToken(makeEnv({ LINE_CHANNEL_SECRET: "other" }), tok, NOW), { error: "bad_token" });
  // 沒有簽章金鑰：一律不過
  assert.deepEqual(await verifyChatToken({}, tok, NOW), { error: "bad_token" });
  // 直接拿 webhook 的簽章（沒有前綴）當 token 簽章也不行
  const plain = createHmac("sha256", "chan-secret").update(payload).digest("base64url");
  assert.deepEqual(await verifyChatToken(env, `${payload}.${plain}`, NOW), { error: "bad_token" });
});

test("app token: APP_SIGNING_KEY 優先，沒設就用 LINE_CHANNEL_SECRET", async () => {
  const a = makeEnv({ APP_SIGNING_KEY: "own-key" });
  const tok = await signChatToken(a, FAMILY, NOW);
  assert.equal((await verifyChatToken(a, tok, NOW)).chatId, FAMILY);
  assert.equal((await verifyChatToken(makeEnv(), tok, NOW)).error, "bad_token");
});

test("app 連結：沒設定就沒有；有設定指向 liff.line.me 並帶 token 與頁面", async () => {
  assert.equal(await appLink(makeEnv({ LIFF_ID: "" }), FAMILY, "notes", NOW), null);
  assert.equal(await appLink(makeEnv({ LINE_LOGIN_CHANNEL_ID: "" }), FAMILY, "notes", NOW), null);
  assert.equal(appConfigured(makeEnv()), true);
  const env = makeEnv();
  const link = new URL(await appLink(env, FAMILY, "expense", NOW));
  assert.equal(link.origin + link.pathname, "https://liff.line.me/1234-abcd");
  assert.equal(link.searchParams.get("v"), "expense");
  assert.equal((await verifyChatToken(env, link.searchParams.get("c"), NOW)).chatId, FAMILY);
});

// ───────────────────────── 頁面 ─────────────────────────

test("/app：沒設定時頁面不帶 LIFF_ID（顯示還沒設定）；有設定帶 LIFF_ID 和 SDK", async () => {
  const get = async (env) => {
    const res = await worker.fetch(new Request("https://x/app"), env, { waitUntil() {} });
    return { res, html: await res.text() };
  };
  const off = await get(makeEnv({ LIFF_ID: "", LINE_LOGIN_CHANNEL_ID: "" }));
  assert.equal(off.res.status, 200);
  assert.match(off.res.headers.get("content-type"), /text\/html/);
  assert.match(off.html, /var LIFF_ID = "";/);
  assert.match(off.html, /小程式還沒設定好/);
  const on = await get(makeEnv());
  assert.match(on.html, /var LIFF_ID = "1234-abcd";/);
  assert.match(on.html, /https:\/\/static\.line-scdn\.net\/liff\/edge\/2\/sdk\.js/);
  assert.match(on.res.headers.get("referrer-policy"), /no-referrer/);
  assert.equal(on.res.headers.get("cache-control"), "private, no-cache");
  // LIFF_ID 裡有怪字元不能跑進 script
  assert.match(appHtml(makeEnv({ LIFF_ID: '1";alert(1);"' })), /var LIFF_ID = "1alert1";/);
  assert.equal((await worker.fetch(new Request("https://x/app", { method: "POST" }), makeEnv(), {})).status, 405);
  // 不能有 JS 樣板字串語法跑進頁面（String.raw 裡的 ${}）
  assert.doesNotMatch(on.html, /\$\{/);
});

// ───────────────────────── 授權 ─────────────────────────

test("app auth: 沒設定 503；沒登入、ID token 不對 401", async (t) => {
  fakeLine(t);
  assert.equal((await call(makeEnv({ LIFF_ID: "" }), "GET", "notes")).status, 503);
  assert.equal((await call(makeEnv({ LINE_LOGIN_CHANNEL_ID: "" }), "GET", "notes")).body.error, "not_configured");
  const env = makeEnv();
  assert.deepEqual((await call(env, "GET", "notes", { id: null })).body.error, "no_login");
  assert.equal((await call(env, "GET", "notes", { id: "tok-nobody" })).status, 401);
  assert.equal((await call(env, "GET", "notes", { id: "x".repeat(5000) })).status, 401);
});

test("app auth: ID token 的對象（aud）不是我們的 Login 頻道就拒絕；過期也拒絕", async (t) => {
  fakeLine(t, { aud: "someone-else" });
  __clearIdCacheForTest();
  assert.equal((await call(makeEnv(), "GET", "notes")).status, 401);
  t.mock.restoreAll();
  fakeLine(t, { exp: Math.floor(NOW / 1000) - 10 });
  __clearIdCacheForTest();
  assert.equal((await call(makeEnv(), "GET", "notes")).status, 401);
});

test("app auth: 聊天室 token 過期、被改、沒帶", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  const old = await signChatToken(env, FAMILY, NOW - TOKEN_TTL_MS - 5000);
  assert.deepEqual((await call(env, "GET", "notes", { token: old })).body.error, "expired");
  assert.equal((await call(env, "GET", "notes", { token: "abc.def" })).body.error, "bad_token");
  assert.equal((await call(env, "GET", "notes", { token: "" })).status, 401);
});

test("app auth: 沒授權的聊天室（不在名單、沒受邀）一律 403，連簽對 token 也一樣", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  const r = await call(env, "GET", "notes", { chat: STRANGER });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, "forbidden");
  assert.equal((await call(env, "POST", "notes", { chat: STRANGER, body: { text: "x" } })).status, 403);
  assert.equal(rows(env, "SELECT * FROM notes").length, 0);
  // 邀請碼加入的聊天室就可以
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at, label) VALUES (?, 1, '訪客')").run(GUEST);
  assert.equal((await call(env, "GET", "notes", { chat: GUEST })).status, 200);
  // 被移除授權後立刻不能用
  env.DB.raw.prepare("DELETE FROM invited_chats").run();
  assert.equal((await call(env, "GET", "notes", { chat: GUEST })).status, 403);
});

test("app auth: 一對一聊天只有本人可以；群組要問 LINE 確認是成員（5 分鐘快取）", async (t) => {
  const calls = fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv({ ALLOWED_CHAT_IDS: `${FAMILY},U1` });
  assert.equal((await call(env, "GET", "notes", { chat: "U1", id: "tok-U1" })).status, 200);
  assert.equal((await call(env, "GET", "notes", { chat: "U1", id: "tok-U2" })).status, 403);

  assert.equal(rows(env, "SELECT * FROM members").length, 0);
  assert.equal((await call(env, "GET", "notes", { id: "tok-U2" })).status, 200);
  assert.deepEqual(rows(env, "SELECT chat_id, user_id, name FROM members"), [{ chat_id: FAMILY, user_id: "U2", name: "LINE名字" }]);
  const before = calls.length;
  await call(env, "GET", "notes", { id: "tok-U2" });
  assert.equal(calls.filter((u) => u.includes("/member/")).length, 1, "5 分鐘內不用再問 LINE");
  assert.ok(calls.length >= before);
});

test("app auth: 每個人每分鐘有呼叫上限", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  let last;
  for (let i = 0; i < 95; i++) last = await call(env, "GET", "notes");
  assert.equal(last.status, 429);
  assert.equal(last.body.error, "rate_limited");
  // 別人不受影響
  assert.equal((await call(env, "GET", "notes", { id: "tok-U2" })).status, 200);
});

// ───────────────────────── 記事 ─────────────────────────

test("app notes: 新增、列出、修改、換分類、完成、復原（每個聊天室自己的編號、有歷史紀錄）", async (t) => {
  const calls = fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at) VALUES (?, 1)").run(GUEST);

  const a = await call(env, "POST", "notes", { body: { category: "buy", text: "  牛奶  " } });
  assert.equal(a.status, 201);
  assert.deepEqual(a.body.note, { id: 1, num: 1, category: "buy", text: "牛奶", hasImage: false, dueAt: null, dueWall: null });
  await call(env, "POST", "notes", { body: { category: "bring", text: "健保卡" } });
  // 別的聊天室也從 #1 開始，而且互相看不到
  const g = await call(env, "POST", "notes", { chat: GUEST, body: { category: "todo", text: "繳費" } });
  assert.equal(g.body.note.num, 1);

  const list = await call(env, "GET", "notes");
  assert.deepEqual(list.body.notes.map((n) => [n.num, n.category, n.text]), [[1, "buy", "牛奶"], [2, "bring", "健保卡"]]);
  assert.deepEqual((await call(env, "GET", "notes", { chat: GUEST })).body.notes.map((n) => n.text), ["繳費"]);

  // 其他聊天室的編號動不到
  assert.equal((await call(env, "PATCH", "notes/2", { chat: GUEST, body: { text: "hack" } })).status, 404);
  assert.equal((await call(env, "POST", "notes/2/done", { chat: GUEST })).status, 404);
  assert.equal(rows(env, "SELECT * FROM notes WHERE chat_id = ?", FAMILY).length, 2);

  // 改文字 + 換分類
  const e = await call(env, "PATCH", "notes/1", { body: { text: "鮮奶", category: "todo" } });
  assert.deepEqual([e.body.note.text, e.body.note.category], ["鮮奶", "todo"]);
  assert.equal((await call(env, "PATCH", "notes/1", { body: { category: "nope" } })).status, 400);
  assert.equal((await call(env, "PATCH", "notes/1", { body: { text: "   " } })).status, 400);
  assert.equal((await call(env, "PATCH", "notes/99", { body: { text: "x" } })).status, 404);

  // 完成＝跟聊天室「完成 2」一樣把記事拿掉；附圖留到復原期限過後
  env.DB.raw.prepare("UPDATE notes SET image_key = 'k1' WHERE num = 2 AND chat_id = ?").run(FAMILY);
  await env.IMAGES.put("img:k1", "x"); await env.IMAGES.put("img:k1_p", "x");
  const d = await call(env, "POST", "notes/2/done");
  assert.deepEqual(d.body.note, { id: 2, category: "bring", text: "健保卡" });
  assert.equal(env.IMAGES.m.size, 2);
  assert.equal((await call(env, "POST", "notes/2/done")).status, 404);
  // 復原
  const r = await call(env, "POST", "notes/restore", { body: d.body.note });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.note.id, r.body.note.num, r.body.note.hasImage], [2, 2, true]);
  assert.deepEqual((await call(env, "GET", "notes")).body.notes.map((n) => n.text), ["鮮奶", "健保卡"]);

  // 歷史紀錄：誰做了什麼（名字從 members 表）
  assert.deepEqual(rows(env, "SELECT kind, action, user_id FROM history WHERE chat_id = ? ORDER BY id", FAMILY).map((h) => `${h.kind}:${h.action}:${h.user_id}`),
    ["note:add:U1", "note:add:U1", "note:edit:U1", "note:done:U1", "note:undo:U1"]);
  // 小程式不推播
  assert.equal(calls.filter((u) => /\/message\/(push|multicast|broadcast)/.test(u)).length, 0);
});

test("app notes: 輸入檢查（太長會截、空的拒絕、超過 100 筆拒絕、提醒時間會帶出來）", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  assert.equal((await call(env, "POST", "notes", { body: { category: "buy", text: "" } })).status, 400);
  assert.equal((await call(env, "POST", "notes", { body: { category: "zzz", text: "a" } })).status, 400);
  assert.equal((await call(env, "POST", "notes", { body: "not json{" })).status, 400);
  assert.equal((await call(env, "POST", "notes", { body: { text: "字".repeat(50) } })).body.note.text.length, 30);
  assert.equal((await call(env, "POST", "notes", { body: { text: "沒分類" } })).body.note.category, "other");

  const id = rows(env, "SELECT id FROM notes WHERE text = '沒分類'")[0].id;
  env.DB.raw.prepare("INSERT INTO reminders (chat_id, num, text, due_at, note_ids, created_at) VALUES (?, 1, 't', ?, ?, 1)").run(FAMILY, NOW + 3600_000, String(id));
  const n = (await call(env, "GET", "notes")).body.notes.find((x) => x.text === "沒分類");
  assert.equal(n.dueAt, NOW + 3600_000);

  for (let i = 0; i < 98; i++) env.DB.raw.prepare("INSERT INTO notes (chat_id, num, category, text, created_at) VALUES (?, ?, 'buy', 'x', 1)").run(FAMILY, 100 + i);
  const over = await call(env, "POST", "notes", { body: { text: "第 101 筆" } });
  assert.equal(over.status, 400);
  assert.match(over.body.message, /最多 100 筆/);
});

// ───────────────────────── 花費 ─────────────────────────

test("app expenses: 記一筆、列出、刪除／撤銷（編號、幣別、歷史跟聊天室一樣）", async (t) => {
  const calls = fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO chat_settings (chat_id, currency) VALUES (?, 'AUD')").run(FAMILY);

  const me = await call(env, "GET", "me");
  assert.equal(me.body.defaultCurrency, "AUD");
  assert.deepEqual(me.body.currencies.map((c) => c.code), ["AUD", "NZD", "TWD", "USD", "JPY"]);
  assert.equal(me.body.currencies[1].label, "紐幣");
  assert.equal(me.body.chatName, "Hamilton homestead");
  assert.equal(me.body.today, "2026-12-07");

  const a = await call(env, "POST", "expenses", { body: { amount: "30.34", currency: "AUD", title: "woolworths 牛奶、吐司", category: "", date: "2026-12-07" } });
  assert.equal(a.status, 201);
  assert.equal(a.body.num, 1);
  assert.match(a.body.line, /^💰 已記 #1 woolworths 牛奶、吐司 A\$30\.34（餐飲｜LINE名字｜12\/7）/);
  const b = await call(env, "POST", "expenses", { body: { amount: "1,200", currency: "TWD", title: "房租", category: "daily", date: "2026-12-05" } });
  assert.match(b.body.line, /NT\$1,200（日用｜LINE名字｜12\/5）/);
  await call(env, "POST", "expenses", { body: { amount: "85", title: "", category: "food" } });

  assert.deepEqual(rows(env, "SELECT num, cents, title, category, spent_on, currency FROM expenses ORDER BY id"), [
    { num: 1, cents: 3034, title: "woolworths 牛奶、吐司", category: "food", spent_on: "2026-12-07", currency: "AUD" },   // 記下當時的幣別
    { num: 2, cents: 120000, title: "房租", category: "daily", spent_on: "2026-12-05", currency: "TWD" },
    { num: 3, cents: 8500, title: "餐飲", category: "food", spent_on: "2026-12-07", currency: "AUD" },
  ]);

  const list = (await call(env, "GET", "expenses")).body;
  assert.deepEqual(list.expenses.map((e) => [e.num, e.money, e.date, e.who]), [[3, "A$85", "2026-12-07", "LINE名字"], [1, "A$30.34", "2026-12-07", "LINE名字"], [2, "NT$1,200", "2026-12-05", "LINE名字"]]);
  assert.match(list.month, /A\$115\.34/);
  assert.equal(list.monthCount, 3);

  // 刪除與撤銷：歷史分開記
  assert.equal((await call(env, "DELETE", "expenses/2")).status, 200);
  assert.equal((await call(env, "DELETE", "expenses/3?undo=1")).status, 200);
  assert.equal((await call(env, "DELETE", "expenses/3")).status, 404);
  assert.deepEqual(rows(env, "SELECT action FROM history WHERE kind = 'expense' ORDER BY id").map((h) => h.action), ["add", "add", "add", "delete", "undo"]);
  assert.equal(calls.filter((u) => /\/message\/(push|multicast|broadcast)/.test(u)).length, 0);
});

test("app expenses: 金額、日期、幣別、分類檢查；沒設幣別時 $ 可選", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  const post = (body) => call(env, "POST", "expenses", { body });
  for (const amount of ["", "0", "-5", "abc", "1.234", "12345678", "1e5", null]) {
    assert.equal((await post({ amount, title: "x" })).status, 400, `amount ${amount}`);
  }
  assert.equal((await post({ amount: "10000000" })).status, 400);      // 超過上限
  assert.equal((await post({ amount: "10", title: "x", date: "2026-12-08" })).body.message, "不能選未來的日期");
  assert.equal((await post({ amount: "10", title: "x", date: "2026-02-30" })).status, 400);
  assert.equal((await post({ amount: "10", title: "x", date: "12/5" })).status, 400);
  assert.equal((await post({ amount: "10", title: "x", date: "2000-01-01" })).status, 400);
  assert.equal((await post({ amount: "10", title: "x", currency: "dollars" })).status, 400);
  assert.equal((await post({ amount: "10", title: "x", category: "zzz" })).status, 400);
  assert.equal((await post({ amount: "10", title: "  " })).status, 400);       // 沒內容也沒分類
  assert.equal(rows(env, "SELECT * FROM expenses").length, 0);

  assert.equal((await post({ amount: "10", title: "加油", date: "2026-12-07" })).status, 201);
  assert.equal(rows(env, "SELECT category FROM expenses")[0].category, "transport");   // 沒選分類：依內容自動分類
  assert.equal((await post({ amount: "10", title: "x", currency: "aud" })).status, 201);
  assert.equal(rows(env, "SELECT currency FROM expenses ORDER BY id")[1].currency, "AUD");

  const me = (await call(env, "GET", "me")).body;
  assert.deepEqual(me.currencies[0], { code: "", label: "預設 $" });
});

test("app: 兩個聊天室的花費互相看不到、動不到", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at) VALUES (?, 1)").run(GUEST);
  await call(env, "POST", "expenses", { body: { amount: "50", title: "家人的" } });
  await call(env, "POST", "expenses", { chat: GUEST, body: { amount: "7", title: "訪客的" } });
  assert.deepEqual((await call(env, "GET", "expenses", { chat: GUEST })).body.expenses.map((e) => e.title), ["訪客的"]);
  assert.equal((await call(env, "DELETE", "expenses/1", { chat: GUEST })).status, 404);   // id 1 是家人的
  assert.equal((await call(env, "DELETE", "expenses/2", { chat: GUEST })).status, 200);
  assert.equal(rows(env, "SELECT title FROM expenses").map((r) => r.title).join(), "家人的");
  assert.equal((await call(env, "GET", "nope")).status, 404);
});

// ───────────────────────── 聊天室：選單按鈕、「小程式」指令 ─────────────────────────

async function chat(t, env, text) {
  const replies = [];
  t.mock.method(Date, "now", () => NOW);
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/message/reply")) { replies.push(...JSON.parse(init.body).messages); return new Response("{}"); }
    return new Response(JSON.stringify({ displayName: "Jack" }));
  });
  const body = JSON.stringify({ events: [{ replyToken: "r", type: "message", source: { type: "group", groupId: FAMILY, userId: "U1" }, message: { type: "text", text } }] });
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", {
    method: "POST", body, headers: { "x-line-signature": createHmac("sha256", env.LINE_CHANNEL_SECRET).update(body).digest("base64") },
  }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  t.mock.restoreAll();
  return replies;
}
const uris = (msgs) => [...JSON.stringify(msgs).matchAll(/"uri":"(https:\/\/liff\.line\.me[^"]+)"/g)].map((m) => new URL(m[1]));

test("「小程式」指令與選單：有設定給開啟記事／記一筆按鈕，連結帶這個聊天室的 token", async (t) => {
  assert.deepEqual(parseCommand("小程式"), { cmd: "app" });
  assert.equal(parseCommand("小程式 怎麼用")?.cmd === "app", false);
  const env = makeEnv();
  const app = await chat(t, env, "小程式");
  const links = uris(app);
  assert.deepEqual(links.map((u) => u.searchParams.get("v")), ["notes", "expense", "report", "photos"]);
  for (const u of links) assert.equal((await verifyChatToken(env, u.searchParams.get("c"), NOW)).chatId, FAMILY);
  assert.match(JSON.stringify(app), /開啟記事/);

  const menu = await chat(t, env, "選單");
  assert.deepEqual(uris(menu).map((u) => u.searchParams.get("v")), ["notes", "expense", "report", "photos"]);
  assert.match(JSON.stringify(menu), /📝 開啟記事[\s\S]*💰 記一筆[\s\S]*📊 花費月報[\s\S]*📷 相簿/);
  assert.match(JSON.stringify(app), /📝 開啟記事[\s\S]*💰 記一筆[\s\S]*📊 花費月報[\s\S]*📷 相簿/);
});

test("「小程式」指令與選單：沒設定時友善提示，選單照舊", async (t) => {
  const env = makeEnv({ LIFF_ID: "", LINE_LOGIN_CHANNEL_ID: "" });
  const app = await chat(t, env, "小程式");
  assert.match(app[0].text, /還沒設定好/);
  const menu = await chat(t, env, "選單");
  assert.equal(uris(menu).length, 0);
  assert.doesNotMatch(JSON.stringify(menu), /小程式/);
});

test("「公告卡」：家庭小幫手卡片＋純文字連結，長效 token 只認這個聊天室，用 reply 不推播", async (t) => {
  assert.deepEqual(parseCommand("公告卡"), { cmd: "pinCard" });
  assert.deepEqual(parseCommand("置頂卡"), { cmd: "pinCard" });
  assert.equal(parseCommand("公告 卡").cmd, "announce");
  const env = makeEnv();
  const [card, text, ...rest] = await chat(t, env, "公告卡");
  assert.equal(rest.length, 0);
  assert.equal(card.type, "flex");
  assert.match(JSON.stringify(card), /家庭小幫手[\s\S]*長按[\s\S]*設為公告[\s\S]*📝 開啟記事[\s\S]*💰 記一筆[\s\S]*📊 花費月報[\s\S]*📷 相簿/);
  const links = uris([card]);
  assert.deepEqual(links.map((u) => u.searchParams.get("v")), ["notes", "expense", "report", "photos"]);
  assert.ok(text.text.includes(links[0].href));
  const later = NOW + 5 * 365 * 86400_000;
  for (const u of links) assert.deepEqual(await verifyChatToken(env, u.searchParams.get("c"), later), { chatId: FAMILY });
  assert.deepEqual(await verifyChatToken(env, links[0].searchParams.get("c"), NOW + PINNED_TTL_MS + 2000), { error: "expired" });
});

test("「公告卡」的長效連結：不是成員一樣打不開；沒設定時友善提示", async (t) => {
  const env = makeEnv();
  const [card] = await chat(t, env, "公告卡");
  const token = uris([card])[0].searchParams.get("c");
  fakeLine(t);
  __clearIdCacheForTest();
  __clearMemberCacheForTest();
  assert.equal((await call(env, "GET", "notes", { token })).status, 200);
  t.mock.restoreAll();
  __clearMemberCacheForTest();
  t.mock.method(Date, "now", () => NOW);
  t.mock.method(globalThis, "fetch", async (url) => (String(url).endsWith("/verify")
    ? new Response(JSON.stringify({ sub: "U9", aud: LOGIN, exp: Math.floor(NOW / 1000) + 3600 }))
    : new Response("{}", { status: 404 })));
  __clearIdCacheForTest();
  const res = await call(env, "GET", "notes", { token, id: "tok-U9" });
  assert.deepEqual([res.status, res.body.error], [403, "not_member"]);
  t.mock.restoreAll();

  const off = await chat(t, makeEnv({ LIFF_ID: "" }), "公告卡");
  assert.match(off[0].text, /還沒設定好/);
});

// ───────────────────────── 花費月報 ─────────────────────────

const addMember = (env, chat, id, name) => env.DB.raw.prepare("INSERT OR REPLACE INTO members (chat_id, user_id, name, updated_at) VALUES (?, ?, ?, ?)").run(chat, id, name, NOW);
const spend = (env, o) => call(env, "POST", "expenses", o);

async function seedReport(env) {
  addMember(env, FAMILY, "U1", "Jack"); addMember(env, FAMILY, "U2", "媽媽");
  const mk = (amount, title, category, date, extra = {}) => spend(env, { id: extra.id, body: { amount, title, category, date, currency: extra.currency } });
  await mk("100", "午餐", "food", "2026-12-07", { currency: "AUD" });
  await mk("50.5", "加油", "transport", "2026-12-07", { currency: "AUD", id: "tok-U2" });
  await mk("30", "牛奶", "food", "2026-12-05", { currency: "AUD" });
  await mk("539", "房租", "daily", "2026-12-05", { currency: "TWD" });
  await mk("999", "十一月的", "food", "2026-11-30", { currency: "AUD" });      // 不算在 12 月
}

test("app report: 依幣別分開統計（不相加）：總額、分類、每天、每個人、明細、每天照片張數", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  await seedReport(env);
  env.DB.raw.prepare("INSERT INTO day_photos (chat_id, day, seq, image_key, user_id, created_at) VALUES (?, '2026-12-07', 1, 'k', 'U1', 1), (?, '2026-12-07', 2, 'k2', 'U1', 1), (?, '2026-11-02', 1, 'k3', 'U1', 1)").run(FAMILY, FAMILY, FAMILY);

  const r = (await call(env, "GET", "report")).body;
  assert.equal(r.month, "2026-12");
  assert.equal(r.count, 4);
  assert.deepEqual(r.currencies.map((c) => [c.currency, c.cents, c.money, c.count]), [["AUD", 18050, "A$180.5", 3], ["TWD", 53900, "NT$539", 1]]);
  const aud = r.currencies[0];
  assert.deepEqual(aud.categories.map((c) => [c.key, c.cents, c.money]), [["food", 13000, "A$130"], ["transport", 5050, "A$50.5"]]);
  assert.deepEqual(aud.days.map((d) => [d.day, d.cents]), [["2026-12-05", 3000], ["2026-12-07", 15050]]);
  assert.deepEqual(aud.people.map((p) => [p.name, p.cents]), [["Jack", 13000], ["媽媽", 5050]]);
  assert.deepEqual(r.currencies[1].categories.map((c) => c.key), ["daily"]);
  assert.deepEqual(r.currencies[1].people.map((p) => p.name), ["Jack"]);
  // 明細新到舊，TWD 那筆保留自己的幣別
  assert.deepEqual(r.entries.map((e) => [e.title, e.money, e.date, e.who]), [
    ["加油", "A$50.5", "2026-12-07", "媽媽"], ["午餐", "A$100", "2026-12-07", "Jack"], ["房租", "NT$539", "2026-12-05", "Jack"], ["牛奶", "A$30", "2026-12-05", "Jack"],
  ]);
  assert.deepEqual(r.photoDays, { "2026-12-07": 2 });
  assert.equal(r.earliest, "2026-11");
  assert.equal(r.truncated, false);

  // 上個月
  const nov = (await call(env, "GET", "report?month=2026-11")).body;
  assert.deepEqual(nov.currencies.map((c) => [c.currency, c.money]), [["AUD", "A$999"]]);
  assert.deepEqual(nov.photoDays, { "2026-11-02": 1 });
  // 沒有資料的月份：空的，不是錯誤
  const old = await call(env, "GET", "report?month=2026-03");
  assert.deepEqual([old.status, old.body.currencies, old.body.entries], [200, [], []]);
});

test("app report: 聊天室有設幣別時，沒另外標幣別的花費併進聊天室幣別；沒設幣別是「預設 $」", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO chat_settings (chat_id, currency) VALUES (?, 'TWD')").run(FAMILY);
  await spend(env, { body: { amount: "100", title: "a", category: "food" } });                         // 沒寫幣別＝TWD
  await spend(env, { body: { amount: "50", title: "b", category: "food", currency: "TWD" } });
  await spend(env, { body: { amount: "7", title: "c", category: "food", currency: "AUD" } });
  const r = (await call(env, "GET", "report")).body;
  assert.deepEqual(r.currencies.map((c) => [c.currency, c.money, c.count]), [["TWD", "NT$150", 2], ["AUD", "A$7", 1]]);   // 聊天室幣別排第一

  const env2 = makeEnv();
  await spend(env2, { body: { amount: "9", title: "x", category: "food" } });
  const r2 = (await call(env2, "GET", "report")).body;
  assert.deepEqual(r2.currencies.map((c) => [c.currency, c.label, c.money]), [["", "預設 $", "$9"]]);
});

test("app report: 月份檢查、明細最多 400 筆（統計仍是整個月）、兩個聊天室互相看不到", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at) VALUES (?, 1)").run(GUEST);
  for (const m of ["2026-13", "2026-1", "abc", "2027-01", "1999-12", "2026-12-01"]) assert.equal((await call(env, "GET", `report?month=${m}`)).status, 400, m);
  assert.equal((await call(env, "GET", "photos?month=2027-01")).status, 400);

  await spend(env, { body: { amount: "5", title: "家人", category: "food" } });
  await spend(env, { chat: GUEST, body: { amount: "7", title: "訪客", category: "food" } });
  assert.deepEqual((await call(env, "GET", "report")).body.entries.map((e) => e.title), ["家人"]);
  assert.deepEqual((await call(env, "GET", "report", { chat: GUEST })).body.entries.map((e) => e.title), ["訪客"]);

  const ins = env.DB.raw.prepare("INSERT INTO expenses (chat_id, num, user_id, cents, title, category, spent_on, created_at) VALUES (?, ?, 'U1', 100, 'x', 'food', '2026-12-01', 1)");
  for (let i = 0; i < 410; i++) ins.run(FAMILY, 100 + i);
  const big = (await call(env, "GET", "report")).body;
  assert.equal(big.entries.length, 400);
  assert.equal(big.truncated, true);
  assert.equal(big.count, 411);
  assert.equal(big.currencies[0].cents, 41000 + 500);
});

test("app expenses: 修改金額／內容／分類／日期／幣別（跟「改花費」同一套，有歷史紀錄），別的聊天室動不到", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at) VALUES (?, 1)").run(GUEST);
  env.DB.raw.prepare("INSERT INTO chat_settings (chat_id, currency) VALUES (?, 'AUD')").run(FAMILY);
  await spend(env, { body: { amount: "10", title: "午餐", category: "food", date: "2026-12-07" } });

  const r = await call(env, "PATCH", "expenses/1", { body: { amount: "12.5", title: "晚餐", category: "daily", date: "2026-12-05", currency: "TWD" } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.expense, { id: 1, num: 1, title: "晚餐", category: "daily", cents: 1250, currency: "TWD", money: "NT$12.5", date: "2026-12-05", who: "LINE名字", today: false });
  assert.deepEqual(rows(env, "SELECT cents, title, category, spent_on, currency FROM expenses")[0], { cents: 1250, title: "晚餐", category: "daily", spent_on: "2026-12-05", currency: "TWD" });
  // 改回聊天室幣別＝不另存
  const back = await call(env, "PATCH", "expenses/1", { body: { currency: "AUD" } });
  assert.equal(back.body.expense.money, "A$12.5");
  assert.equal(rows(env, "SELECT currency FROM expenses")[0].currency, "AUD");
  // 沒給的欄位不動
  await call(env, "PATCH", "expenses/1", { body: { title: "宵夜" } });
  assert.deepEqual(rows(env, "SELECT cents, title FROM expenses")[0], { cents: 1250, title: "宵夜" });
  assert.deepEqual(rows(env, "SELECT action FROM history WHERE kind = 'expense' ORDER BY id").map((h) => h.action), ["add", "edit", "edit", "edit"]);

  for (const body of [{ amount: "0" }, { amount: "abc" }, { amount: "1.234" }, { title: "  " }, { category: "zzz" }, { date: "2026-12-08" }, { date: "nope" }, { currency: "dollars" }]) {
    assert.equal((await call(env, "PATCH", "expenses/1", { body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await call(env, "PATCH", "expenses/9", { body: { title: "x" } })).status, 404);
  assert.equal((await call(env, "PATCH", "expenses/1", { chat: GUEST, body: { title: "hack" } })).status, 404);
  assert.equal(rows(env, "SELECT title FROM expenses")[0].title, "宵夜");
});

test("app expenses: 刪除後 10 分鐘內可以復原（連編號和記帳的人一起還原）；別人的、過期的不行", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at) VALUES (?, 1)").run(GUEST);
  await spend(env, { id: "tok-U2", body: { amount: "40", title: "電影", category: "other", date: "2026-12-06", currency: "AUD" } });
  await spend(env, { body: { amount: "5", title: "咖啡", category: "food" } });

  assert.equal((await call(env, "DELETE", "expenses/1")).status, 200);
  assert.equal(rows(env, "SELECT * FROM expenses").length, 1);
  // 別的聊天室、沒刪過的人都沒東西可復原
  assert.equal((await call(env, "POST", "expenses/restore", { chat: GUEST })).status, 400);
  assert.equal((await call(env, "POST", "expenses/restore", { id: "tok-U2" })).status, 400);
  const back = await call(env, "POST", "expenses/restore");
  assert.equal(back.status, 201);
  assert.equal(back.body.num, 1);
  assert.deepEqual(rows(env, "SELECT num, user_id, cents, title, spent_on, currency FROM expenses ORDER BY num"), [
    { num: 1, user_id: "U2", cents: 4000, title: "電影", spent_on: "2026-12-06", currency: "AUD" },
    { num: 2, user_id: "U1", cents: 500, title: "咖啡", spent_on: "2026-12-07", currency: null },
  ]);
  assert.equal((await call(env, "POST", "expenses/restore")).status, 400, "復原一次就沒了");
  assert.deepEqual(rows(env, "SELECT action FROM history WHERE kind = 'expense' ORDER BY id").map((h) => h.action), ["add", "add", "delete", "undo"]);

  // 編號被新的一筆占走了：復原的給新編號
  await call(env, "DELETE", "expenses/2");
  await spend(env, { body: { amount: "1", title: "新的", category: "food" } });         // 拿到 #2（MAX+1）
  await call(env, "DELETE", "expenses/1");
  env.DB.raw.prepare("INSERT INTO expenses (chat_id, num, user_id, cents, title, category, spent_on, created_at) VALUES (?, 1, 'U1', 1, 'z', 'food', '2026-12-01', 1)").run(FAMILY);
  const again = await call(env, "POST", "expenses/restore");
  assert.equal(again.status, 201);
  assert.notEqual(again.body.num, 1);

  // 超過 10 分鐘
  await call(env, "DELETE", `expenses/${again.body.num}`);
  env.DB.raw.prepare("UPDATE kv SET updated_at = ? WHERE key LIKE 'app-undo:%'").run(NOW - 11 * 60_000);
  const late = await call(env, "POST", "expenses/restore");
  assert.equal(late.status, 400);
  assert.match(late.body.message, /太久/);
});

// ───────────────────────── 照片相簿 ─────────────────────────

const JPEG = (n = 16) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Array(n).fill(7)]);
const PNG = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

async function upload(env, day, { chat = FAMILY, id = "tok-U1", image = JPEG(), thumb, caption, type = "image/jpeg", raw, headers = {} } = {}) {
  let body = raw, ct = headers["Content-Type"];
  if (!raw) {
    const fd = new FormData();
    if (image) fd.append("image", new Blob([image], { type }), "p.jpg");
    if (thumb) fd.append("thumb", new Blob([thumb], { type: "image/jpeg" }), "t.jpg");
    if (caption != null) fd.append("caption", caption);
    body = fd;
  }
  const res = await worker.fetch(new Request(`https://x/app/api/photos${day === undefined ? "" : `?day=${day}`}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${id}`, "X-Chat-Token": await signChatToken(env, chat, NOW), ...(ct ? { "Content-Type": ct } : {}), ...headers },
    body,
  }), env, { waitUntil: () => {} });
  return { status: res.status, body: await res.json() };
}

test("app photos: 上傳到指定日期（KV 兩個 key、編號每天各自算）、列出（日期新到舊、附當天花費）、圖片網址可以讀", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  addMember(env, FAMILY, "U1", "Jack");
  const a = await upload(env, "2026-12-05", { caption: "  藥局   收據 ", thumb: JPEG(4) });
  assert.equal(a.status, 201);
  assert.deepEqual([a.body.photo.day, a.body.photo.seq, a.body.photo.caption, a.body.photo.who], ["2026-12-05", 1, "藥局 收據", "Jack"]);
  assert.match(a.body.photo.full, /^\/img\/[0-9a-f]{32}$/);
  assert.equal(a.body.photo.thumb, `${a.body.photo.full}_p`);
  assert.equal(a.body.invitedLeft, null);
  await upload(env, "2026-12-05", { image: PNG(), type: "image/png" });
  const c = await upload(env, undefined);                    // 沒指定日期＝今天
  assert.equal(c.body.photo.day, "2026-12-07");
  assert.equal(env.IMAGES.m.size, 6);
  const key = a.body.photo.full.slice(5);
  assert.equal(rows(env, "SELECT image_key, user_id, created_at FROM day_photos WHERE seq = 1 AND day = '2026-12-05'")[0].image_key, key);
  assert.equal(env.IMAGES.m.get(`img:${key}_p`).byteLength, 4 + 4);            // 縮圖有另外存
  // 沒給縮圖：用大圖當預覽
  assert.equal(env.IMAGES.m.get(`img:${c.body.photo.full.slice(5)}_p`).byteLength, env.IMAGES.m.get(`img:${c.body.photo.full.slice(5)}`).byteLength);

  await spend(env, { body: { amount: "32", title: "藥", category: "medical", date: "2026-12-05", currency: "AUD" } });
  await spend(env, { body: { amount: "300", title: "藥", category: "medical", date: "2026-12-05", currency: "TWD" } });
  const list = (await call(env, "GET", "photos")).body;
  assert.equal(list.month, "2026-12");
  assert.equal(list.count, 3);
  assert.deepEqual(list.days.map((d) => [d.day, d.photos.map((p) => p.seq), d.spend]), [["2026-12-07", [1], ""], ["2026-12-05", [1, 2], "A$32｜NT$300"]]);
  assert.equal(list.invitedLeft, null);

  // 圖片網址（猜不到的 key）直接讀得到，格式與聊天室存的照片一樣
  env.IMAGES.getWithMetadata = async (k) => ({ value: env.IMAGES.m.get(k) ?? null, metadata: { type: "image/jpeg" } });
  const img = await worker.fetch(new Request(`https://x${a.body.photo.full}`), env, {});
  assert.equal(img.status, 200);
});

test("app photos: 備註（修改、清除、太長截斷）、刪除（圖片與資料列都刪，編號不重排、歷史有紀錄）", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  await upload(env, "2026-12-05"); await upload(env, "2026-12-05"); await upload(env, "2026-12-05", { caption: "舊的" });
  assert.equal((await call(env, "PATCH", "photos/2", { body: { caption: "價目牌" } })).body.photo.caption, "價目牌");
  assert.equal((await call(env, "PATCH", "photos/3", { body: { caption: "" } })).body.photo.caption, "");
  assert.equal((await call(env, "PATCH", "photos/1", { body: { caption: "字".repeat(100) } })).body.photo.caption.length, 60);
  assert.deepEqual(rows(env, "SELECT seq, caption FROM day_photos ORDER BY seq").map((r) => [r.seq, r.caption === null ? null : r.caption.length > 10 ? "長" : r.caption]), [[1, "長"], [2, "價目牌"], [3, null]]);
  assert.equal((await call(env, "PATCH", "photos/9", { body: { caption: "x" } })).status, 404);
  assert.equal((await call(env, "PATCH", "photos/2026-12-05/1", { body: { caption: "x" } })).status, 404);

  const key = rows(env, "SELECT image_key FROM day_photos WHERE seq = 2")[0].image_key;
  assert.equal((await call(env, "DELETE", "photos/2")).status, 200);
  assert.equal(env.IMAGES.m.has(`img:${key}`) || env.IMAGES.m.has(`img:${key}_p`), false);
  assert.equal(env.IMAGES.m.size, 4);
  assert.deepEqual(rows(env, "SELECT seq FROM day_photos ORDER BY seq").map((r) => r.seq), [1, 3]);
  assert.equal((await call(env, "DELETE", "photos/2")).status, 404);
  assert.deepEqual(rows(env, "SELECT kind, action, user_id FROM history WHERE kind = 'photo'").map((h) => `${h.action}:${h.user_id}`), ["delete:U1"]);
  // 刪掉後新的照片接著編（不重排、不補洞）
  assert.equal((await upload(env, "2026-12-05")).body.photo.seq, 4);
});

test("app photos: 上傳限制——每天 30 張、檔案格式、大小、日期、沒有 IMAGES；失敗不會留下圖片", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  const ins = env.DB.raw.prepare("INSERT INTO day_photos (chat_id, day, seq, image_key, created_at) VALUES (?, '2026-12-05', ?, ?, 1)");
  for (let i = 1; i <= 30; i++) ins.run(FAMILY, i, `k${i}`);
  const full = await upload(env, "2026-12-05");
  assert.equal(full.status, 400);
  assert.match(full.body.message, /30 張/);
  assert.equal(env.IMAGES.m.size, 0);
  assert.equal((await upload(env, "2026-12-06")).status, 201);          // 別天沒事

  const before = env.IMAGES.m.size;
  assert.equal((await upload(env, "2026-12-06", { image: new TextEncoder().encode("<html>hi</html>"), type: "image/jpeg" })).status, 400);   // 副檔名／type 假的
  assert.equal((await upload(env, "2026-12-06", { image: null })).status, 400);
  assert.equal((await upload(env, "2026-12-06", { thumb: new TextEncoder().encode("not an image") })).status, 400);
  assert.equal((await upload(env, "2026-12-06", { raw: JSON.stringify({ image: "x" }), headers: { "Content-Type": "application/json" } })).status, 400);
  assert.equal((await upload(env, "2026-12-08")).body.message, "不能選未來的日期");
  assert.equal((await upload(env, "abc")).status, 400);
  const huge = await upload(env, "2026-12-06", { image: new Uint8Array(10 * 1024 * 1024 + 1).fill(0xff, 0, 3) });
  assert.equal(huge.status, 413);
  assert.equal(env.IMAGES.m.size, before, "被拒絕的不會寫進 KV");

  const noKv = makeEnv(); delete noKv.IMAGES;
  assert.equal((await upload(noKv, "2026-12-06")).status, 400);
});

test("app photos: 受邀聊天室每天總額度（INVITED_PHOTO_DAILY_LIMIT）跟聊天室傳的照片共用；家人聊天室不受限", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv({ INVITED_PHOTO_DAILY_LIMIT: "2" });
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at) VALUES (?, 1)").run(GUEST);
  // 聊天室裡今天已經存了 1 張（created_at 是今天）
  env.DB.raw.prepare("INSERT INTO day_photos (chat_id, day, seq, image_key, created_at) VALUES (?, '2026-12-01', 1, 'chat', ?)").run(GUEST, NOW);
  const one = await upload(env, "2026-12-02", { chat: GUEST });
  assert.equal(one.status, 201);
  assert.equal(one.body.invitedLeft, 0);
  const two = await upload(env, "2026-12-03", { chat: GUEST });
  assert.equal(two.status, 400);
  assert.match(two.body.message, /今天最多存 2 張/);
  assert.equal(env.IMAGES.m.size, 2);
  const list = (await call(env, "GET", "photos?month=2026-12", { chat: GUEST })).body;
  assert.equal(list.invitedLeft, 0);
  assert.equal(list.invitedLimit, 2);
  // 家人聊天室不受每日額度限制
  for (let i = 0; i < 4; i++) assert.equal((await upload(env, "2026-12-03")).status, 201);
  assert.equal((await call(env, "GET", "photos")).body.invitedLeft, null);
});

test("app photos: 兩個聊天室的相簿互相看不到、改不到、刪不到、傳不進", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at) VALUES (?, 1)").run(GUEST);
  const mine = await upload(env, "2026-12-05", { caption: "家人的" });
  await upload(env, "2026-12-05", { chat: GUEST, caption: "訪客的" });
  assert.deepEqual((await call(env, "GET", "photos", { chat: GUEST })).body.days.flatMap((d) => d.photos.map((p) => p.caption)), ["訪客的"]);
  // 用別的聊天室的照片 id 改不到、刪不到
  const id = mine.body.photo.id;
  assert.equal((await call(env, "PATCH", `photos/${id}`, { chat: GUEST, body: { caption: "改了" } })).status, 404);
  assert.equal((await call(env, "DELETE", `photos/${id}`, { chat: GUEST })).status, 404);
  assert.equal(rows(env, "SELECT caption FROM day_photos WHERE chat_id = ?", FAMILY)[0].caption, "家人的");
  assert.equal(env.IMAGES.m.has(`img:${mine.body.photo.full.slice(5)}`), true);
});

test("app 月報／相簿 API：沒登入、token 壞掉、沒授權、不是本人一律擋掉（每個新端點）", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv({ ALLOWED_CHAT_IDS: `${FAMILY},U1` });
  const routes = [
    ["GET", "report"], ["GET", "photos"], ["PATCH", "expenses/1"], ["POST", "expenses/restore"], ["DELETE", "expenses/1"],
    ["PATCH", "photos/2026-12-05/1"], ["DELETE", "photos/2026-12-05/1"],
  ];
  for (const [method, path] of routes) {
    const body = method === "PATCH" ? { title: "x", caption: "x" } : undefined;
    const label = `${method} ${path}`;
    assert.equal((await call(env, method, path, { id: null, body })).status, 401, `${label} 沒登入`);
    assert.equal((await call(env, method, path, { id: "tok-nobody", body })).status, 401, `${label} ID token 不對`);
    assert.equal((await call(env, method, path, { token: "abc.def", body })).status, 401, `${label} 聊天室 token 壞`);
    assert.equal((await call(env, method, path, { token: await signChatToken(env, FAMILY, NOW - TOKEN_TTL_MS - 5000), body })).status, 401, `${label} 過期`);
    assert.equal((await call(env, method, path, { chat: STRANGER, body })).status, 403, `${label} 沒授權的聊天室`);
    assert.equal((await call(env, method, path, { chat: "U1", id: "tok-U2", body })).status, 403, `${label} 一對一不是本人`);
  }
  const up = (o) => upload(env, "2026-12-05", o);
  assert.equal((await up({ id: "tok-nobody" })).status, 401);
  assert.equal((await up({ chat: STRANGER })).status, 403);
  assert.equal((await up({ chat: "U1", id: "tok-U2" })).status, 403);
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 0);
  assert.equal(env.IMAGES.m.size, 0);
  // 沒設定
  assert.equal((await call(makeEnv({ LIFF_ID: "" }), "GET", "report")).status, 503);
});

test("app 頁面：月報與相簿的畫面、導覽列都在；選單與月報連結", async (t) => {
  const html = appHtml(makeEnv());
  for (const s of ["renderReport", "renderPhotos", "uploadSheet", "showLight", "花費月報", "照片／收據", 'navBtn("report"', 'navBtn("photos"']) assert.ok(html.includes(s), s);
  assert.doesNotMatch(html, /window\.confirm|\bconfirm\(|\balert\(/);          // 刪除要在畫面上確認，不用瀏覽器對話框
  assert.doesNotMatch(html, /\$\{/);
  assert.equal(parseCommand("花費")?.cmd, "expQuery");
});

test("「花費」摘要附「📊 看月報」連結按鈕（沒設定小程式時沒有）", async (t) => {
  const env = makeEnv();
  const msgs = await chat(t, env, "花費");
  const quick = msgs[0].quickReply.items.map((i) => i.action);
  const link = quick.find((a) => a.type === "uri");
  assert.equal(link.label, "📊 看月報");
  const u = new URL(link.uri);
  assert.equal(u.searchParams.get("v"), "report");
  assert.equal((await verifyChatToken(env, u.searchParams.get("c"), NOW)).chatId, FAMILY);
  const off = await chat(t, makeEnv({ LIFF_ID: "", LINE_LOGIN_CHANNEL_ID: "" }), "花費");
  assert.equal(off[0].quickReply.items.some((i) => i.action.type === "uri"), false);
});

// ───────────────────────── 最近完成／放回 ─────────────────────────

test("app notes/recent：列出 24 小時內完成的（含聊天室完成的），放回後從清單消失", async (t) => {
  const calls = fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  await call(env, "POST", "notes", { body: { category: "buy", text: "牛奶" } });
  await call(env, "POST", "notes", { body: { category: "bring", text: "健保卡" } });
  await call(env, "POST", "notes/1/done");
  // 聊天室裡完成的：沒有整筆暫存，只有歷史紀錄
  env.DB.raw.prepare("DELETE FROM notes WHERE id = 2").run();
  env.DB.raw.prepare("INSERT INTO history (chat_id, kind, action, ref_id, text, user_name, created_at) VALUES (?, 'note', 'done', 2, '🎒 帶：健保卡', '媽媽', ?)").run(FAMILY, NOW - 3600_000);
  // 太舊的、刪除的不列
  env.DB.raw.prepare("INSERT INTO history (chat_id, kind, action, ref_id, text, created_at) VALUES (?, 'note', 'done', 90, '🛒 買：舊的', ?)").run(FAMILY, NOW - 25 * 3600_000);
  env.DB.raw.prepare("INSERT INTO history (chat_id, kind, action, ref_id, text, created_at) VALUES (?, 'note', 'delete', 91, '🛒 買：刪的', ?)").run(FAMILY, NOW);

  const list = (await call(env, "GET", "notes/recent")).body.notes;
  assert.deepEqual(list.map((n) => [n.id, n.category, n.text]), [[1, "buy", "牛奶"], [2, "bring", "健保卡"]]);
  assert.equal(list[1].who, "媽媽");
  assert.equal((await call(env, "POST", "notes/restore", { body: { id: 90 } })).status, 400);
  assert.equal((await call(env, "POST", "notes/restore", { body: { id: 91 } })).status, 400);

  // 編號 1 被新記事用掉：放回來給新編號，id 不變（提醒、舊按鈕才接得上）
  const r = await call(env, "POST", "notes/restore", { body: { id: 2 } });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.note.id, r.body.note.category, r.body.note.text], [2, "bring", "健保卡"]);
  const again = await call(env, "POST", "notes/restore", { body: { id: 2 } });
  assert.deepEqual([again.status, again.body.message], [400, "已經放回了"]);
  assert.deepEqual((await call(env, "GET", "notes/recent")).body.notes.map((n) => n.id), [1]);
  assert.equal((await call(env, "POST", "notes/restore", { body: { id: 1 } })).status, 201);
  assert.deepEqual((await call(env, "GET", "notes/recent")).body.notes, []);
  assert.equal(rows(env, "SELECT * FROM notes").length, 2);
  assert.equal(calls.filter((u) => /\/message\/(push|multicast|broadcast)/.test(u)).length, 0);
});

test("app notes/recent、restore：要登入，而且只看得到、放得回自己聊天室的", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at) VALUES (?, 1)").run(GUEST);
  await call(env, "POST", "notes", { body: { category: "buy", text: "牛奶" } });
  await call(env, "POST", "notes/1/done");
  assert.equal((await call(env, "GET", "notes/recent", { id: null })).status, 401);
  assert.equal((await call(env, "POST", "notes/restore", { id: null, body: { id: 1 } })).status, 401);
  assert.equal((await call(env, "GET", "notes/recent", { chat: STRANGER })).status, 403);
  assert.deepEqual((await call(env, "GET", "notes/recent", { chat: GUEST })).body.notes, []);
  assert.equal((await call(env, "POST", "notes/restore", { chat: GUEST, body: { id: 1 } })).status, 400);
  assert.equal((await call(env, "POST", "notes/restore", { body: { id: 1 } })).status, 201);
});

// ───────────────────────── 附圖、連續新增、提醒、照片容量 ─────────────────────────

const setup = (t, o) => { fakeLine(t); __clearIdCacheForTest(); return makeEnv(o); };

test("app notes: 用「、」一次加多筆（跟聊天指令一樣），超過上限整批不收", async (t) => {
  const env = setup(t);
  const r = await call(env, "POST", "notes", { body: { category: "buy", text: "牛奶、 雞蛋 、、吐司", split: true } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.notes.map((n) => [n.num, n.text]), [[1, "牛奶"], [2, "雞蛋"], [3, "吐司"]]);
  assert.equal(rows(env, "SELECT * FROM history WHERE action = 'add'").length, 3);
  // 沒帶 split 的照舊是一筆
  assert.equal((await call(env, "POST", "notes", { body: { text: "鹽、糖" } })).body.notes.length, 1);
  assert.equal((await call(env, "POST", "notes", { body: { text: "、、", split: true } })).status, 400);
  assert.equal((await call(env, "POST", "notes", { body: { text: "a、b、c、d、e、f、g、h、i、j、k", split: true } })).status, 400);
  for (let i = 0; i < 95; i++) env.DB.raw.prepare("INSERT INTO notes (chat_id, num, category, text, created_at) VALUES (?, ?, 'buy', 'x', 1)").run(FAMILY, 100 + i);
  const over = await call(env, "POST", "notes", { body: { text: "甲、乙", split: true } });
  assert.match(over.body.message, /記事最多 100 筆/);
  assert.equal(rows(env, "SELECT * FROM notes").length, 99);
});

test("app notes: 提醒用聊天室時區；新增、改時間、取消", async (t) => {
  const env = setup(t);
  env.DB.raw.prepare("INSERT INTO chat_settings (chat_id, timezone) VALUES (?, 'Australia/Sydney')").run(FAMILY);
  const n = (await call(env, "POST", "notes", { body: { text: "帶傘", remindAt: "2026-12-08T08:00" } })).body.note;
  const due = () => rows(env, "SELECT due_at, note_ids FROM reminders");
  assert.deepEqual(due(), [{ due_at: Date.parse("2026-12-07T21:00:00Z"), note_ids: String(n.id) }]);     // 雪梨 UTC+11
  const changed = await call(env, "PATCH", `notes/${n.id}`, { body: { remindAt: "2026-12-09T20:00" } });
  assert.equal(new Date(changed.body.note.dueWall).toISOString().slice(0, 16), "2026-12-09T20:00");
  assert.equal(due().length, 1);
  // 只改文字不動提醒
  assert.ok((await call(env, "PATCH", `notes/${n.id}`, { body: { text: "雨傘" } })).body.note.dueAt);
  const off = await call(env, "PATCH", `notes/${n.id}`, { body: { remindAt: null } });
  assert.equal(off.body.note.dueAt, null);
  assert.deepEqual(due(), []);
  // 過去、格式不對、太遠：拒絕，而且文字也沒被改
  for (const remindAt of ["2026-12-01T08:00", "明天", "2029-01-01T08:00"]) {
    assert.equal((await call(env, "PATCH", `notes/${n.id}`, { body: { text: "改了", remindAt } })).status, 400, remindAt);
  }
  assert.equal(rows(env, "SELECT text FROM notes")[0].text, "雨傘");
});

test("app notes: 好幾筆共用的提醒，改或取消只動這一筆", async (t) => {
  const env = setup(t);
  const [a, b] = (await call(env, "POST", "notes", { body: { text: "月餅、餅乾", split: true, remindAt: "2026-12-08T08:00" } })).body.notes;
  assert.deepEqual(rows(env, "SELECT note_ids FROM reminders"), [{ note_ids: `${a.id},${b.id}` }]);
  await call(env, "PATCH", `notes/${a.id}`, { body: { remindAt: "2026-12-08T20:00" } });
  assert.deepEqual(rows(env, "SELECT note_ids, due_at FROM reminders ORDER BY due_at"), [
    { note_ids: String(b.id), due_at: Date.parse("2026-12-08T00:00:00Z") },
    { note_ids: String(a.id), due_at: Date.parse("2026-12-08T12:00:00Z") },
  ]);
  await call(env, "PATCH", `notes/${b.id}`, { body: { remindAt: null } });
  assert.deepEqual(rows(env, "SELECT note_ids FROM reminders"), [{ note_ids: String(a.id) }]);
});

test("app notes: 受邀聊天室沒開推播就不能設提醒；提醒有上限", async (t) => {
  const env = setup(t);
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at, label) VALUES (?, 1, '訪客')").run(GUEST);
  assert.equal((await call(env, "GET", "me", { chat: GUEST })).body.remindEnabled, false);
  const r = await call(env, "POST", "notes", { chat: GUEST, body: { text: "x", remindAt: "2026-12-08T08:00" } });
  assert.match(r.body.message, /沒有開放定時提醒/);
  assert.equal(rows(env, "SELECT * FROM notes").length, 0);
  assert.equal((await call({ ...env, INVITED_PUSH: "on" }, "GET", "me", { chat: GUEST })).body.remindEnabled, true);
  for (let i = 1; i <= 50; i++) env.DB.raw.prepare("INSERT INTO reminders (chat_id, num, text, due_at, created_at) VALUES (?, ?, 'x', 9e12, 1)").run(FAMILY, i);
  assert.match((await call(env, "POST", "notes", { body: { text: "y", remindAt: "2026-12-08T08:00" } })).body.message, /提醒最多 50/);
});

test("app notes: 有附圖的記事回傳縮圖和原圖網址", async (t) => {
  const env = setup(t);
  await call(env, "POST", "notes", { body: { text: "尿布" } });
  env.DB.raw.prepare("UPDATE notes SET image_key = ?").run("a".repeat(32));
  const [n] = (await call(env, "GET", "notes")).body.notes;
  assert.deepEqual([n.thumb, n.full], [`/img/${"a".repeat(32)}_p`, `/img/${"a".repeat(32)}`]);
});

const BIG = () => { const b = new Uint8Array(300 * 1024); b.set([0xff, 0xd8, 0xff]); return b; };
const MB = 1024 * 1024;

test("storage: 超過上限就不收（什麼都不留）、通知管理者一次；刪照片後又能存", async (t) => {
  const env = setup(t, { PHOTO_STORAGE_LIMIT_MB: "1" });
  const one = await upload(env, "2026-12-07", { image: BIG() });     // 沒給縮圖＝原圖存兩份 ≈ 0.6MB
  assert.equal(one.status, 201);
  assert.equal(rows(env, "SELECT bytes FROM image_sizes")[0].bytes, 600 * 1024);
  const two = await upload(env, "2026-12-07", { image: BIG() });
  assert.equal(two.status, 507);
  assert.match(two.body.message, /照片空間快滿了/);
  await upload(env, "2026-12-07", { image: BIG() });
  assert.equal(env.IMAGES.m.size, 2);
  assert.equal(rows(env, "SELECT * FROM image_sizes").length, 1);
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 1);
  assert.equal(rows(env, "SELECT * FROM reports WHERE kind = 'storage' AND message LIKE '%已達上限%'").length, 1);
  await call(env, "DELETE", `photos/${one.body.photo.id}`);
  assert.equal(rows(env, "SELECT * FROM image_sizes").length, 0);
  assert.equal((await upload(env, "2026-12-07", { image: BIG() })).status, 201);
});

test("storage: 上限最多 950MB、預設 900；還沒量到的舊照片先高估；量過後用實際大小", async () => {
  assert.equal(storageLimit({}), 900 * MB);
  assert.equal(storageLimit({ PHOTO_STORAGE_LIMIT_MB: "5000" }), 950 * MB);
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO day_photos (chat_id, day, seq, image_key, created_at) VALUES ('c', '2026-12-01', 1, 'old', 1)").run();
  assert.equal(await storedBytes(env), 3 * MB);
  await env.IMAGES.put("img:old", new ArrayBuffer(1000)); await env.IMAGES.put("img:old_p", new ArrayBuffer(100));
  env.IMAGES.list = async () => ({ keys: [...env.IMAGES.m.keys()].map((name) => ({ name })), list_complete: true });
  assert.equal(await measureImages(env, NOW), 1);
  assert.equal(await storedBytes(env), 1100);
  assert.equal(await measureImages(env, NOW), 0);
});

test("storage: 沒跑 migration 時寧可不收", async (t) => {
  const env = setup(t);
  env.DB.raw.exec("DROP TABLE image_sizes");
  const r = await upload(env, "2026-12-07", { image: BIG() });
  assert.equal(r.status, 507);
  assert.equal(env.IMAGES.m.size, 0);
});

test("app: 等著刪除的花費（hide）不算進月報、本月總額和相簿的花費，但明細照列", async (t) => {
  fakeLine(t);
  const env = makeEnv();
  const a = (await call(env, "POST", "expenses", { body: { amount: "100", title: "午餐" } })).body.id;
  const b = (await call(env, "POST", "expenses", { body: { amount: "50", title: "加油" } })).body.id;
  const get = async (path) => (await call(env, "GET", path)).body;

  const r = await get(`report?hide=${a}`);
  assert.equal(r.count, 1);
  const [g] = r.currencies;
  assert.deepEqual([g.cents, g.categories.map((c) => c.key), g.days.map((d) => d.cents), g.people.map((p) => p.cents)], [5000, ["transport"], [5000], [5000]]);
  assert.deepEqual(r.entries.map((x) => x.id), [b, a]);
  assert.equal((await get(`expenses?hide=${a}`)).monthCount, 1);
  assert.deepEqual((await get(`report?hide=${a},${b}`)).currencies, []);

  assert.equal((await get("report?hide=")).count, 2);                    // 復原後就算回來
  assert.equal((await get("report?hide=1);DROP TABLE expenses;--")).count, 2);
  assert.equal(rows(env, "SELECT * FROM expenses").length, 2);           // hide 不會刪任何東西
});


test("app 防重複：同一個 rid 重送只建立一次（記一筆、記事、照片），失敗不佔位，內容不同就是新的", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  const rid = "req-12345678";

  const a = await call(env, "POST", "expenses", { body: { amount: "5", title: "牛奶", rid } });
  const b = await call(env, "POST", "expenses", { body: { amount: "5", title: "牛奶", rid } });
  assert.equal(a.status, 201);
  assert.deepEqual(b, a);                                                // 重送拿到第一次的結果
  assert.equal(rows(env, "SELECT * FROM expenses").length, 1);
  assert.equal(rows(env, "SELECT * FROM history WHERE kind = 'expense'").length, 1);

  // 同代號但內容不同：不算重複
  const c = await call(env, "POST", "expenses", { body: { amount: "6", title: "牛奶", rid } });
  assert.equal(c.status, 201);
  assert.notEqual(c.body.id, a.body.id);
  // 沒帶 rid（舊畫面）：照舊每次都建立
  await call(env, "POST", "expenses", { body: { amount: "5", title: "牛奶" } });
  await call(env, "POST", "expenses", { body: { amount: "5", title: "牛奶" } });
  assert.equal(rows(env, "SELECT * FROM expenses").length, 4);
  // 代號格式不對就當作沒帶
  await call(env, "POST", "expenses", { body: { amount: "5", title: "牛奶", rid: "x" } });
  await call(env, "POST", "expenses", { body: { amount: "5", title: "牛奶", rid: "x" } });
  assert.equal(rows(env, "SELECT * FROM expenses").length, 6);

  // 失敗（驗證不過）不會佔住代號：改正後同一個代號可以成功
  const bad = await call(env, "POST", "notes", { body: { text: "   ", rid: "note-1234567" } });
  assert.equal(bad.status, 400);
  const ok1 = await call(env, "POST", "notes", { body: { text: "   ", category: "buy", rid: "note-1234567" } });
  assert.equal(ok1.status, 400);
  const n1 = await call(env, "POST", "notes", { body: { text: "牛奶、雞蛋", split: true, rid: "note-1234567" } });
  const n2 = await call(env, "POST", "notes", { body: { text: "牛奶、雞蛋", split: true, rid: "note-1234567" } });
  assert.equal(n1.status, 201);
  assert.deepEqual(n2, n1);
  assert.equal(rows(env, "SELECT * FROM notes").length, 2);

  // 別的使用者、別的聊天室同代號互不影響
  const other = await call(env, "POST", "expenses", { id: "tok-U2", body: { amount: "5", title: "牛奶", rid } });
  assert.notEqual(other.body.id, a.body.id);

  // 還在處理中（沒有結果的佔位）：回 409，不重複建立；過 2 分鐘就視為沒有
  env.DB.raw.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)").run(`rid:${FAMILY}:U1:busy-12345`, JSON.stringify({ fp: "x", s: 0 }), NOW);
  const fp = (await (async () => { const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify({ amount: "7", title: "咖啡" }))); return [...new Uint8Array(d).slice(0, 8)].map((x) => x.toString(16).padStart(2, "0")).join(""); })());
  env.DB.raw.prepare("UPDATE kv SET value = ? WHERE key = ?").run(JSON.stringify({ fp, s: 0 }), `rid:${FAMILY}:U1:busy-12345`);
  const before = rows(env, "SELECT * FROM expenses").length;
  const busy = await call(env, "POST", "expenses", { body: { amount: "7", title: "咖啡", rid: "busy-12345" } });
  assert.equal(busy.status, 409);
  assert.equal(rows(env, "SELECT * FROM expenses").length, before);
  env.DB.raw.prepare("UPDATE kv SET updated_at = ? WHERE key LIKE 'rid:%busy-12345'").run(NOW - 130_000);
  const after = await call(env, "POST", "expenses", { body: { amount: "7", title: "咖啡", rid: "busy-12345" } });
  assert.equal(after.status, 201);
});

test("app 防重複：照片上傳用 ?rid=，同一張重送只存一次；被拒絕的不佔位", async (t) => {
  fakeLine(t);
  __clearIdCacheForTest();
  const env = makeEnv();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]);
  const upload = async (rid, bytes = png) => {
    const fd = new FormData();
    fd.append("image", new Blob([bytes], { type: "image/png" }), "a.png");
    const res = await worker.fetch(new Request(`https://x/app/api/photos?day=2026-12-07&rid=${rid}`, {
      method: "POST", headers: { Authorization: "Bearer tok-U1", "X-Chat-Token": await signChatToken(env, FAMILY, NOW) }, body: fd,
    }), env, { waitUntil: () => {} });
    return { status: res.status, body: await res.json() };
  };
  const a = await upload("photo-1234567");
  const b = await upload("photo-1234567");
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal(b.body.photo.id, a.body.photo.id);
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 1);
  assert.equal(env.IMAGES.m.size, 2);                                    // 原圖＋縮圖各一個，沒有多存

  const notImage = await upload("photo-7654321", new Uint8Array([1, 2, 3]));
  assert.equal(notImage.status, 400);
  const fixed = await upload("photo-7654321");                           // 失敗不佔代號
  assert.equal(fixed.status, 201);
  assert.equal(rows(env, "SELECT * FROM day_photos").length, 2);
});

// ───────────────────────── 記一筆附收據照片 ─────────────────────────

test("記一筆附照片：畫面有拍照／選照片、預覽、移除；縮圖後上傳（沿用同一組上傳函式）", async () => {
  const html = appHtml(makeEnv());
  for (const s of ['id: "receipt"', 'accept: "image/*"', "收據照片預覽", "移除照片", "拍照／選照片", "prepareUpload(photo)", 'api("POST", "photos?day="', "shrink(file, 1600"]) assert.ok(html.includes(s), s);
  assert.doesNotMatch(html, /\$\{/);
});

test("記一筆附照片：先記花費、再把照片存到同一天（備註帶內容）；沒有金額只存照片；容量滿了照片被拒但花費已記好", async (t) => {
  const env = setup(t, { PHOTO_STORAGE_LIMIT_MB: "1" });
  const exp = await call(env, "POST", "expenses", { body: { amount: "12.5", title: "藥局", date: "2026-12-05" } });
  assert.equal(exp.status, 201);
  const ph = await upload(env, "2026-12-05", { caption: "藥局" });
  assert.equal(ph.status, 201);
  assert.equal(ph.body.photo.day, "2026-12-05");
  assert.equal(rows(env, "SELECT COUNT(*) AS n FROM image_sizes")[0].n, 1);
  // 只有照片、沒有花費
  assert.equal((await upload(env, "2026-12-06")).status, 201);
  assert.equal(rows(env, "SELECT COUNT(*) AS n FROM expenses")[0].n, 1);
  // 超過上限：照片 507 且有中文訊息；先前記的花費不受影響
  await upload(env, "2026-12-07", { image: BIG() });
  const full = await upload(env, "2026-12-07", { image: BIG() });
  assert.equal(full.status, 507);
  assert.match(full.body.message, /照片空間快滿了/);
  assert.equal(rows(env, "SELECT COUNT(*) AS n FROM expenses")[0].n, 1);
  // 另一個聊天室看不到這張
  assert.equal(rows(env, "SELECT COUNT(*) AS n FROM day_photos WHERE chat_id = 'Cother'")[0].n, 0);
});
