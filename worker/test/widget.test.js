// Android 小工具：金鑰（產生、雜湊、撤銷）、授權、資料內容、ETag、次數限制
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { parseCommand } from "../src/commands.js";
import { verifyChatToken, signChatToken, __clearMemberCacheForTest, __clearIdCacheForTest } from "../src/appauth.js";

const NOW = Date.parse("2026-12-07T04:00:00Z");
const ADMIN = "Uadmin", FAMILY = "Cfamily0001", GUEST = "Cguest000002", OTHER = "Cother000003", MOM = "Umom";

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

/** members：管理者是哪些群組的成員；可以在測試途中改。status：改成 500 模擬 LINE 壞掉 */
function setup(t, o = {}) {
  __clearMemberCacheForTest();
  __clearIdCacheForTest();
  const line = { now: NOW, members: new Set([FAMILY, GUEST]), status: 404, replies: [], pushes: 0 };
  t.mock.method(Date, "now", () => line.now);
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.endsWith("/message/reply")) { line.replies = JSON.parse(init.body).messages.map((m) => m.text); return new Response("{}"); }
    if (u.endsWith("/message/push")) { line.pushes++; return new Response("{}"); }
    if (u.endsWith("/oauth2/v2.1/verify")) return new Response(JSON.stringify({ sub: ADMIN, aud: "99", exp: NOW / 1000 + 3600 }));
    const m = u.match(/\/group\/([^/]+)\/member\//);
    if (m) return line.members.has(m[1]) ? new Response(JSON.stringify({ displayName: "Jack" })) : new Response("{}", { status: line.status });
    if (u.endsWith("/summary")) return new Response(JSON.stringify({ groupName: u.includes(FAMILY) ? "王家" : "別人家" }));
    return new Response("{}");
  });
  const env = {
    LINE_CHANNEL_SECRET: "s", ALLOWED_CHAT_IDS: `${FAMILY},${ADMIN},${MOM}`, ADMIN_USER_ID: ADMIN,
    LIFF_ID: "1234-abcd", LINE_LOGIN_CHANNEL_ID: "99", DB: d1(), ...o,
  };
  for (const id of [GUEST, OTHER]) env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at, label) VALUES (?, 1, ?)").run(id, id === GUEST ? "朋友群" : "沒參加的群");
  return { env, line };
}

