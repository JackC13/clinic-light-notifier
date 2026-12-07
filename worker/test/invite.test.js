// 邀請碼加入、授權管理、受邀聊天室的限制（LINE、AI 都是假的，D1 用 node:sqlite）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker, { tick } from "../src/index.js";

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

const FAMILY = "Cfamily", GUEST = "Cguest123456";
const makeEnv = (o = {}) => ({
  LINE_CHANNEL_SECRET: "s", ALLOWED_CHAT_IDS: FAMILY, INVITE_CODE: "Open-Sesame", GEMINI_API_KEY: "g", DB: d1(), ...o,
});

function mockFetch(t, ai = () => '{"reply":"好","actions":[]}') {
  const seen = { replies: [], pushes: [], ai: 0 };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.includes("generativelanguage")) {
      seen.ai++;
      const system = JSON.parse(init.body).systemInstruction.parts[0].text;
      const out = system.includes("分類器") ? '{"record":false}' : ai();
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: out }] } }] }));
    }
    if (u.endsWith("/message/reply")) seen.replies.push(...JSON.parse(init.body).messages);
    if (u.endsWith("/message/push")) seen.pushes.push(JSON.parse(init.body).to);
    if (u.endsWith("/summary")) return new Response(JSON.stringify({ groupName: "王家" }));
    return new Response(JSON.stringify({ displayName: "阿明" }));
  });
  t.mock.method(console, "error", () => {});
  return seen;
}

/** 傳一個事件給 webhook，回傳回覆文字與 AI 呼叫次數 */
async function send(t, env, text, { chat = GUEST, ai, postback } = {}) {
  const seen = mockFetch(t, ai);
  const source = chat.startsWith("U") ? { type: "user", userId: chat } : { type: "group", groupId: chat, userId: "U1" };
  const event = postback
    ? { type: "postback", replyToken: "r", source, postback: { data: JSON.stringify(postback) } }
    : { type: "message", replyToken: "r", source, message: { type: "text", text } };
  const body = JSON.stringify({ events: [event] });
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", {
    method: "POST", body, headers: { "x-line-signature": createHmac("sha256", "s").update(body).digest("base64") },
  }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  t.mock.restoreAll();
  return { text: seen.replies.map((m) => m.text ?? m.altText).join("\n"), count: seen.replies.length, ai: seen.ai };
}

const count = (env, table) => env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const join = (t, env, chat = GUEST) => send(t, env, "加入 open-sesame", { chat });

test("invite: 正確的碼（群組、一對一，不分大小寫）加入並可使用", async (t) => {
  const env = makeEnv();
  const a = await send(t, env, "  邀請碼　OPEN-SESAME ");
  assert.match(a.text, /歡迎[\s\S]*說明[\s\S]*20 次/);
  assert.deepEqual({ ...env.DB.raw.prepare("SELECT chat_id, added_by, label FROM invited_chats").get() },
    { chat_id: GUEST, added_by: "U1", label: "王家" });
  assert.match((await send(t, env, "記 買 牛奶")).text, /牛奶/);
  assert.match((await join(t, env, "Uguest")).text, /歡迎/);
  const again = await join(t, env, "Uguest");
  assert.match(again.text, /已經可以使用/);
  assert.equal(again.ai, 0);
  assert.equal(count(env, "invited_chats"), 2);
});

test("invite: 錯的碼最多回 5 次，之後安靜，正確的碼也不收；別的聊天室不受影響", async (t) => {
  const env = makeEnv();
  for (let i = 0; i < 5; i++) assert.equal((await send(t, env, `加入 guess${i}`)).text, "❌ 邀請碼不對");
  assert.equal((await send(t, env, "加入 guess5")).count, 0);
  assert.equal((await join(t, env)).count, 0);
  assert.equal(count(env, "invited_chats"), 0);
  assert.match((await join(t, env, "Cother")).text, /歡迎/);
  // 隔天重新計算
  env.DB.raw.exec("UPDATE kv SET key = 'invite_fail:old' WHERE key LIKE 'invite_fail:%'");
  assert.match((await join(t, env)).text, /歡迎/);
});

test("invite: 沒授權的聊天室其他訊息完全安靜、不送 AI", async (t) => {
  const env = makeEnv();
  for (const chat of [GUEST, "Ustranger"]) {
    for (const text of ["說明", "小弟 你好", "衛生紙沒了", "記 買 牛奶", "授權列表", "移除授權 1", "我想加入 open-sesame", "加入open-sesame"]) {
      const r = await send(t, env, text, { chat });
      assert.deepEqual([r.count, r.ai], [0, 0], `${chat} ${text}`);
    }
    assert.equal((await send(t, env, "", { chat, postback: { a: "hint", k: "ai" } })).count, 0);
  }
  assert.equal(count(env, "notes"), 0);
});

test("invite: 沒設 INVITE_CODE 就關閉；沒設 ALLOWED_CHAT_IDS 照舊回聊天室 ID", async (t) => {
  assert.equal((await join(t, makeEnv({ INVITE_CODE: undefined }))).count, 0);
  const env = makeEnv({ ALLOWED_CHAT_IDS: "" });
  assert.equal((await join(t, env)).count, 0);
  assert.match((await send(t, env, "說明")).text, new RegExp(GUEST));
  assert.equal(count(env, "invited_chats"), 0);
});

