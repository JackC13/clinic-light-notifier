// 回報：「回報 xxx」、自動錯誤回報、去重、兩種送達、沒設 secret 就跳過、webhook 壞了不影響回覆
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker, { tick } from "../src/index.js";
import { parseCommand } from "../src/commands.js";
import { sendReport, maskChat, scrub } from "../src/report.js";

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

const FAMILY = "Cfamily1234567890";
const HOOK = "https://orca.example/hook/SECRET123";
const NOW = 1_800_000_000_000;
const makeEnv = (extra = {}) => ({ LINE_CHANNEL_SECRET: "s", ALLOWED_CHAT_IDS: FAMILY, DB: d1(), ...extra });
const BOTH = { ADMIN_USER_ID: "Uadmin", ORCA_REPORT_WEBHOOK: HOOK };

function mock(t, { push = 200, hook = "ok" } = {}) {
  const seen = { adminPushes: [], chatPushes: [], hooks: [], replies: [], errors: [] };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u === HOOK) {
      seen.hooks.push(JSON.parse(init.body));
      if (hook === "throw") throw new Error(`boom ${HOOK}`);
      return new Response("", { status: hook === "ok" ? 200 : 500 });
    }
    if (u.endsWith("/message/push")) {
      const b = JSON.parse(init.body);
      (b.to === "Uadmin" ? seen.adminPushes : seen.chatPushes).push(b);
      return new Response(push === 200 ? "{}" : "fail", { status: push });
    }
    if (u.endsWith("/message/reply")) { seen.replies.push(...JSON.parse(init.body).messages); return new Response("{}"); }
    return new Response(JSON.stringify({ displayName: "阿明" }));
  });
  t.mock.method(console, "error", (...a) => seen.errors.push(a.join(" ")));
  return seen;
}

async function say(env, text, { chat = FAMILY, type = "group" } = {}) {
  const src = type === "group" ? { type, groupId: chat, userId: "U1" } : { type, userId: chat };
  const body = JSON.stringify({ events: [{ type: "message", replyToken: "r", source: src, message: { type: "text", text } }] });
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", { method: "POST", body,
    headers: { "x-line-signature": createHmac("sha256", "s").update(body).digest("base64") } }), env, { waitUntil: (p) => pending.push(p) });
  // waitUntil 裡面還會再加 waitUntil：一直等到沒有新的為止
  for (let n = 0; n < pending.length; n++) await pending[n];
}

test("解析：回報／回報列表", () => {
  assert.deepEqual(parseCommand("回報 提醒沒有響"), { cmd: "report", text: "提醒沒有響" });
  assert.deepEqual(parseCommand("回報列表"), { cmd: "reportList" });
  assert.equal(parseCommand("回報").cmd, "usage");
});

test("回報：存起來、兩種送達、回覆謝謝、不送 AI", async (t) => {
  const env = makeEnv({ ...BOTH, GEMINI_API_KEY: "g" });
  const seen = mock(t);
  env.DB.raw.prepare("INSERT INTO history (chat_id, kind, action, text, user_name, created_at) VALUES (?, 'note', 'add', '牛奶', '媽媽', ?)").run(FAMILY, NOW);
  await say(env, "回報 提醒沒有響");
  assert.equal(seen.replies[0].text, "👍 已轉給 Jack，謝謝！");
  const row = env.DB.raw.prepare("SELECT * FROM reports").get();
  assert.equal(row.kind, "user");
  assert.equal(row.message, "提醒沒有響");
  assert.equal(row.sender, "阿明");
  assert.equal(row.chat, maskChat(FAMILY));
  assert.ok(!row.chat.includes("family123"));
  assert.match(row.recent, /牛奶/);
  assert.equal(seen.adminPushes.length, 1);
  assert.match(seen.adminPushes[0].messages[0].text, /⚠️ 小幫手回報[\s\S]*user[\s\S]*提醒沒有響/);
  assert.equal(seen.chatPushes.length, 0, "絕不推到家人群組");
  assert.equal(seen.hooks.length, 1);
  const h = seen.hooks[0];
  assert.deepEqual(Object.keys(h).sort(), ["chat", "kind", "message", "recent", "sender", "time", "version"]);
  assert.equal(h.kind, "user");
  assert.match(h.recent, /牛奶/);
});

test("回報：每個聊天室每天最多 5 則", async (t) => {
  const env = makeEnv(BOTH);
  const seen = mock(t);
  for (let i = 1; i <= 6; i++) await say(env, `回報 問題${i}`);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) n FROM reports").get().n, 5);
  assert.match(seen.replies[5].text, /今天已經回報 5 則/);
  assert.equal(seen.adminPushes.length, 5);
});

test("沒設 ADMIN_USER_ID／ORCA_REPORT_WEBHOOK：略過送達，但仍存檔並回覆", async (t) => {
  const env = makeEnv();
  const seen = mock(t);
  await say(env, "回報 壞了");
  assert.equal(seen.replies[0].text, "👍 已轉給 Jack，謝謝！");
  assert.equal(seen.adminPushes.length + seen.hooks.length, 0);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) n FROM reports").get().n, 1);
});

test("只設其中一個：只走那一個", async (t) => {
  const env = makeEnv({ ADMIN_USER_ID: "Uadmin" });
  const seen = mock(t);
  await sendReport(env, "ai", "x", { now: NOW });
  assert.equal(seen.adminPushes.length, 1);
  assert.equal(seen.hooks.length, 0);
});

