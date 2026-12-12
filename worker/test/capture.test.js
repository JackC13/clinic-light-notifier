// 英文店名（規則）、AI 後援的預先過濾與整個 webhook 流程（AI、LINE 都是假的，D1 用 node:sqlite）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseCommand, parseBulkDone } from "../src/commands.js";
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
  assert.equal(captureOptions({ GEMINI_API_KEY: "g" }).model, "gemini-3.5-flash-lite");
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
async function send(t, env, text, { type = "group", ai = () => '{"record":false}', postback = null, mention = null } = {}) {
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
  const event = postback
    ? { type: "postback", replyToken: "r", source, postback: { data: postback } }
    : { type: "message", replyToken: "r", source, message: { type: "text", text, ...(mention ? { mention } : {}) } };
  const body = JSON.stringify({ events: [event] });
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
const yes = () => '{"record":true,"at":"","notes":[{"category":"buy","title":"衛生紙","store":""}]}';

test("webhook: 群組由 AI 記下，回覆確認與刪除方法", async (t) => {
  const env = makeEnv();
  const { replies, calls } = await send(t, env, "衛生紙沒了", { ai: yes });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /gemini-3\.5-flash-lite:/);
  assert.deepEqual(stored(env), ["buy:衛生紙"]);
  assert.equal(replies[0].text, "🤖 已記下 🛒 買：#1 衛生紙\n記錯了按「撤銷」，或輸入：刪除 1");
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
  const hit = await send(t, env, "衛生紙沒了", { type: "user", ai: yes });
  assert.equal(hit.calls.length, 1);
  assert.match(hit.replies[0].text, /^🤖 已記下/);
  const miss = await send(t, env, "我要去洗澡", {
    type: "user", ai: (system) => (system.includes("分類器") ? '{"record":false}' : '{"reply":"去吧","actions":[]}'),
  });
  assert.equal(miss.calls.length, 2);
  assert.equal(miss.replies[0].text, "🤖 去吧");
});

// ── 整類完成 ──

const BULK = [
  ["出國的都可以完成了", "trip"], ["出國的都完成了", "trip"], ["出國的都好了", "trip"], ["出國的東西都帶了", "trip"],
  ["出國的都完成了喔！", "trip"], ["出國的，都搞定了", "trip"], ["記事出國的都完成了", "trip"], ["幫我把出國的都完成", "trip"], ["可以把出國的都完成了", "trip"],
  ["買的都買好了", "buy"], ["要買的都買了", "buy"], ["要買的東西都買齊了", "buy"],
  ["帶的都帶了", "bring"], ["要帶的都好了", "bring"], ["做的都做完了", "todo"],
  ["待辦事項都完成了", "todo"], ["其他的都可以刪掉了", "other"],
  ["全部都完成了", null], ["全部完成了", null], ["所有的記事都好了", null], ["記事全部完成了", null],
];

const NOT_BULK = [
  "出國的都完成了嗎", "出國的都完成了？", "出國的都好了沒", "要帶的都帶了沒", "出國的都完成了吧", "出國要帶什麼",
  "出國的都還沒好", "出國的都不用帶了", "出國的都要帶", "買的都可以買了", "出國的朋友都回來了", "出國的照片都好了",
  "昨天出國的東西都帶了", "他買的都好了", "出國的都好了我們走吧", "出國都好了", "全部都好了", "都完成了", "好了",
  "衛生紙都用完了", "作業都做完了", "買了晚餐",
];

test("bulk: 認得整類完成的說法", () => {
  for (const [text, category] of BULK) {
    const cmd = parseCommand(text);
    assert.equal(cmd?.cmd, "noteBulkDone", text);
    assert.equal(cmd.category, category, text);
    assert.equal(looksLikeNote(text), false, text);
  }
  assert.equal(parseBulkDone("出國要買的都買好了").sub, "buy");
  assert.equal(parseBulkDone("出國要帶的都帶了").sub, "bring");
  assert.deepEqual(parseCommand("小弟 出國的都可以完成了"), { cmd: "noteBulkDone", category: "trip", called: true });
});

test("bulk: 問句、閒聊、講別的事不觸發", () => {
  for (const text of NOT_BULK) assert.equal(parseBulkDone(text), null, text);
});

test("bulk: 講做完沒的句子不會交給 AI 記成記事", () => {
  for (const t of ["要帶的都好了沒", "要帶的都好了吧", "要做的都做完了沒", "出國要帶的都準備好了沒", "出國的都要完成了吧", "要帶的全部都帶了啦我跟你說"]) {
    assert.equal(parseBulkDone(t), null, t);
    assert.equal(looksLikeNote(t), false, t);
  }
  assert.equal(looksLikeNote("衛生紙都用完了要買"), true);
});