async function say({ env, line }, text, { chat = ADMIN, user = ADMIN } = {}) {
  line.replies = [];
  const source = chat.startsWith("U") ? { type: "user", userId: user } : { type: "group", groupId: chat, userId: user };
  const body = JSON.stringify({ events: [{ type: "message", replyToken: "r", source, message: { type: "text", text } }] });
  const pending = [];
  await worker.fetch(new Request("https://bot.example/webhook", {
    method: "POST", body, headers: { "x-line-signature": createHmac("sha256", "s").update(body).digest("base64") },
  }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.allSettled(pending);
  return line.replies;
}

const setupLink = async (s, n = 1) => (await say(s, `小工具 ${n}`))[0].match(/https:\S+/)[0];
/** 小工具 App 讀資料用的網址 */
const make = async (s, n = 1) => `https://bot.example/widget/v1?t=${new URL(await setupLink(s, n)).searchParams.get("t")}`;

async function get(s, url, headers = {}, method = "GET") {
  const pending = [];
  const res = await worker.fetch(new Request(url, { method, headers }), s.env, { waitUntil: (p) => pending.push(p) });
  await Promise.allSettled(pending);
  const text = await res.text();
  return { status: res.status, etag: res.headers.get("etag"), body: text ? JSON.parse(text) : null };
}

let num = 0;
const note = (s, chat, category, text) =>
  Number(s.env.DB.raw.prepare("INSERT INTO notes (chat_id, category, text, created_at, num) VALUES (?, ?, ?, 1, ?)").run(chat, category, text, ++num).lastInsertRowid);
const spend = (s, chat, cents, currency = null, day = "2026-12-03") =>
  Number(s.env.DB.raw.prepare("INSERT INTO expenses (chat_id, user_id, cents, title, category, spent_on, created_at, currency, num) VALUES (?, 'U1', ?, 'x', 'food', ?, 1, ?, ?)")
    .run(chat, cents, day, currency, ++num).lastInsertRowid);
const settings = (s, chat, currency, timezone = null) =>
  s.env.DB.raw.prepare("INSERT OR REPLACE INTO chat_settings (chat_id, currency, timezone) VALUES (?, ?, ?)").run(chat, currency, timezone);

test("widget 指令解析：不會被當成記帳", () => {
  assert.deepEqual(parseCommand("小工具"), { cmd: "widget", action: "list" });
  assert.deepEqual(parseCommand("小工具 2"), { cmd: "widget", action: "create", n: 2 });
  assert.deepEqual(parseCommand("小工具 撤銷 2"), { cmd: "widget", action: "revoke", n: 2 });
  assert.notEqual(parseCommand("買小工具")?.cmd, "widget");
});

test("widget 指令：只有管理者、只在一對一；別人沒有任何回應", async (t) => {
  const s = setup(t);
  assert.deepEqual(await say(s, "小工具 1", { chat: FAMILY, user: MOM }), []);
  assert.deepEqual(await say(s, "小工具 1", { chat: MOM, user: MOM }), []);
  const inGroup = await say(s, "小工具 1", { chat: FAMILY });
  assert.equal(inGroup.length, 1);
  assert.match(inGroup[0], /一對一/);
  assert.equal(s.env.DB.raw.prepare("SELECT COUNT(*) AS n FROM widget_tokens").get().n, 0);
});

test("widget 列表：只列自己看得到的聊天室，編號對得上", async (t) => {
  const s = setup(t);
  const [list] = await say(s, "小工具");
  assert.match(list, /1\. 群組「王家」/);
  assert.match(list, /2\. 個人/);
  assert.match(list, /4\. 群組「朋友群」/);
  assert.doesNotMatch(list, /沒參加的群|3\. /);
  assert.match((await say(s, "小工具 5"))[0], /不是這個聊天室的成員/);
  assert.match((await say(s, "小工具 3"))[0], /不是這個聊天室的成員/);
  assert.match((await say(s, "小工具 99"))[0], /找不到/);
  await make(s);
  assert.match((await say(s, "小工具"))[0], /王家」 …ly0001｜已啟用/);
  assert.equal(s.line.pushes, 0);
});

test("widget 金鑰：資料庫只有雜湊；換新、撤銷後舊的立刻失效", async (t) => {
  const s = setup(t);
  const url = await make(s);
  assert.match(url, /^https:\/\/bot\.example\/widget\/v1\?t=[0-9a-f]{64}$/);
  const token = new URL(url).searchParams.get("t");
  const row = s.env.DB.raw.prepare("SELECT * FROM widget_tokens").get();
  assert.equal(row.token_hash, createHash("sha256").update(token).digest("hex"));
  assert.ok(!JSON.stringify(row).includes(token));
  assert.equal((await get(s, url)).status, 200);

  const url2 = await make(s);
  assert.equal((await get(s, url)).status, 401);
  assert.equal((await get(s, url2)).status, 200);
  assert.match((await say(s, "小工具 撤銷 1"))[0], /已撤銷/);
  assert.equal((await get(s, url2)).status, 401);
  assert.match((await say(s, "小工具 撤銷 1"))[0], /沒有啟用/);
});

test("widget 端點：沒金鑰、亂填、拿雜湊當金鑰都是 401；只收 GET", async (t) => {
  const s = setup(t);
  const url = await make(s);
  const { token_hash } = s.env.DB.raw.prepare("SELECT * FROM widget_tokens").get();
  for (const q of ["", "?t=", "?t=abc", `?t=${"0".repeat(64)}`, `?t=${token_hash}`]) {
    const r = await get(s, `https://bot.example/widget/v1${q}`);
    assert.deepEqual([r.status, r.body], [401, { error: "bad_token" }], q);
  }
  assert.equal((await get(s, url, {}, "POST")).status, 405);
});

test("widget 內容：買＋做、最新 5 筆、總數、各幣別分開、只有這個月、不混到別的聊天室", async (t) => {
  const s = setup(t);
  settings(s, FAMILY, "TWD");
  for (let i = 1; i <= 6; i++) note(s, FAMILY, "buy", `東西${i}`);
  note(s, FAMILY, "todo", "繳停車費");
  note(s, FAMILY, "bring", "健保卡");
  note(s, GUEST, "buy", "別人的");
  spend(s, FAMILY, 8550);
  spend(s, FAMILY, 10000, "TWD");
  spend(s, FAMILY, 3034, "NZD");
  spend(s, FAMILY, 99900, null, "2026-11-30");
  spend(s, GUEST, 77700);
  const { status, body } = await get(s, await make(s));
  assert.equal(status, 200);
  const { appUrl, chatKey, ...rest } = body;
  assert.match(chatKey, /^[0-9a-f]{16}$/);
  assert.deepEqual(rest, {
    chatName: "王家",
    todos: [{ text: "繳停車費", icon: "✅" }, ...[6, 5, 4, 3].map((i) => ({ text: `東西${i}`, icon: "🛒" }))],
    todoCount: 7,
    month: "2026-12",
    totals: [{ currency: "TWD", amount: 185.5, text: rest.totals[0].text }, { currency: "NZD", amount: 30.34, text: rest.totals[1].text }],
  });
  assert.match(rest.totals[0].text, /185\.5$/);
  const link = new URL(appUrl);
  assert.equal(link.origin + link.pathname, "https://liff.line.me/1234-abcd");
  assert.equal((await verifyChatToken(s.env, link.searchParams.get("c"), NOW)).chatId, FAMILY);

  const guest = (await get(s, await make(s, 4))).body;
  assert.deepEqual([guest.todos.map((x) => x.text), guest.totals.map((x) => x.amount)], [["別人的"], [777]]);
});

test("widget 內容：空的聊天室、沒設定小程式、月份照聊天室時區", async (t) => {
  const s = setup(t, { LIFF_ID: "" });
  s.line.now = Date.parse("2026-12-31T14:00:00Z");     // 台北還是 12/31，雪梨已經 1/1
  const url = await make(s);
  const { chatKey: _, ...empty } = (await get(s, url)).body;
  assert.deepEqual(empty, { chatName: "王家", todos: [], todoCount: 0, month: "2026-12", totals: [], appUrl: null });
  settings(s, FAMILY, null, "Australia/Sydney");
  assert.equal((await get(s, url)).body.month, "2027-01");
});

test("widget：小程式裡完成／刪除（還能復原的那段時間）就不再出現，復原後回來", async (t) => {
  const s = setup(t);
  const id = note(s, FAMILY, "buy", "牛奶"), exp = spend(s, FAMILY, 5000);
  const url = await make(s);
  const app = async (method, path, body) => {
    const res = await worker.fetch(new Request(`https://bot.example/app/api/${path}`, {
      method, body: body && JSON.stringify(body),
      headers: { Authorization: "Bearer tok", "X-Chat-Token": await signChatToken(s.env, FAMILY, NOW) },
    }), s.env, { waitUntil() {} });
    assert.ok(res.ok, `${path} ${res.status}`);
  };
  const seen = async () => { const b = (await get(s, url)).body; return [b.todoCount, b.totals.length]; };
  assert.deepEqual(await seen(), [1, 1]);
  await app("POST", `notes/${id}/done`);
  await app("DELETE", `expenses/${exp}`);
  assert.deepEqual(await seen(), [0, 0]);
  await app("POST", "notes/restore", { id });
  await app("POST", "expenses/restore");
  assert.deepEqual(await seen(), [1, 1]);
});

test("widget ETag：沒變回 304（時間過了也一樣），資料變了回新的", async (t) => {
  const s = setup(t);
  const url = await make(s);
  const a = await get(s, url);
  s.line.now += 30 * 60_000;
  for (const tag of [a.etag, `W/${a.etag}`]) {
    const r = await get(s, url, { "If-None-Match": tag });
    assert.deepEqual([r.status, r.body], [304, null]);
  }
  note(s, FAMILY, "buy", "牛奶");
  const b = await get(s, url, { "If-None-Match": a.etag });
  assert.equal(b.status, 200);
  assert.notEqual(b.etag, a.etag);
});

test("widget 授權：退群、移除授權、換管理者就看不到；LINE 壞掉先擋下", async (t) => {
  const s = setup(t);
  const url = await make(s), guest = await make(s, 4);
  s.env.ADMIN_USER_ID = MOM;
  assert.equal((await get(s, url)).status, 403);
  s.env.ADMIN_USER_ID = ADMIN;

  s.line.members.clear();
  __clearMemberCacheForTest();
  assert.equal((await get(s, url)).status, 403);
  s.line.status = 500;
  assert.equal((await get(s, url)).status, 503);

  s.line.members = new Set([FAMILY, GUEST]);
  assert.equal((await get(s, guest)).status, 200);
  await say(s, "移除授權 1");
  assert.equal((await get(s, guest)).status, 401);                 // 金鑰一起刪掉，重新加入也不會復活
  assert.equal((await get(s, url)).status, 200);
});

test("widget 次數限制：每分鐘 30 次，下一分鐘恢復", async (t) => {
  const s = setup(t);
  const url = await make(s);
  for (let i = 0; i < 30; i++) assert.equal((await get(s, url)).status, 200);
  assert.equal((await get(s, url)).status, 429);
  s.line.now += 60_000;
  assert.equal((await get(s, url)).status, 200);
});

test("widget chatKey：換連結不變、每個聊天室不同；好幾個聊天室的連結同時有效", async (t) => {
  const s = setup(t);
  const old = await make(s), first = (await get(s, old)).body;
  const family = await make(s), guest = await make(s, 4);
  const a = await get(s, family), b = await get(s, guest);
  assert.equal((await get(s, old)).status, 401);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal(a.body.chatKey, first.chatKey);
  assert.notEqual(a.body.chatKey, b.body.chatKey);
  assert.ok(!JSON.stringify(a.body).includes(FAMILY));
  assert.deepEqual([a.body.chatName, b.body.chatName], ["王家", "別人家"]);
  await say(s, "小工具 撤銷 1");
  assert.deepEqual([(await get(s, family)).status, (await get(s, guest)).status], [401, 200]);
});

// ───────────────────────── 安裝頁 ─────────────────────────

const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36";
async function open(s, url, ua = ANDROID, method = "GET") {
  const res = await worker.fetch(new Request(url, { method, headers: { "User-Agent": ua } }), s.env, { waitUntil() {} });
  return { status: res.status, headers: res.headers, html: await res.text() };
}
const hrefs = (html) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(c)));

