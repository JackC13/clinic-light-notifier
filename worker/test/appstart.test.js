// 小程式開啟速度：頁面快取（ETag）、/app/api/boot、少排隊的查詢、群組名稱快取、上次清單先顯示
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import worker from "../src/index.js";
import { signChatToken, __clearIdCacheForTest, __clearMemberCacheForTest } from "../src/appauth.js";
import { appHtml } from "../src/appui.js";

const NOW = Date.parse("2026-12-07T04:00:00Z");
const FAMILY = "Cfamily", OTHER = "Cother", LOGIN = "1234567890";

function d1() {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  const log = [];
  const prepare = (sql, args = []) => ({
    bind: (...a) => prepare(sql, a),
    first: async () => (log.push(sql), db.prepare(sql).get(...args) ?? null),
    all: async () => (log.push(sql), { results: db.prepare(sql).all(...args) }),
    run: async () => (log.push(sql), { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  return { raw: db, log, prepare };
}
const makeEnv = (o = {}) => ({
  LINE_CHANNEL_SECRET: "s", ALLOWED_CHAT_IDS: `${FAMILY},${OTHER}`, LIFF_ID: "1234-abcd", LINE_LOGIN_CHANNEL_ID: LOGIN, DB: d1(), ...o,
});

function fakeLine(t, state = { groupName: "我們家" }) {
  const calls = [];
  __clearIdCacheForTest();
  __clearMemberCacheForTest();
  t.mock.method(Date, "now", () => state.now ?? NOW);
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.endsWith("/verify")) return Response.json({ sub: "U1", aud: LOGIN, exp: NOW / 1000 + 90000, name: "Jack" });
    if (u.endsWith("/summary")) return Response.json({ groupName: u.includes(OTHER) ? "別家" : state.groupName });
    return Response.json({ displayName: "Jack" });
  });
  return calls;
}

async function call(env, path, { chat = FAMILY } = {}) {
  const waits = [];
  const res = await worker.fetch(new Request(`https://x/app/api/${path}`, {
    headers: { Authorization: "Bearer t", "X-Chat-Token": await signChatToken(env, chat, NOW) },
  }), env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  return { status: res.status, body: await res.json(), waits: waits.length };
}

test("/app：帶 ETag 回來沒變是 304；內容變了（部署、改設定）拿到新頁面；SDK 先 preload", async () => {
  const get = (env, headers = {}) => worker.fetch(new Request("https://x/app?c=a", { headers }), env, { waitUntil() {} });
  const env = makeEnv();
  const first = await get(env);
  const etag = first.headers.get("etag");
  assert.match(etag, /^"[0-9a-f]{40}"$/);
  assert.equal(first.headers.get("cache-control"), "private, no-cache");
  assert.match(await first.text(), /<link rel="preload" href="https:\/\/static\.line-scdn\.net\/liff\/edge\/2\/sdk\.js" as="script">/);
  for (const seen of [etag, `W/${etag}`]) {
    const again = await get(env, { "If-None-Match": seen });
    assert.equal(again.status, 304);
    assert.equal(await again.text(), "");
  }
  const changed = await get(makeEnv({ LIFF_ID: "9999-new" }), { "If-None-Match": etag });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), etag);
});

test("boot：一次拿 me 和第一個畫面；四個畫面都行；各聊天室分開", async (t) => {
  fakeLine(t);
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO notes (chat_id, num, category, text, created_at) VALUES (?, 1, 'buy', '牛奶', 1)").run(FAMILY);
  const r = await call(env, "boot?view=notes");
  assert.equal(r.status, 200);
  assert.equal(r.body.me.chatName, "我們家");
  assert.deepEqual(r.body.data.notes.map((n) => n.text), ["牛奶"]);
  const other = await call(env, "boot?view=notes", { chat: OTHER });
  assert.equal(other.body.me.chatName, "別家");
  assert.deepEqual(other.body.data.notes, []);
  assert.ok(Array.isArray((await call(env, "boot?view=expense")).body.data.expenses));
  assert.ok(Array.isArray((await call(env, "boot?view=report")).body.data.currencies));
  assert.ok(Array.isArray((await call(env, "boot?view=photos")).body.data.days));
  assert.equal((await call(env, "boot?view=notes", { chat: "Cstranger" })).status, 403);
});

