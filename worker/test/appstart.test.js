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
  constructor(tag) { this.tag = tag; this.value = ""; this.children = []; this.attrs = {}; this.className = ""; this.parent = null; this.style = { setProperty() {} }; this.inert = false; this._text = ""; }
  get classList() {
    const list = () => this.className.split(" ").filter(Boolean);
    return {
      contains: (c) => list().includes(c),
      toggle: (c, on) => { this.className = [...list().filter((x) => x !== c), ...(on ? [c] : [])].join(" "); },
    };
  }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  insertBefore(c) { c.parent = this; this.children.unshift(c); return c; }
  get parentNode() { return this.parent; }
  get firstChild() { return this.children[0] ?? null; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  removeAttribute(k) { delete this.attrs[k]; }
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
async function open(store, respond, chat = FAMILY, fireLater) {
  const root = new El("div"), body = new El("body");
  body.appendChild(root);
  const document = {
    body, documentElement: new El("html"), activeElement: null, hidden: false,
    createElement: (t) => new El(t), createElementNS: (_, t) => new El(t),
    createTextNode: (s) => { const e = new El("#text"); e._text = s; return e; },
    getElementById: (id) => (id === "root" ? root : body.find((e) => e.attrs.id === id)),
    addEventListener() {}, querySelector: () => null,
    // 只支援 "[attr]" 這種選擇器（頁面用來更新鎖和讀取中的狀態）
    querySelectorAll: (sel) => {
      const name = sel.slice(1, -1), out = [];
      const walk = (e) => { if (name in e.attrs) out.push(e); e.children.forEach(walk); };
      walk(body);
      return out;
    },
  };
  const calls = [];
  const window = {
    liff: { init: async () => {}, isLoggedIn: () => true, getIDToken: () => "t", login() {} },
    addEventListener() {}, innerHeight: 800, scrollY: 0, scrollTo() {},
  };
  const sent = [];
  const fetch = async (url, init) => {
    const path = url.replace("/app/api/", "");
    calls.push(path);
    sent.push({ path, method: init?.method, body: init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null });
    const r = await respond(path, init);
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
    URLSearchParams, atob, setTimeout: (fn, ms) => (fireLater && ms === 5000 ? (fireLater.push(fn), 0) : setTimeout(fn, ms).unref()), clearTimeout, setInterval: () => 0, console,
  });
  await settle();
  return { root, body, calls, sent, text: () => root.textContent };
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
  assert.equal(toastText(waiting), "");                       // 很快的讀取不閃提示（0.3 秒內）
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(toastText(waiting), "更新中…");                // 超過 0.3 秒才出現，在提示條裡（不是標題列小標籤）
  assert.doesNotMatch(waiting.text(), /更新中/);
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
    const t = toastsOf(p).find((e) => e.classList.contains("err"));
    assert.ok(t);
    assert.match(t.textContent, /還沒更新成功，這是上次的內容。.*再試一次/);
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

// ───────────── 提示條：寫入動作成功／失敗都用同一個元件 ─────────────

const click = (el) => el.on.click({ detail: 0 });
const byLabel = (p, label) => p.body.find((e) => e.attrs["aria-label"] === label);
const byText = (p, text) => p.body.find((e) => e.tag === "button" && e.textContent === text);
const toastsOf = (p) => { const out = []; const walk = (e) => { if (e.className?.split(" ").includes("toast")) out.push(e); e.children.forEach(walk); }; walk(p.body.find((e) => e.attrs.id === "toasts") ?? new El("x")); return out; };
const toastText = (p) => toastsOf(p).map((e) => e.textContent).join("|");
async function openAdd(respond, ...texts) {
  const p = await open(new Map(), (path, init) => (path.startsWith("boot") ? ok(...texts)() : respond(path)));
  click(byLabel(p, "新增記事"));
  return p;
}

test("提示條：新增記事成功說「已記下」；用「、」一次加 3 筆說「已新增 3 筆」；只留一則", async () => {
  const p = await openAdd((path) => [201, { notes: [{ id: 9, num: 9, category: "buy", text: "x", dueWall: null }] }], "牛奶");
  const input = p.body.find((e) => e.attrs.id === "add-input");
  input.value = "蛋";
  click(byText(p, "加入")); await settle();
  assert.equal(toastText(p), "已記下");
  assert.equal(p.body.find((e) => e.attrs.id === "toasts").attrs["aria-live"], "polite");

  const three = await openAdd(() => [201, { notes: [1, 2, 3].map((id) => ({ id, num: id, category: "buy", text: "t" + id, dueWall: null })) }]);
  three.body.find((e) => e.attrs.id === "add-input").value = "a、b、c";
  click(byText(three, "加入")); await settle();
  assert.equal(toastText(three), "已新增 3 筆");
  three.body.find((e) => e.attrs.id === "add-input").value = "d";
  click(byText(three, "加入")); await settle();
  assert.equal(toastsOf(three).length, 1);               // 新的取代舊的，不會越疊越多
});

test("提示條：新增失敗是紅色提示（role=alert）、可按「再試一次」；沒網路用既有的網路說明", async () => {
  let n = 0;
  const p = await openAdd((path) => (n++ === 0 ? "offline" : [201, { notes: [{ id: 9, num: 9, category: "buy", text: "蛋", dueWall: null }] }]));
  p.body.find((e) => e.attrs.id === "add-input").value = "蛋";
  click(byText(p, "加入")); await settle();
  const [t] = toastsOf(p);
  assert.ok(t.classList.contains("err"));
  assert.equal(t.attrs.role, "alert");
  assert.match(t.textContent, /連不上網路，沒收到回應/);
  click(byText(p, "再試一次")); await settle();
  assert.equal(toastText(p), "已記下");
  assert.equal(toastsOf(p).length, 1);
});

test("提示條：伺服器出錯也有失敗提示；完成記事只有一條「復原」，不再多一則提示", async () => {
  const p = await openAdd(() => [500, { error: "server_error", message: "伺服器忙碌，請稍後再試" }], "牛奶");
  p.body.find((e) => e.attrs.id === "add-input").value = "蛋";
  click(byText(p, "加入")); await settle();
  assert.equal(toastText(p), "伺服器忙碌，請稍後再試再試一次");

  const q = await open(new Map(), ok("牛奶"));
  click(byLabel(q, "完成：牛奶"));
  assert.equal(toastText(q), "已完成：牛奶復原");
  assert.equal(toastsOf(q).length, 1);
  click(byLabel(q, "復原：牛奶"));
  assert.equal(toastsOf(q).length, 0);
});

test("提示條：完成送出失敗時，記事回來、顯示「完成失敗，請再試一次」並可再試", async () => {
  let first = true;
  const later = [];
  const p = await open(new Map(), (path) => {
    if (path.startsWith("boot")) return ok("牛奶", "雞蛋")();
    if (path === "notes/1/done" && first) { first = false; return [500, { error: "error" }]; }
    return [200, {}];
  }, FAMILY, later);
  click(byLabel(p, "完成：牛奶"));
  later.splice(0).forEach((fn) => fn());           // 5 秒到了
  await settle();
  assert.equal(toastText(p), "完成失敗，請再試一次再試一次");
  assert.ok(toastsOf(p)[0].classList.contains("err"));
  assert.match(p.text(), /牛奶/);
  click(byText(p, "再試一次"));
  assert.match(toastText(p), /已完成：牛奶/);
  assert.equal(toastsOf(p).length, 1);
});


// ───────────── 送出中：鎖、轉圈、不重複送出 ─────────────

/** 手動控制的回應：resolve([status, body]) 才回 */
const hold = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const posts = (p, path) => p.sent.filter((x) => x.method === "POST" && x.path === path);
const nav = (p, label) => byText(p, label);

test("送出中：連點「加入」只送一次，按鈕停用顯示「加入中…」；失敗放鎖、可再試且沿用同一個請求代號", async () => {
  const gate = hold();
  let n = 0;
  const p = await openAdd(() => (n++ === 0 ? gate.promise : [201, { notes: [{ id: 9, num: 9, category: "buy", text: "蛋", dueWall: null }] }]), "牛奶");
  p.body.find((e) => e.attrs.id === "add-input").value = "蛋";
  const btn = byText(p, "加入");
  click(btn); click(btn); click(btn);
  assert.equal(posts(p, "notes").length, 1);
  assert.equal(btn.disabled, true);
  assert.equal(btn.textContent, "加入中…");
  assert.ok(btn.classList.contains("busy"));
  gate.resolve([500, { error: "server_error", message: "伺服器忙碌，請稍後再試" }]);
  await settle();
  assert.equal(btn.disabled, false);                            // 失敗：放鎖
  assert.equal(btn.textContent, "加入");
  assert.match(toastText(p), /伺服器忙碌/);
  click(byText(p, "再試一次")); await settle();
  assert.equal(posts(p, "notes").length, 2);
  assert.equal(posts(p, "notes")[1].body.rid, posts(p, "notes")[0].body.rid);      // 同一份內容重送：同一個代號
  assert.equal(toastText(p), "已記下");

  // 成功之後再加一樣的內容是新的一筆：換新代號
  p.body.find((e) => e.attrs.id === "add-input").value = "蛋";
  click(byText(p, "加入")); await settle();
  assert.equal(posts(p, "notes").length, 3);
  assert.notEqual(posts(p, "notes")[2].body.rid, posts(p, "notes")[1].body.rid);
});

test("送出中：記一筆連點只送一次；中途重畫（點幣別、切頁）按鈕仍是停用；成功後解鎖並清空", async () => {
  const gate = hold();
  const p = await open(new Map(), (path) => {
    if (path.startsWith("boot")) return ok("牛奶")();
    if (path === "expenses") return gate.promise;
    if (path.startsWith("expenses?")) return [200, { expenses: [], month: null, monthCount: 0 }];
    return [200, {}];
  });
  click(nav(p, "💰記一筆")); await settle();
  const amount = p.body.find((e) => e.attrs.id === "amount"), title = p.body.find((e) => e.attrs.id === "title");
  amount.value = "5"; amount.on.input(); title.value = "牛奶"; title.on.input();
  click(p.body.find((e) => e.attrs.id === "save"));
  click(p.body.find((e) => e.attrs.id === "save"));
  title.on.keydown({ key: "Enter" });                          // 按 Enter 也一樣擋
  assert.equal(posts(p, "expenses").length, 1);
  assert.equal(p.body.find((e) => e.attrs.id === "save").textContent, "記錄中…");
  assert.ok(p.body.find((e) => e.attrs["data-lockbox"] === "expense:add").classList.contains("locked"));

  click(byText(p, "$"));                                       // 重畫整個表單
  const again = p.body.find((e) => e.attrs.id === "save");
  assert.equal(again.disabled, true);
  assert.equal(again.textContent, "記錄中…");
  click(again);
  assert.equal(posts(p, "expenses").length, 1);

  gate.resolve([201, { id: 3, num: 3, line: "已記 $5" }]);
  await settle();
  const done = p.body.find((e) => e.attrs.id === "save");
  assert.equal(done.disabled, false);
  assert.equal(done.textContent, "記下來");
  assert.match(toastText(p), /已記 \$5/);
});

test("送出中：記一筆失敗要放鎖、顯示失敗提示條；內容沒改再試用同一個代號，改了就換新的", async () => {
  let n = 0;
  const p = await open(new Map(), (path) => {
    if (path.startsWith("boot")) return ok("牛奶")();
    if (path === "expenses") return n++ < 2 ? "offline" : [201, { id: 3, num: 3, line: "已記" }];
    if (path.startsWith("expenses?")) return [200, { expenses: [], month: null, monthCount: 0 }];
    return [200, {}];
  });
  click(nav(p, "💰記一筆")); await settle();
  const fill = (a, t) => { const am = p.body.find((e) => e.attrs.id === "amount"), ti = p.body.find((e) => e.attrs.id === "title"); am.value = a; am.on.input(); ti.value = t; ti.on.input(); };
  fill("5", "牛奶");
  click(p.body.find((e) => e.attrs.id === "save")); await settle();
  assert.ok(toastsOf(p)[0].classList.contains("err"));
  assert.equal(p.body.find((e) => e.attrs.id === "save").disabled, false);
  click(byText(p, "再試一次")); await settle();
  const [a, b] = posts(p, "expenses");
  assert.equal(a.body.rid, b.body.rid);
  fill("6", "牛奶");
  click(p.body.find((e) => e.attrs.id === "save")); await settle();
  assert.notEqual(posts(p, "expenses")[2].body.rid, a.body.rid);
  assert.equal(posts(p, "expenses").length, 3);
});

test("記事列：點名稱不會進入修改（防誤觸），只有鉛筆按鈕會；花費列同樣改用鉛筆", async () => {
  const p = await open(new Map(), (path) => (path.startsWith("boot") ? ok("牛奶")() : [200, {}]));
  const name = p.body.find((e) => e.className === "txt");
  assert.equal(name.tag, "div");
  assert.equal(name.on, undefined);                                   // 名稱沒有點擊動作
  assert.equal(p.body.find((e) => e.attrs.id === "edit-input"), null);
  const pen = p.body.find((e) => e.attrs["aria-label"] === "編輯：牛奶");
  assert.equal(pen.tag, "button");
  assert.equal(pen.className, "pen");
  assert.ok(pen.find((e) => e.tag === "svg"));                         // 內嵌 SVG 鉛筆
  click(pen);
  assert.ok(p.body.find((e) => e.attrs.id === "edit-input"));
  // 樣式：鉛筆至少 44×44；花費列不再是整列可點的按鈕
  const page = appHtml(makeEnv());
  assert.match(page, /\.pen\{[^}]*width:44px;height:44px/);
  assert.doesNotMatch(page, /exp tap/);
  assert.match(page, /penBtn\("編輯：" \+ x\.title/);
});

test("送出中：修改記事連點「儲存」只送一次；讀取中「更新中」標示出現、↻ 停用，讀完恢復", async () => {
  const gate = hold();
  const p = await open(new Map(), (path) => {
    if (path.startsWith("boot")) return ok("牛奶")();
    if (path === "notes/1") return gate.promise;
    return [200, {}];
  });
  click(p.body.find((e) => e.attrs["aria-label"] === "編輯：牛奶"));
  const input = p.body.find((e) => e.attrs.id === "edit-input");
  input.value = "鮮奶";
  const save = byText(p, "儲存");
  click(save); click(save);
  assert.equal(p.sent.filter((x) => x.method === "PATCH").length, 1);
  assert.equal(save.textContent, "儲存中…");
  gate.resolve([200, { note: { id: 1, num: 1, category: "buy", text: "鮮奶", dueWall: null } }]);
  await settle();
  assert.match(p.text(), /鮮奶/);
  assert.equal(toastText(p), "已儲存");

  // 重新整理：讀取中不能再按 ↻、顯示「更新中」；讀完恢復
  const slow = hold();
  const q = await open(new Map(), (path) => (path.startsWith("boot") ? ok("牛奶")() : path === "notes" ? slow.promise : [200, {}]));
  const reload = q.body.find((e) => e.attrs.id === "reload");
  click(reload); click(reload);
  assert.equal(q.calls.filter((c) => c === "notes").length, 1);
  assert.equal(reload.disabled, true);
  assert.equal(q.body.find((e) => e.attrs.id === "updating"), null);      // 舊的標題列小標籤已拿掉
  assert.equal(toastText(q), "");
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(toastText(q), "更新中…");
  assert.equal(toastsOf(q).length, 1);
  assert.ok(q.body.find((e) => e.tag === "i" && e.className === "tspin"));
  slow.resolve([200, { notes: noteList("牛奶") }]);
  await settle();
  assert.equal(toastText(q), "已更新");               // 更新中… 換成結果
  assert.equal(q.body.find((e) => e.attrs.id === "reload").disabled, false);       // 重畫後是新的按鈕
  assert.equal(q.body.find((e) => e.attrs.id === "updating"), null);
});

test("提示條：固定在畫面上方（標題列下面、避開瀏海），不在底部；淺色深色都有色票；復原條重畫時不重建", async () => {
  const html = appHtml(makeEnv());
  const rule = html.match(/\.toasts\{[^}]*\}/)[0];
  assert.match(rule, /top:calc\(\d+px \+ env\(safe-area-inset-top/);
  assert.doesNotMatch(rule, /bottom:/);
  assert.match(html, /@keyframes toastin\{from\{transform:translateY\(-/);
  assert.match(html, /prefers-reduced-motion:reduce\)\{\.toast,\.toast i\.tspin\{animation:none\}/);
  assert.equal((html.match(/--toast-bg:/g) || []).length, 2);

  const later = [];
  const p = await open(new Map(), ok("牛奶", "雞蛋"), FAMILY, later);
  click(byLabel(p, "完成：牛奶"));
  const first = toastsOf(p)[0];
  click(byLabel(p, "完成：雞蛋"));
  assert.equal(toastsOf(p).length, 2);
  assert.equal(toastsOf(p)[0], first);
});

test("更新中提示：快速讀完不出現；讀取失敗換成紅色失敗提示並可再試", async () => {
  let fail = true;
  const slow = hold();
  const q = await open(new Map(), (path) => (path.startsWith("boot") ? ok("牛奶")() : path === "notes" ? (fail ? slow.promise : [200, { notes: noteList("牛奶") }]) : [200, {}]));
  click(q.body.find((e) => e.attrs.id === "reload"));
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(toastText(q), "更新中…");
  slow.resolve("offline");
  await settle();
  const [t] = toastsOf(q);
  assert.ok(t.classList.contains("err"));
  assert.match(t.textContent, /連不上網路/);
  fail = false;
  click(byText(q, "再試一次")); await settle();
  assert.equal(toastText(q), "已更新");
});

// ───────────── 月報：點分類只看那一類 ─────────────

const CATS = [{ key: "food", icon: "🍽", name: "餐飲" }, { key: "kids", icon: "🍼", name: "小孩" }, { key: "transport", icon: "🚗", name: "交通" }, { key: "other", icon: "📦", name: "其他" }];
const spent = (id, title, category, currency, cents, money, date = "2026-12-05", who = "Jack") => ({ id, num: id, title, category, currency, cents, money, date, who, today: false });
const total = (currency, label, cents, money, count, categories) => ({ currency, label, cents, money, count, categories, days: [{ day: "2026-12-05", cents, money, count }], people: [{ name: "Jack", cents, money, count }] });
const REPORT = {
  month: "2026-12", earliest: "2026-11", count: 4, truncated: false, photoDays: {},
  entries: [spent(1, "午餐", "food", "AUD", 1500, "A$15"), spent(2, "晚餐", "food", "AUD", 2500, "A$25", "2026-12-06", "Amy"), spent(3, "尿布", "kids", "AUD", 3000, "A$30"), spent(4, "便當", "food", "TWD", 10000, "NT$100")],
  currencies: [
    total("AUD", "澳幣", 7000, "A$70", 3, [{ key: "food", cents: 4000, money: "A$40", count: 2 }, { key: "kids", cents: 3000, money: "A$30", count: 1 }]),
    total("TWD", "台幣", 10000, "NT$100", 1, [{ key: "food", cents: 10000, money: "NT$100", count: 1 }]),
  ],
};
async function openReport(report = () => REPORT, later) {
  const p = await open(new Map(), (path) => {
    if (path.startsWith("boot")) return [200, { me: { ...ME, expenseCategories: CATS }, data: { notes: [] } }];
    if (path.startsWith("report")) return [200, structuredClone(report(path))];
    return [200, {}];
  }, FAMILY, later);
  click(nav(p, "📊月報")); await settle();
  return p;
}
const catBtn = (p, key) => p.body.find((e) => e.attrs["data-cat"] === key);
const picked = (p) => { const out = []; const walk = (e) => { if ("data-cat" in e.attrs && e.attrs["aria-pressed"] === "true") out.push(e.attrs["data-cat"]); e.children.forEach(walk); }; walk(p.body); return out; };
const listed = (p) => { const out = []; const walk = (e) => { if (/^exp( |$)/.test(e.className)) out.push(e.children[0].children[0].textContent); e.children.forEach(walk); }; walk(p.body); return out; };
const bigOf = (p) => p.body.find((e) => e.className === "big");
const summary = (p) => bigOf(p).parent.textContent;
const ALL = ["🍽 午餐", "🍽 晚餐", "🍼 尿布", "🍽 便當"];

test("月報：點分類只看那一類（明細、總額、每天、每個人），不再問伺服器；再點一次或點「全部」取消", async () => {
  const p = await openReport();
  assert.deepEqual([listed(p), picked(p), bigOf(p).textContent], [ALL, [""], "A$70"]);
  const asked = p.calls.length;

  click(catBtn(p, "food"));
  assert.deepEqual([listed(p), picked(p)], [["🍽 午餐", "🍽 晚餐", "🍽 便當"], ["food"]]);
  assert.match(summary(p), /餐飲A\$402 筆　另有 NT\$100/);
  const people = p.body.find((e) => e.tag === "h3" && e.textContent.startsWith("👤")).parent.textContent;
  assert.match(people, /AmyA\$25.*JackA\$15/);
  click(catBtn(p, "food"));
  assert.deepEqual([listed(p), picked(p), bigOf(p).textContent], [ALL, [""], "A$70"]);

  click(catBtn(p, "kids"));
  assert.deepEqual([listed(p), picked(p)], [["🍼 尿布"], ["kids"]]);
  assert.doesNotMatch(summary(p), /另有/);                    // 台幣沒有這個分類
  click(catBtn(p, ""));
  assert.deepEqual([listed(p), picked(p)], [ALL, [""]]);
  assert.equal(p.calls.length, asked);
  assert.match(appHtml(makeEnv()), /\.legend button\{[^}]*min-height:44px/);
});

test("月報：選了分類再換幣別、換月份都留著；那邊沒有這個分類顯示 0，選到的仍看得到", async () => {
  const p = await openReport((path) => (path.includes("month=2026-11") ? { ...REPORT, month: "2026-11", entries: [], currencies: [] } : REPORT));
  click(catBtn(p, "kids"));
  click(byText(p, "台幣 NT$100"));
  assert.deepEqual([bigOf(p).textContent, picked(p)], ["NT$0", ["kids"]]);
  assert.match(summary(p), /0 筆　另有 A\$30/);
  click(byLabel(p, "上個月")); await settle();
  assert.match(p.text(), /這個月還沒有花費/);
  click(byLabel(p, "下個月")); await settle();
  assert.deepEqual([listed(p), picked(p)], [["🍼 尿布"], ["kids"]]);
});

test("月報：篩選中按刪除，那筆劃掉、不算進每個人，重讀後仍在篩選；復原就回來", async () => {
  const less = { ...REPORT, currencies: [total("AUD", "澳幣", 5500, "A$55", 2, [{ key: "kids", cents: 3000, money: "A$30", count: 1 }, { key: "food", cents: 2500, money: "A$25", count: 1 }]), REPORT.currencies[1]] };
  const p = await openReport((path) => (/hide=1(&|$)/.test(path) ? less : REPORT), []);
  click(catBtn(p, "food"));
  click(byLabel(p, "編輯：午餐"));
  click(byText(p, "🗑 刪除")); await settle();
  assert.ok(p.calls.some((c) => c.startsWith("report?hide=1")));
  assert.deepEqual([listed(p), picked(p), bigOf(p).textContent], [["🍽 午餐", "🍽 晚餐", "🍽 便當"], ["food"], "A$25"]);
  assert.ok(byLabel(p, "編輯：午餐").parent.classList.contains("gone"));
  assert.doesNotMatch(p.body.find((e) => e.tag === "h3" && e.textContent.startsWith("👤")).parent.textContent, /Jack/);
  click(byLabel(p, "復原：午餐")); await settle();
  assert.deepEqual([bigOf(p).textContent, picked(p)], ["A$40", ["food"]]);
});

test("月報：明細超過 400 筆時，分類總額仍是整個月，並說明每天、每個人只算到列出的明細", async () => {
  const p = await openReport(() => ({ ...REPORT, truncated: true, currencies: [total("AUD", "澳幣", 99000, "A$990", 500, [{ key: "food", cents: 99000, money: "A$990", count: 500 }])] }));
  click(catBtn(p, "food"));
  assert.equal(bigOf(p).textContent, "A$990");
  assert.match(p.text(), /每天、每個人也只算到這些；上面的餐飲總額是整個月/);
});

// 四個分類：選三個時仍有一個沒選到
const MULTI = {
  ...REPORT, count: 6,
  entries: [...REPORT.entries, spent(5, "公車", "transport", "AUD", 450, "A$4.5"), spent(6, "雜物", "other", "AUD", 100, "A$1", "2026-12-06", "Amy")],
  currencies: [
    total("AUD", "澳幣", 7550, "A$75.5", 5, [...REPORT.currencies[0].categories, { key: "transport", cents: 450, money: "A$4.5", count: 1 }, { key: "other", cents: 100, money: "A$1", count: 1 }]),
    REPORT.currencies[1],
  ],
};

test("月報複選：一個一個加上、總額相加、再點只取消那一個；全取消等於全部", async () => {
  const p = await openReport(() => MULTI);
  const asked = p.calls.length;
  click(catBtn(p, "kids")); click(catBtn(p, "food"));
  assert.deepEqual([listed(p), picked(p), bigOf(p).textContent], [["🍽 午餐", "🍽 晚餐", "🍼 尿布", "🍽 便當"], ["food", "kids"], "A$70"]);
  assert.match(summary(p), /🍽 餐飲、🍼 小孩A\$703 筆　另有 NT\$100/);          // 順序固定，不跟點的先後變
  click(catBtn(p, "transport"));
  assert.deepEqual([picked(p), bigOf(p).textContent], [["food", "kids", "transport"], "A$74.5"]);
  assert.match(p.text(), /每天・已選 3 類/);
  assert.doesNotMatch(listed(p).join(), /雜物/);

  click(catBtn(p, "food"));                                     // 只取消這一個
  assert.deepEqual([listed(p), picked(p), bigOf(p).textContent], [["🍼 尿布", "🚗 公車"], ["kids", "transport"], "A$34.5"]);
  click(catBtn(p, "kids")); click(catBtn(p, "transport"));      // 一個都沒選＝全部
  assert.deepEqual([listed(p).length, picked(p), bigOf(p).textContent], [6, [""], "A$75.5"]);
  assert.equal(p.calls.length, asked);
});

test("月報複選：點「全部」一次清掉；沒選時點「全部」不變；選到的有打勾樣式", async () => {
  const p = await openReport(() => MULTI);
  click(catBtn(p, "food")); click(catBtn(p, "kids")); click(catBtn(p, ""));
  assert.deepEqual([listed(p).length, picked(p), bigOf(p).textContent], [6, [""], "A$75.5"]);
  click(catBtn(p, ""));
  assert.deepEqual([listed(p).length, picked(p)], [6, [""]]);
  assert.equal(catBtn(p, "food").children[0].textContent, "✓");
  assert.match(appHtml(makeEnv()), /\.legend button\[aria-pressed=true\] i\{background:var\(--dot\);color:#fff\}/);
});

test("月報複選：換到只有其中一類的幣別，總額只算有的，另一類仍列出來且可以取消", async () => {
  const p = await openReport(() => MULTI);
  click(catBtn(p, "food")); click(catBtn(p, "kids"));
  click(byText(p, "台幣 NT$100"));
  assert.deepEqual([bigOf(p).textContent, picked(p)], ["NT$100", ["food", "kids"]]);
  assert.match(catBtn(p, "kids").textContent, /NT\$0$/);
  assert.match(summary(p), /另有 A\$70/);
  click(catBtn(p, "kids"));
  assert.deepEqual(picked(p), ["food"]);
});
