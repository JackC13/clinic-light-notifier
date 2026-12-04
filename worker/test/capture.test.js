// 英文店名（規則）、AI 後援的預先過濾與整個 webhook 流程（AI、LINE 都是假的，D1 用 node:sqlite）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseCommand } from "../src/commands.js";
import { buildSystemPrompt } from "../src/ai.js";
import { looksLikeNote, parseCapture, captureOptions } from "../src/capture.js";
import worker from "../src/index.js";

const notes = (t) => parseCommand(t)?.entries?.map((e) => `${e.category}:${e.text}`);

test("notes: 英文店名 + 買", () => {
  for (const t of ["warehouse買 buzzy bee", "到warehouse買 buzzy bee", "warehouse 買 buzzy bee", "去 warehouse買buzzy bee"]) {
    assert.deepEqual(notes(t), ["buy:buzzy bee（warehouse）"], t);
  }
  assert.deepEqual(notes("到 Chemist Warehouse 買 buzzy bee"), ["buy:buzzy bee（Chemist Warehouse）"]);
  assert.deepEqual(notes("記得到warehouse買 buzzy bee"), ["buy:buzzy bee（warehouse）"]);
  assert.deepEqual(notes("Costco買衛生紙"), ["buy:衛生紙（Costco）"]);
  assert.deepEqual(notes("去全聯買牛奶"), ["buy:牛奶（全聯）"]);
  assert.deepEqual(notes("買 buzzy bee"), ["buy:buzzy bee"]);
  for (const t of ["我昨天到warehouse買了東西", "到warehouse買了東西", "warehouse買的很便宜", "warehouse買 buzzy bee 嗎",
    "we買牛奶", "I 買牛奶", "they should買牛奶", "我們公司附近那間超級市場買牛奶"]) {
    assert.equal(parseCommand(t), null, t);
  }
});

test("capture: 預先過濾", () => {
  for (const t of ["出國 耳機記得充電", "哥的奶瓶要記得", "哥的奶瓶記得帶", "耳機記得充電", "warehouse買 buzzy bee", "到warehouse買 buzzy bee",
    "明天要繳電費", "衛生紙沒了", "幫我記一下要買蛋", "尿布快用完了", "週末記得訂蛋糕"]) {
    assert.equal(looksLikeNote(t), true, t);
  }
  for (const t of ["哈哈好好笑", "晚安", "好的", "今天天氣真好", "要不要吃飯", "你要買什麼", "有人要買嗎", "耳機充電了嗎？",
    "我昨天到warehouse買了東西", "電費已經繳了", "剛剛買麵", "我買了晚餐", "看這個 https://example.com/要買",
    "要".repeat(61)]) {
    assert.equal(looksLikeNote(t), false, t);
  }
});

test("capture: 解析 AI 輸出", () => {
  assert.deepEqual(parseCapture('```json\n{"record":true,"at":"","notes":[{"category":"buy","title":"蛋","store":"全聯"}]}\n```'),
    { entries: [{ category: "buy", text: "蛋（全聯）" }] });
  assert.equal(parseCapture('{"record":true,"at":"2026-12-05 08:00","notes":[{"category":"x","title":"電費"}]}').entries[0].category, "other");
  assert.ok(parseCapture('{"record":true,"at":"2026-12-05 08:00","notes":[{"title":"電費"}]}').remindAt);
  for (const raw of ['{"record":false}', '{"record":"true","notes":[{"title":"x"}]}', '{"record":true,"notes":[]}',
    '{"record":true,"notes":[{"title":" "}]}', "好的", ""]) {
    assert.equal(parseCapture(raw), null, raw);
  }
});

test("capture: 只用免費的 Gemini，付費的 Claude 要明確同意", () => {
  assert.equal(captureOptions({}), null);
  assert.equal(captureOptions({ ANTHROPIC_API_KEY: "a" }), null);
  assert.equal(captureOptions({ ANTHROPIC_API_KEY: "a", AI_CAPTURE: "claude" }).provider, "claude");
  assert.equal(captureOptions({ ANTHROPIC_API_KEY: "a", GEMINI_API_KEY: "g" }).provider, "gemini");
  assert.equal(captureOptions({ GEMINI_API_KEY: "g" }).model, "gemini-flash-lite-latest");
  assert.equal(captureOptions({ GEMINI_API_KEY: "g", AI_CAPTURE: "off" }), null);
});

test("ai: 只有一對一放寬記事條件", () => {
  const p = (direct) => buildSystemPrompt({ nowText: "", notes: "", reminders: "", trackings: "", direct });
  assert.match(p(true), /就算是要你記下/);
  assert.match(p(false), /只在使用者明確要你記下/);
});