const seed = (env, list) => list.forEach(([category, text], i) =>
  env.DB.raw.prepare("INSERT INTO notes (chat_id, num, category, text, created_at) VALUES ('C1', (SELECT COALESCE(MAX(num), 0) + 1 FROM notes WHERE chat_id = 'C1'), ?, ?, ?)").run(category, text, i));
const buttons = (msg) => Object.fromEntries(msg.contents.footer.contents.map((b) => [b.action.label, b.action.data]));
const TRIP = [["trip", "護照"], ["trip", "轉接頭"], ["buy", "牛奶"]];

test("webhook: 整類完成先出確認卡，按確定才刪，而且只能按一次", async (t) => {
  const env = makeEnv();
  seed(env, TRIP);
  const ask = await send(t, env, "出國的都可以完成了", { ai: yes });
  assert.equal(ask.calls.length, 0);
  assert.equal(ask.replies[0].altText, "要把 ✈️ 出國 的 2 項都標為完成嗎？");
  assert.equal(ask.replies[0].contents.body.contents[1].text, "#1 護照\n#2 轉接頭");
  assert.equal(stored(env).length, 3);

  seed(env, [["trip", "出卡後才加的"]]);
  const { 確定: data } = buttons(ask.replies[0]);
  assert.ok(data.length <= 300);
  const ok = await send(t, env, null, { postback: data });
  assert.match(ok.replies[0].text, /^✔️ 完成 2 項：護照、轉接頭/);
  assert.deepEqual(stored(env), ["buy:牛奶", "trip:出卡後才加的"]);
  const again = await send(t, env, null, { postback: data });
  assert.match(again.replies[0].text, /用過或過期/);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM history WHERE action = 'done'").get().n, 2);
});

test("webhook: 確認卡按取消、過期、別的群組按都不刪", async (t) => {
  const env = makeEnv({ ALLOWED_CHAT_IDS: "C1,C2" });
  seed(env, TRIP);
  const card = async () => buttons((await send(t, env, "出國的都完成了")).replies[0]);

  const a = await card();
  assert.equal((await send(t, env, null, { postback: a.取消 })).replies[0].text, "好，保留不動。");
  assert.match((await send(t, env, null, { postback: a.確定 })).replies[0].text, /用過或過期/);

  const b = await card();
  env.DB.raw.prepare("UPDATE kv SET updated_at = updated_at - ? WHERE key LIKE 'bulk:%'").run(5 * 60_000 + 1000);
  assert.match((await send(t, env, null, { postback: b.確定 })).replies[0].text, /用過或過期/);

  const c = await card();
  env.DB.raw.prepare("UPDATE kv SET key = replace(key, ':C1:', ':C2:') WHERE key LIKE 'bulk:%'").run();
  assert.match((await send(t, env, null, { postback: c.確定 })).replies[0].text, /用過或過期/);
  assert.equal(stored(env).length, 3);
});

test("webhook: 全部完成 100 筆、空分類、@機器人", async (t) => {
  const env = makeEnv();
  assert.equal((await send(t, env, "出國的都好了")).replies[0].text, "✈️ 出國：目前沒有記事，不用清。");
  seed(env, Array.from({ length: 100 }, (_, i) => ["other", `項目${i}`]));
  const mention = { mentionees: [{ index: 0, length: 4, isSelf: true }] };
  const ask = await send(t, env, "@bot 全部都完成了", { mention });
  assert.equal(ask.calls.length, 0);
  assert.equal(ask.replies[0].altText, "要把 全部記事 的 100 項都標為完成嗎？");
  await send(t, env, null, { postback: buttons(ask.replies[0]).確定 });
  assert.deepEqual(stored(env), []);
});

test("閒聊：買東西的感想、數量評論不記錄（一次買8隻）", () => {
  for (const t of ["一次買8隻", "一次買三個", "一共買8隻", "每次買2包", "總共買5個", "我買了三個", "買太多了吧", "買好多喔", "一口氣買了8隻"]) {
    assert.equal(parseCommand(t), null, t);
    assert.equal(looksLikeNote(t), false, t);
  }
  assert.equal(parseCommand("買8隻"), null);   // 只有數量沒有東西，規則不記（交給 AI 提示判斷）
});

test("待辦：口語記事照樣記（到X買Y、要買Y、記得買Y、買Y）", () => {
  assert.deepEqual(notes("到warehouse買 buzzy bee"), ["buy:buzzy bee（warehouse）"]);
  assert.deepEqual(notes("要買牛奶"), ["buy:牛奶"]);
  assert.deepEqual(notes("記得買牛奶"), ["buy:牛奶"]);
  assert.deepEqual(notes("買牛奶"), ["buy:牛奶"]);
  assert.deepEqual(notes("去全聯買8隻雞腿"), ["buy:8隻雞腿（全聯）"]);
  assert.equal(parseCommand("出國的都可以完成了")?.cmd, "noteBulkDone");
});