test("webhook 失敗（丟例外／HTTP 500）：不影響回覆，日誌不含網址", async (t) => {
  for (const hook of ["throw", "500"]) {
    const env = makeEnv(BOTH);
    const seen = mock(t, { hook });
    await say(env, "回報 測試");
    assert.equal(seen.replies[0].text, "👍 已轉給 Jack，謝謝！");
    assert.equal(seen.adminPushes.length, 1);
    assert.ok(seen.errors.some((e) => /webhook/.test(e)));
    assert.ok(!seen.errors.join("\n").includes("SECRET123"));
    t.mock.restoreAll();
  }
});

test("自動回報：同種錯誤一小時內只報一次，過了一小時再報", async (t) => {
  const env = makeEnv(BOTH);
  const seen = mock(t);
  assert.equal(await sendReport(env, "ai", "Gemini 掛了", { chatId: FAMILY, now: NOW }), "sent");
  assert.equal(await sendReport(env, "ai", "Gemini 掛了", { chatId: FAMILY, now: NOW + 59 * 60_000 }), "deduped");
  assert.equal(await sendReport(env, "ai", "別的錯", { chatId: FAMILY, now: NOW + 60_000 }), "sent");
  assert.equal(await sendReport(env, "voice", "Gemini 掛了", { chatId: FAMILY, now: NOW + 60_000 }), "sent");
  assert.equal(await sendReport(env, "ai", "Gemini 掛了", { chatId: FAMILY, now: NOW + 61 * 60_000 }), "sent");
  assert.equal(seen.adminPushes.length, 4);
  assert.equal(seen.hooks.length, 4);
});

test("自動回報：推播被 429 → 回報；網址和金鑰被遮掉", async (t) => {
  const env = makeEnv(BOTH);
  env.DB.raw.prepare("INSERT INTO reminders (chat_id, text, due_at, created_at) VALUES (?, '帶傘', ?, 1)").run(FAMILY, NOW - 1000);
  const seen = mock(t, { push: 429 });
  // 429 也會讓推給管理者的那則失敗，只看群組那一則的回報
  await tick(env, NOW);
  const r = env.DB.raw.prepare("SELECT * FROM reports").get();
  assert.equal(r.kind, "push");
  assert.match(r.message, /429/);
  assert.equal(seen.hooks.length, 1);
  assert.equal(scrub("fail https://a.b/c?key=abc&x=1 Bearer tok"), "fail <url> Bearer <hidden>");
  assert.equal(scrub("k key=abc123 z"), "k key=<hidden> z");
});

test("自動回報：指令例外與 reply 失敗", async (t) => {
  const env = makeEnv(BOTH);
  const seen = mock(t);
  env.DB.raw.exec("DROP TABLE notes");
  await say(env, "記事");
  const kinds = env.DB.raw.prepare("SELECT kind FROM reports").all().map((r) => r.kind);
  assert.ok(kinds.includes("command"));
  assert.ok(seen.hooks.some((h) => h.kind === "command"));
});

test("自動回報：reply 失敗", async (t) => {
  const env = makeEnv(BOTH);
  const seen = mock(t);
  const base = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) =>
    String(url).endsWith("/message/reply") ? new Response("bad", { status: 400 }) : base(url, init));
  await say(env, "說明");
  assert.ok(env.DB.raw.prepare("SELECT kind FROM reports").all().some((r) => r.kind === "reply"));
  assert.ok(seen.hooks.some((h) => h.kind === "reply"));
});

test("自動回報：臺大連續讀不到", async (t) => {
  const env = makeEnv(BOTH, {});
  env.DB.raw.prepare("INSERT INTO trackings (chat_id, url, my_number, hosp, ampm, service_id, fail_count, created_at, next_check_at) VALUES (?, 'u', 9, 'T0', 'AM', 'S1', 2, ?, ?)")
    .run(FAMILY, NOW - 1000, NOW - 1000);
  const seen = mock(t);
  const orig = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("ntuh") || String(url).includes("ntuh.gov.tw")) throw new Error("連線逾時");
    return orig(url, init);
  });
  await tick(env, NOW);
  assert.ok(env.DB.raw.prepare("SELECT kind FROM reports").all().some((r) => r.kind === "ntuh"));
});

test("回報列表：只有管理者看得到最近 10 則，受邀聊天室不行", async (t) => {
  const env = makeEnv({ ADMIN_USER_ID: "U1" });
  mock(t);
  for (let i = 1; i <= 12; i++) env.DB.raw.prepare("INSERT INTO reports (kind, message, created_at) VALUES ('user', ?, ?)").run(`問題${i}`, NOW + i);
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_at) VALUES ('Cguest', 1)").run();
  const seen = mock(t);
  await say(env, "回報列表");
  const text = seen.replies.at(-1).text;
  assert.match(text, /最近 10 則/);
  assert.match(text, /問題12/);
  assert.doesNotMatch(text, /問題2\n|問題1\n/);
  await say(env, "回報列表", { chat: "Cguest" });
  assert.match(seen.replies.at(-1).text, /只有管理者/);
  env.ADMIN_USER_ID = "Uboss";
  await say(env, "回報列表");
  assert.match(seen.replies.at(-1).text, /只有管理者本人/);
});