test("boot：清單讀失敗時還是給 me，data 是 null", async (t) => {
  fakeLine(t);
  const env = makeEnv();
  env.DB.raw.exec("DROP TABLE notes");
  const r = await call(env, "boot?view=notes");
  assert.equal(r.status, 200);
  assert.equal(r.body.data, null);
  assert.equal(r.body.me.chatName, "我們家");
});

test("限流只用一句 SQL 計數、清舊列放背景；聊天室設定每個請求只讀一次", async (t) => {
  fakeLine(t);
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO kv (key, value, updated_at) VALUES ('rl:U1:1', '3', 1)").run();
  const first = await call(env, "boot?view=expense");
  assert.ok(first.waits >= 1);
  assert.deepEqual(env.DB.raw.prepare("SELECT value FROM kv WHERE key LIKE 'rl:%'").all().map((r) => r.value), ["1"]);
  env.DB.log.length = 0;
  await call(env, "boot?view=expense");
  assert.equal(env.DB.log.filter((q) => q.includes("kv (key") && q.includes("RETURNING")).length, 1);
  assert.equal(env.DB.log.filter((q) => q.includes("FROM chat_settings")).length, 1);
});

test("群組名稱：一天內不再問 LINE；過期先用舊的、背景更新", async (t) => {
  const state = { groupName: "舊名字", now: NOW };
  const calls = fakeLine(t, state);
  const env = makeEnv();
  const asked = () => calls.filter((u) => u.endsWith("/summary")).length;
  assert.equal((await call(env, "me")).body.chatName, "舊名字");
  state.groupName = "新名字";
  assert.equal((await call(env, "me")).body.chatName, "舊名字");
  assert.equal(asked(), 1);
  state.now = NOW + 86400_000 + 1;
  assert.equal((await call(env, "me")).body.chatName, "舊名字");
  assert.equal(asked(), 2);
  assert.equal((await call(env, "me")).body.chatName, "新名字");
  assert.equal(asked(), 2);
});

// ───────────── 頁面：上次的清單（用很小的假 DOM 跑整頁的 script） ─────────────

