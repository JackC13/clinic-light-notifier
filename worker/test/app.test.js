// LINE 小程式（LIFF）：token 簽章、ID token 驗證（假的 LINE）、授權、API 增刪改查
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { parseCommand } from "../src/commands.js";
import { signChatToken, verifyChatToken, appLink, appConfigured, __clearIdCacheForTest, TOKEN_TTL_MS } from "../src/appauth.js";
import { appHtml } from "../src/appui.js";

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
  assert.equal(on.res.headers.get("cache-control"), "no-store");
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

test("app auth: 一對一聊天只有本人可以；不認識的群組成員放行並記下來", async (t) => {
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
  assert.equal(calls.filter((u) => u.includes("/member/")).length, 1, "已知成員不用再問 LINE");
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
  assert.deepEqual(a.body.note, { num: 1, category: "buy", text: "牛奶", hasImage: false, dueAt: null });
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

  // 完成＝跟聊天室「完成 2」一樣把記事拿掉；附圖也刪
  env.DB.raw.prepare("UPDATE notes SET image_key = 'k1' WHERE num = 2 AND chat_id = ?").run(FAMILY);
  await env.IMAGES.put("img:k1", "x"); await env.IMAGES.put("img:k1_p", "x");
  const d = await call(env, "POST", "notes/2/done");
  assert.deepEqual(d.body.note, { category: "bring", text: "健保卡" });
  assert.equal(env.IMAGES.m.size, 0);
  assert.equal((await call(env, "POST", "notes/2/done")).status, 404);
  // 復原
  const r = await call(env, "POST", "notes/restore", { body: d.body.note });
  assert.equal(r.status, 201);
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
  assert.deepEqual(me.body.currencies.map((c) => c.code), ["AUD", "TWD", "USD", "JPY"]);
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
    { num: 1, cents: 3034, title: "woolworths 牛奶、吐司", category: "food", spent_on: "2026-12-07", currency: null },   // 跟聊天室幣別相同就不另存
    { num: 2, cents: 120000, title: "房租", category: "daily", spent_on: "2026-12-05", currency: "TWD" },
    { num: 3, cents: 8500, title: "餐飲", category: "food", spent_on: "2026-12-07", currency: null },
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
  assert.equal((await call(env, "DELETE", "expenses/1", { chat: GUEST })).status, 200);   // 訪客的 #1 是自己的那筆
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
  assert.deepEqual(links.map((u) => u.searchParams.get("v")), ["notes", "expense"]);
  for (const u of links) assert.equal((await verifyChatToken(env, u.searchParams.get("c"), NOW)).chatId, FAMILY);
  assert.match(JSON.stringify(app), /開啟記事/);

  const menu = await chat(t, env, "選單");
  assert.deepEqual(uris(menu).map((u) => u.searchParams.get("v")), ["notes", "expense"]);
  assert.match(JSON.stringify(menu), /📝 開啟記事[\s\S]*💰 記一筆/);
});

test("「小程式」指令與選單：沒設定時友善提示，選單照舊", async (t) => {
  const env = makeEnv({ LIFF_ID: "", LINE_LOGIN_CHANNEL_ID: "" });
  const app = await chat(t, env, "小程式");
  assert.match(app[0].text, /還沒設定好/);
  const menu = await chat(t, env, "選單");
  assert.equal(uris(menu).length, 0);
  assert.doesNotMatch(JSON.stringify(menu), /小程式/);
});