test("widget 回覆：只有一則、一個連結，用外部瀏覽器開安裝頁", async (t) => {
  const s = setup(t);
  const replies = await say(s, "小工具 1");
  assert.equal(replies.length, 1);
  const links = replies[0].match(/https?:\S+/g);
  assert.equal(links.length, 1);
  assert.match(links[0], /^https:\/\/bot\.example\/widget\/setup\?t=[0-9a-f]{64}&openExternalBrowser=1$/);
  assert.match(replies[0], /王家/);
  assert.match(replies[0], /小工具 撤銷 1/);
});

test("widget 安裝頁：兩個按鈕，一個下載 APK、一個把網址帶進 App", async (t) => {
  const s = setup(t);
  const link = await setupLink(s), token = new URL(link).searchParams.get("t");
  const { status, html } = await open(s, link);
  assert.equal(status, 200);
  assert.match(html, /下載安裝 App/);
  assert.match(html, /安裝不明應用程式/);
  assert.match(html, /仍要安裝/);
  assert.doesNotMatch(html, /⚠️/);
  const [apk, intent, ...more] = hrefs(html);
  assert.equal(more.length, 0);
  assert.equal(apk, "https://github.com/JackC13/clinic-light-notifier/releases/download/widget-latest/family-widget.apk");

  const [target, extras] = intent.split("#Intent;");
  const api = new URL(target.replace("intent://", "https://")).searchParams.get("u");
  assert.equal(api, `https://bot.example/widget/v1?t=${token}`);
  assert.equal((await get(s, api)).status, 200);
  const parts = extras.split(";");
  assert.deepEqual([parts[0], parts[1], parts.at(-1)], ["scheme=familywidget", "package=tw.family.widget", "end"]);
  const fallback = decodeURIComponent(parts[2].replace("S.browser_fallback_url=", ""));
  const missing = await open(s, fallback);
  assert.equal(missing.status, 200);
  assert.match(missing.html, /請先按第 1 步安裝/);
});