test("admin: 只有管理者本人能列出、移除授權（受邀聊天室裡也不行）", async (t) => {
  const env = makeEnv({ ADMIN_USER_ID: "U1" });
  assert.match((await send(t, env, "授權列表", { chat: FAMILY })).text, /沒有受邀/);
  await join(t, env);
  for (const text of ["授權列表", "移除授權 1"]) assert.match((await send(t, env, text)).text, /只有管理者/);
  assert.equal(count(env, "invited_chats"), 1);
  env.ADMIN_USER_ID = "Uboss";      // 家人聊天室裡的其他人
  for (const text of ["授權列表", "移除授權 1"]) assert.match((await send(t, env, text, { chat: FAMILY })).text, /只有管理者本人/);
  assert.equal(count(env, "invited_chats"), 1);
  env.ADMIN_USER_ID = "U1";

  assert.match((await send(t, env, "授權列表", { chat: FAMILY })).text, /#1 群組「王家」 …123456｜/);
  assert.match((await send(t, env, "移除授權 9", { chat: FAMILY })).text, /找不到/);
  env.DB.raw.prepare("INSERT INTO reminders (chat_id, text, due_at, created_at) VALUES (?, 'x', 1, 1)").run(GUEST);
  assert.match((await send(t, env, "移除授權1", { chat: FAMILY })).text, /已移除授權 #1[\s\S]*INVITE_CODE/);
  assert.equal(count(env, "reminders"), 0);
  assert.equal((await send(t, env, "說明")).count, 0);
});

test("invited: AI 每日上限較低，口語判斷算在自己的額度；家人不變", async (t) => {
  const env = makeEnv({ INVITED_AI_DAILY_LIMIT: "2" });
  await join(t, env);
  assert.equal((await send(t, env, "衛生紙沒了")).ai, 1);       // 口語判斷
  assert.equal((await send(t, env, "小弟 你好")).ai, 1);
  const over = await send(t, env, "小弟 你好");
  assert.equal(over.ai, 0);
  assert.match(over.text, /受邀聊天室每天 2 次/);
  assert.equal((await send(t, env, "衛生紙沒了")).ai, 0);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'ai_capture:%'").get().n, 0);
  assert.equal((await send(t, env, "小弟 你好", { chat: FAMILY })).ai, 1);
});

test("invited: 一對一口語判斷後交給小弟，只算一次", async (t) => {
  const env = makeEnv({ INVITED_AI_DAILY_LIMIT: "1" });
  await join(t, env, "Uguest");
  const r = await send(t, env, "我要去洗澡", { chat: "Uguest" });
  assert.deepEqual([r.ai, r.text], [2, "🤖 好"]);
  assert.equal(env.DB.raw.prepare("SELECT value FROM kv WHERE key LIKE 'ai_count:%'").get().value, "1");
});

test("invited: 看診追蹤、定時提醒會婉拒；記事照記但不設提醒", async (t) => {
  const env = makeEnv();
  await join(t, env);
  for (const text of ["追蹤", "追蹤 25 王小明", "提醒 明天 8點 帶傘"]) {
    assert.match((await send(t, env, text)).text, /^🙏 受邀聊天室暫時不提供/, text);
  }
  assert.match((await send(t, env, "", { postback: { a: "s", h: "CH", p: 1, s: "1", n: 3 } })).text, /^🙏/);
  assert.match((await send(t, env, "明天帶月餅")).text, /月餅[\s\S]*🙏/);
  const ai = () => JSON.stringify({ reply: "好", actions: [
    { type: "note", category: "buy", text: "蛋", at: "2099-01-01 08:00" },
    { type: "remind", text: "繳費", at: "2099-01-01 08:00" },
  ] });
  const r = await send(t, env, "小弟 幫我記", { ai });
  assert.equal(r.text.match(/🙏/g).length, 1);
  assert.deepEqual([count(env, "notes"), count(env, "reminders"), count(env, "trackings")], [2, 0, 0]);
  assert.match((await send(t, env, "說明")).text, /^🙏/);
  assert.doesNotMatch((await send(t, env, "說明", { chat: FAMILY })).text, /🙏/);
  assert.match((await send(t, env, "提醒 明天 8點 帶傘", { chat: FAMILY })).text, /^⏰ 好的/);
});

test("invited: INVITED_PUSH=on 開放提醒", async (t) => {
  const env = makeEnv({ INVITED_PUSH: "on" });
  await join(t, env);
  assert.match((await send(t, env, "提醒 明天 8點 帶傘")).text, /^⏰ 好的/);
  assert.equal(count(env, "reminders"), 1);
});

test("invited: 排程只推播給家人；開了 INVITED_PUSH 才推受邀聊天室", async (t) => {
  for (const [INVITED_PUSH, expected] of [["off", [FAMILY]], ["on", [FAMILY, GUEST]]]) {
    const env = makeEnv({ INVITED_PUSH });
    await join(t, env);
    for (const chat of [FAMILY, GUEST]) {
      env.DB.raw.prepare("INSERT INTO reminders (chat_id, text, due_at, created_at) VALUES (?, 'x', 1, 1)").run(chat);
    }
    const seen = mockFetch(t);
    await tick(env, Date.now());
    t.mock.restoreAll();
    assert.deepEqual(seen.pushes.sort(), expected.sort());
  }
});