class El {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.className = ""; this.parent = null; this.style = { setProperty() {} }; this.inert = false; this._text = ""; }
  get classList() {
    const list = () => this.className.split(" ").filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      toggle: (c, on) => { this.className = [...list().filter((x) => x !== c), ...(on ? [c] : [])].join(" "); },
    };
  }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  insertBefore(c) { c.parent = this; this.children.unshift(c); return c; }
  get firstChild() { return this.children[0] ?? null; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(type, fn) { (this.on ??= {})[type] = fn; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  find(pred) { if (pred(this)) return this; for (const c of this.children) { const f = c.find?.(pred); if (f) return f; } return null; }
  focus() {} setSelectionRange() {} scrollIntoView() {}
}

const settle = () => new Promise((r) => setTimeout(r, 5));
const ME = { chatName: "我們家", today: "2026-12-07", nowWall: NOW, remindEnabled: false, defaultCurrency: "", currencies: [{ code: "", label: "$" }], noteCategories: [{ key: "buy", icon: "🛒", name: "買" }], expenseCategories: [{ key: "other", icon: "📦", name: "其他" }] };
const noteList = (...texts) => texts.map((text, i) => ({ id: i + 1, num: i + 1, category: "buy", text, dueWall: null }));

/** 開一次頁面。respond(path) → [status, body]；"offline"＝網路錯誤；回傳 undefined＝一直沒回應 */
async function open(store, respond, chat = FAMILY) {
  const root = new El("div"), body = new El("body");
  body.appendChild(root);
  const document = {
    body, documentElement: new El("html"), activeElement: null, hidden: false,
    createElement: (t) => new El(t), createElementNS: (_, t) => new El(t),
    createTextNode: (s) => { const e = new El("#text"); e._text = s; return e; },
    getElementById: (id) => (id === "root" ? root : body.find((e) => e.attrs.id === id)),
    addEventListener() {}, querySelector: () => null,
  };
  const calls = [];
  const window = {
    liff: { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "t", login() {} },
    addEventListener() {}, innerHeight: 800, scrollY: 0, scrollTo() {},
  };
  const fetch = async (url) => {
    const path = url.replace("/app/api/", "");
    calls.push(path);
    const r = respond(path);
    if (r === undefined) return new Promise(() => {});
    if (r === "offline") throw new TypeError("offline");
    return { ok: r[0] < 300, status: r[0], json: async () => r[1] };
  };
  const token = await signChatToken(makeEnv(), chat, NOW);
  const script = appHtml(makeEnv()).match(/<script>([\s\S]*)<\/script>/)[1];
  vm.runInNewContext(script, {
    window, document, fetch, location: { search: `?c=${token}`, href: "https://x/app" }, navigator: { onLine: true },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    URLSearchParams, atob, setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout, setInterval: () => 0, console,
  });
  await settle();
  return { root, body, calls, text: () => root.textContent };
}
const ok = (...texts) => () => [200, { me: ME, data: { notes: noteList(...texts) } }];

test("頁面：第一次開沒有暫存；之後先顯示上次清單（更新中、不能操作），新資料到了才能操作", async () => {
  const store = new Map();
  const first = await open(store, ok("牛奶"));
  assert.deepEqual(first.calls, ["boot?view=notes"]);
  assert.match(first.text(), /牛奶/);
  assert.equal(first.root.inert, false);
  assert.ok(store.has(`cache:${FAMILY}`));

  const waiting = await open(store, () => undefined);
  assert.match(waiting.text(), /牛奶/);
  assert.match(waiting.text(), /更新中/);
  assert.equal(waiting.root.inert, true);
  assert.ok(waiting.root.classList.contains("stale"));

  const fresh = await open(store, ok("雞蛋"));
  assert.match(fresh.text(), /雞蛋/);
  assert.doesNotMatch(fresh.text(), /牛奶|更新中/);
  assert.equal(fresh.root.inert, false);

  const other = await open(store, () => undefined, OTHER);       // 別的聊天室看不到
  assert.doesNotMatch(other.text(), /雞蛋/);
});

test("頁面：403 清掉這個聊天室的暫存", async () => {
  for (const error of ["not_member", "forbidden"]) {
    const store = new Map();
    await open(store, ok("牛奶"));
    await open(store, ok("別家的"), OTHER);
    const p = await open(store, () => [403, { error }]);
    assert.doesNotMatch(p.text(), /牛奶/);
    assert.equal(p.root.inert, false);
    assert.equal(store.has(`cache:${FAMILY}`), false);
    assert.ok(store.has(`cache:${OTHER}`));
  }
});

test("頁面：連不上或暫時確認不了身分時，上次清單留著（仍不能操作）並可重試", async () => {
  for (const reply of ["offline", [503, { error: "member_check_failed" }], [200, { me: ME, data: null }]]) {
    const store = new Map();
    await open(store, ok("牛奶"));
    const p = await open(store, () => reply);
    assert.match(p.text(), /牛奶/);
    assert.equal(p.root.inert, true);
    assert.ok(p.body.find((e) => e.attrs.id === "stalebar"));
    assert.ok(store.has(`cache:${FAMILY}`));
  }
});

test("頁面：上次按了完成但還沒送出的，不會在暫存清單裡冒出來；先補送再讀清單", async () => {
  const store = new Map();
  await open(store, ok("牛奶", "雞蛋"));
  store.set(`pending:${FAMILY}`, JSON.stringify([{ key: "note:1", type: "note", id: 1, at: Date.now() }]));
  const stuck = await open(store, () => undefined);
  assert.doesNotMatch(stuck.text(), /牛奶/);
  assert.match(stuck.text(), /雞蛋/);
  const p = await open(store, (path) => (path.startsWith("boot") ? ok("雞蛋")() : [200, {}]));
  assert.deepEqual(p.calls, ["notes/1/done", "boot?view=notes"]);
});