test("widget 安裝頁：不外洩金鑰（不快取、不送 Referer、不載入外部資源、不含聊天室資料）", async (t) => {
  const s = setup(t);
  note(s, FAMILY, "buy", "秘密的東西");
  const { headers, html } = await open(s, await setupLink(s));
  assert.equal(headers.get("cache-control"), "no-store");
  assert.equal(headers.get("referrer-policy"), "no-referrer");
  assert.match(headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(headers.get("x-robots-tag"), /noindex/);
  assert.doesNotMatch(html, /<script|src=|秘密的東西|王家/);
});

test("widget 安裝頁：LINE 內建瀏覽器、電腦會提示", async (t) => {
  const s = setup(t);
  const link = await setupLink(s);
  assert.match((await open(s, link, `${ANDROID} Line/15.1.0/IAB`)).html, /用預設瀏覽器開啟/);
  assert.match((await open(s, link, "Mozilla/5.0 (Macintosh)")).html, /只能裝在 Android/);
});

test("widget 安裝頁：撤銷、換新、亂填、退群都顯示錯誤而且沒有按鈕", async (t) => {
  const s = setup(t);
  const link = await setupLink(s), link2 = await setupLink(s);
  const bad = async (url, status, text) => {
    const r = await open(s, url);
    assert.equal(r.status, status);
    assert.match(r.html, text);
    assert.deepEqual(hrefs(r.html), []);
  };
  await bad(link, 401, /已經失效/);
  assert.equal((await open(s, link2)).status, 200);
  await say(s, "小工具 撤銷 1");
  await bad(link2, 401, /已經失效/);
  await bad("https://bot.example/widget/setup", 401, /輸入「小工具」/);
  await bad(`https://bot.example/widget/setup?t=${encodeURIComponent('"><script>')}`, 401, /已經失效/);
  const link3 = await setupLink(s);
  s.line.members.clear();
  s.line.status = 500;
  __clearMemberCacheForTest();
  await bad(link3, 503, /稍後再試/);
  s.line.status = 404;
  await bad(link3, 403, /不能再使用/);
  assert.equal((await open(s, link3, ANDROID, "POST")).status, 405);
});