// ── 整個流程 ──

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

/** 傳一句話給 webhook；ai 是假 AI（回傳字串，或丟錯）。回傳機器人的回覆與 AI 呼叫紀錄 */
async function send(t, env, text, { type = "group", ai = () => '{"record":false}' } = {}) {
  const replies = [], calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.includes("generativelanguage")) {
      const body = JSON.parse(init.body);
      calls.push({ url: u, system: body.systemInstruction.parts[0].text });
      const out = ai(body.systemInstruction.parts[0].text);
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: out }] } }] }));
    }
    if (u.endsWith("/message/reply")) replies.push(...JSON.parse(init.body).messages);
    return new Response(JSON.stringify({ displayName: "媽媽" }));
  });
  t.mock.method(console, "error", () => {});
  const source = type === "user" ? { type, userId: "C1" } : { type, groupId: "C1", userId: "U1" };
  const body = JSON.stringify({ events: [{ type: "message", replyToken: "r", source, message: { type: "text", text } }] });
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", {
    method: "POST", body, headers: { "x-line-signature": createHmac("sha256", "s").update(body).digest("base64") },
  }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  t.mock.restoreAll();
  return { replies, calls };
}

const makeEnv = (o = {}) => ({ LINE_CHANNEL_SECRET: "s", ALLOWED_CHAT_IDS: "C1", GEMINI_API_KEY: "g", DB: d1(), ...o });
const stored = (env) => env.DB.raw.prepare("SELECT category, text FROM notes ORDER BY id").all().map((n) => `${n.category}:${n.text}`);
const yes = () => '{"record":true,"at":"","notes":[{"category":"other","title":"哥的奶瓶","store":""}]}';

test("webhook: 群組由 AI 記下，回覆確認與刪除方法", async (t) => {
  const env = makeEnv();
  const { replies, calls } = await send(t, env, "哥的奶瓶要記得", { ai: yes });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /gemini-flash-lite-latest/);
  assert.deepEqual(stored(env), ["other:哥的奶瓶"]);
  assert.equal(replies[0].text, "🤖 已記下 📌 其他：#1 哥的奶瓶\n記錯了按「撤銷」，或輸入：刪除 1");
  assert.equal(replies[0].quickReply.items[0].action.label, "↩️ 撤銷");
  await send(t, env, "刪除 1");
  assert.deepEqual(stored(env), []);
});

test("webhook: 規則認得的、閒聊都不呼叫 AI", async (t) => {
  const env = makeEnv();
  const a = await send(t, env, "warehouse買 buzzy bee");
  assert.equal(a.calls.length, 0);
  assert.match(a.replies[0].text, /^已記下 🛒 買：#1 buzzy bee（warehouse）$/);
  for (const text of ["哈哈好好笑", "我昨天到warehouse買了東西", "要不要吃飯"]) {
    const r = await send(t, env, text);
    assert.deepEqual([r.calls.length, r.replies.length], [0, 0], text);
  }
});

test("webhook: 群組裡 AI 說不記、壞掉、超過上限都安靜", async (t) => {
  const env = makeEnv({ AI_CAPTURE_DAILY_LIMIT: "2" });
  const no = await send(t, env, "我要去洗澡");
  assert.deepEqual([no.calls.length, no.replies.length], [1, 0]);
  const broken = await send(t, env, "衛生紙沒了", { ai: () => { throw new Error("429"); } });
  assert.equal(broken.replies.length, 0);
  const over = await send(t, env, "衛生紙沒了", { ai: yes });
  assert.deepEqual([over.calls.length, over.replies.length], [0, 0]);
  assert.deepEqual(stored(env), []);
});

test("webhook: 沒授權的群組不會送去 AI", async (t) => {
  for (const ALLOWED_CHAT_IDS of ["", "Cother"]) {
    const r = await send(t, makeEnv({ ALLOWED_CHAT_IDS }), "衛生紙沒了", { ai: yes });
    assert.deepEqual([r.calls.length, r.replies.length], [0, 0]);
  }
});

test("webhook: 一對一先判斷，不記就照舊交給小弟", async (t) => {
  const env = makeEnv();
  const hit = await send(t, env, "哥的奶瓶要記得", { type: "user", ai: yes });
  assert.equal(hit.calls.length, 1);
  assert.match(hit.replies[0].text, /^🤖 已記下/);
  const miss = await send(t, env, "我要去洗澡", {
    type: "user", ai: (system) => (system.includes("分類器") ? '{"record":false}' : '{"reply":"去吧","actions":[]}'),
  });
  assert.equal(miss.calls.length, 2);
  assert.equal(miss.replies[0].text, "🤖 去吧");
});
