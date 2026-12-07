// 家人試用模擬找到的 bug（B1～B10）的回歸測試（LINE、AI 都是假的，D1 用 node:sqlite）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker, { tick } from "../src/index.js";
import { parseCommand } from "../src/commands.js";
import { parseWhen } from "../src/when.js";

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

const FAMILY = "Cfamily";
const NOW = Date.parse("2026-12-07T11:00:00Z");     // 台北 12/7（一）19:00
const makeEnv = (o = {}) => ({ LINE_CHANNEL_SECRET: "s", ALLOWED_CHAT_IDS: FAMILY, GEMINI_API_KEY: "g", DB: d1(), ...o });
const cmd = (t) => parseCommand(t, NOW);

/** ai：Gemini 一般回答（分類器一律回 record:false）；voice：語音聽寫結果 */
async function send(t, env, ev, { ai = '{"reply":"好","actions":[]}', voice = "", user = "U1", now = NOW } = {}) {
  const seen = { replies: [], gemini: 0 };
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.includes("generativelanguage")) {
      seen.gemini++;
      const body = JSON.parse(init.body);
      const out = body.systemInstruction?.parts?.[0]?.text?.includes("分類器") ? '{"record":false}'
        : body.systemInstruction ? ai : voice;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: out }] } }] }));
    }
    if (u.endsWith("/message/reply")) seen.replies.push(...JSON.parse(init.body).messages);
    if (u.includes("/content")) return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "audio/m4a" } });
    return new Response(JSON.stringify({ displayName: "阿明" }));
  });
  const e = typeof ev === "string" ? { text: ev } : ev;
  const event = { replyToken: "r", source: { type: "group", groupId: FAMILY, userId: user }, webhookEventId: e.eventId };
  if (e.postback) Object.assign(event, { type: "postback", postback: { data: JSON.stringify(e.postback) } });
  else if (e.audio) Object.assign(event, { type: "message", message: { type: "audio", id: "9", duration: 3000 } });
  else Object.assign(event, { type: "message", message: { type: "text", text: e.text } });
  const body = JSON.stringify({ events: [event] });
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", { method: "POST", body, headers: { "x-line-signature": createHmac("sha256", "s").update(body).digest("base64") } }),
    env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  t.mock.restoreAll();
  const items = seen.replies.flatMap((m) => m.quickReply?.items ?? []);
  return { text: seen.replies.map((m) => m.text ?? m.altText).join("\n"), msgs: seen.replies, gemini: seen.gemini, items };
}
const rows = (env, sql, ...a) => env.DB.raw.prepare(sql).all(...a).map((r) => ({ ...r }));
const button = (r, re) => r.items.find((i) => re.test(i.action.label));

// ── B1：舊按鈕不能動到別的項目 ──

test("B1: 舊的「完成 #2」按鈕在編號被別的項目用掉後，不會完成到新項目", async (t) => {
  const env = makeEnv();
  await send(t, env, "買牛奶");
  const two = await send(t, env, "買吐司");
  const oldBtn = button(two, /完成 #2/);
  assert.equal(oldBtn.action.type, "postback");
  assert.match((await send(t, env, "完成 2")).text, /完成：吐司/);     // 編號 2 釋出
  await send(t, env, "買豆腐");                                          // 新的 #2
  assert.deepEqual(rows(env, "SELECT num, text FROM notes ORDER BY num").map((r) => [r.num, r.text]), [[1, "牛奶"], [2, "豆腐"]]);
  const r = await send(t, env, { postback: JSON.parse(oldBtn.action.data) });
  assert.match(r.text, /已經完成或刪除/);
  assert.equal(rows(env, "SELECT * FROM notes").length, 2);
  // 手打「完成 2」照舊作用在現在的 #2
  assert.match((await send(t, env, "完成 2")).text, /完成：豆腐/);
});

test("B1: 按鈕還對的時候照常完成；取消提醒按鈕同樣帶 id，且不能動到別的聊天室", async (t) => {
  const env = makeEnv();
  const a = await send(t, env, "買牛奶");
  assert.match((await send(t, env, { postback: JSON.parse(button(a, /完成 #1/).action.data) })).text, /完成：牛奶/);
  const r = await send(t, env, "提醒 明天 9點 倒垃圾");
  const cancel = button(r, /取消這個提醒/);
  assert.equal(cancel.action.type, "postback");
  const payload = JSON.parse(cancel.action.data);
  assert.match((await send(t, env, { postback: payload })).text, /已取消提醒/);
  assert.match((await send(t, env, { postback: payload })).text, /已經取消或發出/);
  env.DB.raw.prepare("INSERT INTO reminders (chat_id, num, text, due_at, created_at) VALUES ('Cother', 1, 'x', 1, 1)").run();
  const otherId = rows(env, "SELECT id FROM reminders")[0].id;
  assert.match((await send(t, env, { postback: { a: "rcancel", id: otherId } })).text, /已經取消或發出/);
  assert.equal(rows(env, "SELECT * FROM reminders").length, 1);
});

// ── B2：AI 的提醒動作失敗要說 ──

test("B2: AI 給了已過去／看不懂的時間，回覆明說沒有設提醒", async (t) => {
  const env = makeEnv();
  const past = await send(t, env, "小弟 提醒我三點吃藥", { ai: JSON.stringify({ reply: "好的", actions: [{ type: "remind", text: "吃藥", at: "2026-12-07 15:00" }] }) });
  assert.match(past.text, /已經過了，沒有設「吃藥」的提醒/);
  const bad = await send(t, env, "小弟 提醒我吃藥", { ai: JSON.stringify({ reply: "好的", actions: [{ type: "remind", text: "吃藥", at: "晚點" }] }) });
  assert.match(bad.text, /看不懂提醒時間，沒有設「吃藥」/);
  const note = await send(t, env, "小弟 幫我記回診", { ai: JSON.stringify({ reply: "好", actions: [{ type: "note", category: "todo", text: "回診", at: "bad" }, { type: "note", category: "todo", text: "繳費", at: "2026-12-07 08:00" }] }) });
  assert.match(note.text, /回診.*\n⚠️ 看不懂提醒時間「bad」，沒有設提醒/);
  assert.match(note.text, /繳費.*\n⚠️ .*已經過了，沒有設提醒/);
  assert.equal(rows(env, "SELECT * FROM reminders").length, 0);
  assert.equal(rows(env, "SELECT * FROM notes").length, 2);
  const plain = await send(t, env, "小弟 幫我記牛奶", { ai: JSON.stringify({ reply: "好", actions: [{ type: "note", category: "buy", text: "牛奶", at: "" }] }) });
  assert.doesNotMatch(plain.text, /⚠️/);
});

// ── B3：提醒的日期說法 ──

const iso = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 16);

test("B3: 月底、下個月N號、週末、明年M月D號", () => {
  const at = (s) => { const w = parseWhen(s, NOW); return w ? [iso(w.at), w.rest] : null; };
  assert.deepEqual(at("月底 繳房租"), ["2026-12-31T08:00", "繳房租"]);
  assert.deepEqual(at("這個月底 繳房租"), ["2026-12-31T08:00", "繳房租"]);
  assert.deepEqual(at("下個月底 繳"), ["2027-01-31T08:00", "繳"]);
  assert.deepEqual(at("下個月5號 繳電費"), ["2027-01-05T08:00", "繳電費"]);
  assert.deepEqual(at("下月五號 繳電費"), ["2027-01-05T08:00", "繳電費"]);
  assert.deepEqual(at("週末 洗車"), ["2026-12-12T08:00", "洗車"]);
  assert.deepEqual(at("下週末 洗車"), ["2026-12-19T08:00", "洗車"]);
  assert.deepEqual(at("明年1月1號 拜年"), ["2027-01-01T08:00", "拜年"]);
  assert.deepEqual(at("明年 3月5日 晚上8點 報稅"), ["2027-03-05T20:00", "報稅"]);
  assert.equal(at("明年2/30 x"), null);
  assert.equal(iso(parseWhen("下個月31號 x", NOW).at), "2027-01-31T08:00");
  assert.equal(parseWhen("下個月31號 x", Date.parse("2027-01-07T01:00:00Z")), null);   // 2 月沒有 31 號
  assert.equal(iso(parseWhen("月底 x", Date.parse("2028-02-10T01:00:00Z")).at), "2028-02-29T08:00");
  assert.equal(iso(parseWhen("週末 x", Date.parse("2026-12-13T01:00:00Z")).at), "2026-12-13T08:00");   // 週日＝今天
});

test("B3: 提醒句型都有明確結果（設好／用法說明），不沉默、不降級成記事", () => {
  for (const [text, at] of [["提醒 月底 繳房租", "2026-12-31T08:00"], ["月底提醒我繳房租", "2026-12-31T08:00"], ["下個月5號提醒我繳電費", "2027-01-05T08:00"],
    ["週末提醒我洗車", "2026-12-12T08:00"], ["明年1月1號提醒我拜年", "2027-01-01T08:00"]]) {
    const c = cmd(text);
    assert.equal(c?.cmd, "remind", text);
    assert.equal(iso(c.at), at, text);
  }
  for (const text of ["每天提醒我吃藥", "每週一提醒我倒垃圾", "提醒 每天 8點 吃藥", "每個月提醒我繳費"]) {
    assert.equal(cmd(text).cmd, "usage", text);
    assert.match(cmd(text).reason, /還不支援.*重複/, text);
  }
  assert.match(cmd("提醒 昨天 繳費").reason, /已經過了，沒有設提醒/);
  assert.equal(cmd("提醒 大家 晚上8點 開會").cmd, "usage");
  assert.equal(cmd("提醒大家記得帶口罩").cmd, "noteAdd");     // 沒有日期的「提醒…」照舊是記事
  assert.equal(cmd("提醒 5").cmd, "usage");
  assert.equal(cmd("明天帶月餅").cmd, "noteAdd");
});

// ── B4：改花費 ──

test("B4: 改花費的「分類／日期／幣別」關鍵字；改名不洗掉分類", async (t) => {
  const c2 = cmd("改花費 2 分類 交通");
  assert.deepEqual([c2.cmd, c2.id, c2.title, c2.category, c2.currency], ["expEdit", 2, null, "transport", undefined]);
  assert.equal(cmd("改花費 1 日期 12/5").day, "2026-12-05");
  assert.equal(cmd("改花費 1 日期 12/5").title, null);
  assert.equal(cmd("改花費 3 AUD").currency, "AUD");
  assert.equal(cmd("改花費 3 AUD").title, null);
  assert.equal(cmd("改花費 3 澳幣").currency, "AUD");
  assert.equal(cmd("改花費 3 幣別 TWD").currency, "TWD");
  assert.equal(cmd("改花費 3 tea").title, "tea");              // 三個英文字不一定是幣別
  assert.equal(cmd("改花費 1 午餐").category, "food");           // 猜得出分類才換

  const env = makeEnv();
  await send(t, env, "花 85 全聯");                              // 日用
  await send(t, env, "改花費 1 阿姨的東西");                      // 猜不出分類 → 保留日用
  assert.equal(rows(env, "SELECT category FROM expenses")[0].category, "daily");
  await send(t, env, "改花費 1 分類 交通");
  assert.deepEqual(rows(env, "SELECT category, title FROM expenses").map((r) => [r.category, r.title]), [["transport", "阿姨的東西"]]);
  await send(t, env, "改花費 1 AUD");
  const r = rows(env, "SELECT currency, title, category FROM expenses")[0];
  assert.deepEqual([r.currency, r.title, r.category], ["AUD", "阿姨的東西", "transport"]);
});

// ── B5 / B6 / B7：花費 ──

test("B5: 聊特價不是記帳", () => {
  for (const t of ["woolworths 牛奶特價 $3", "woolworths 牛奶 特價 3.5", "好市多 衛生紙 優惠 20", "coles 牛奶 sale 4"]) assert.equal(cmd(t), null, t);
  assert.equal(cmd("woolworths 牛奶 3.5").cmd, "expAdd");     // 照舊
  assert.equal(cmd("午餐 85").cmd, "expAdd");
});

test("B6: 「做完 3」不是花費；記事結尾帶金額時提示怎麼記花費", async (t) => {
  assert.equal(cmd("做完 3"), null);
  assert.equal(cmd("完成了 3"), null);
  const env = makeEnv();
  const r = await send(t, env, "買菜 250");
  assert.match(r.text, /已記下.*菜 250/);
  assert.match(r.text, /💡 這是記事。要記花費請打：花 250 菜/);
  assert.doesNotMatch((await send(t, env, "買牛奶")).text, /💡/);
});

test("B7: 花費／記帳 後面只有數字不記一筆", () => {
  for (const t of ["花費 2026", "花費 1", "記帳 85"]) assert.match(cmd(t).reason, /要記花費請寫上名稱/, t);
  assert.equal(cmd("花 85").cmd, "expAdd");
  assert.equal(cmd("花費 85 午餐").cmd, "expAdd");
  assert.equal(cmd("花費 $85").cmd, "expAdd");
  assert.equal(cmd("花費 85元").cmd, "expAdd");
});

// ── B8：閒聊不要記成怪記事 ──

test("B8: 沒有東西的句子不記；正常的照記", () => {
  for (const t of ["去買菜", "誰要買", "要買", "老師說要帶", "明天學校要帶", "買這個", "這個要買"]) assert.equal(cmd(t), null, t);
  assert.deepEqual(cmd("去costco買衛生紙").entries, [{ category: "buy", text: "衛生紙（costco）" }]);
  assert.deepEqual(cmd("學校要帶濕紙巾").entries, [{ category: "bring", text: "濕紙巾（學校）" }]);
  assert.deepEqual(cmd("明天要帶水壺").entries, [{ category: "bring", text: "水壺" }]);
  assert.deepEqual(cmd("要買米").entries, [{ category: "buy", text: "米" }]);
  assert.deepEqual(cmd("記得帶傘").entries, [{ category: "bring", text: "傘" }]);
  assert.deepEqual(cmd("到全聯買牛奶").entries, [{ category: "buy", text: "牛奶（全聯）" }]);
});

// ── B9：重送去重 ──

test("B9: 同一個 webhookEventId 只處理一次；不同的、沒有 id 的照常；一小時後清掉", async (t) => {
  const env = makeEnv();
  await send(t, env, { text: "買牛奶", eventId: "E1" });
  const again = await send(t, env, { text: "買牛奶", eventId: "E1" });
  assert.equal(again.msgs.length, 0);
  assert.equal(rows(env, "SELECT * FROM notes").length, 1);
  await send(t, env, { text: "買吐司", eventId: "E2" });
  await send(t, env, "買雞蛋");
  await send(t, env, "買雞蛋");
  assert.equal(rows(env, "SELECT * FROM notes").length, 4);
  assert.equal(rows(env, "SELECT * FROM kv WHERE key LIKE 'ev:%'").length, 2);
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  await tick(env, NOW + 2 * 3600_000);
  assert.equal(rows(env, "SELECT * FROM kv WHERE key LIKE 'ev:%'").length, 0);
});

test("B9: 去重寫入失敗時照常處理訊息", async (t) => {
  const env = makeEnv();
  const real = env.DB.prepare;
  env.DB.prepare = (sql) => { if (/INSERT OR IGNORE INTO kv/.test(sql)) throw new Error("D1 壞了"); return real(sql); };
  assert.match((await send(t, env, { text: "買牛奶", eventId: "E1" })).text, /已記下/);
});

// ── B10：群組語音 ──

const aiCount = (env) => rows(env, "SELECT value FROM kv WHERE key LIKE 'ai_count:%'").map((r) => r.value);

test("B10: 群組語音沒叫小弟：丟掉，不扣 AI 次數；叫了才扣一次", async (t) => {
  const env = makeEnv();
  const idle = await send(t, env, { audio: true }, { voice: "今天晚餐吃什麼" });
  assert.equal(idle.msgs.length, 0);
  assert.deepEqual(aiCount(env), []);
  const called = await send(t, env, { audio: true }, { voice: "小弟 明天要帶什麼", ai: '{"reply":"月餅","actions":[]}' });
  assert.match(called.text, /🎤「小弟 明天要帶什麼」[\s\S]*月餅/);
  assert.deepEqual(aiCount(env), ["1"]);
  const done = await send(t, env, { audio: true }, { voice: "小弟 出國的都完成了" });
  assert.ok(done.msgs.length >= 1);
  assert.deepEqual(aiCount(env), ["2"]);
});

test("B10: 額度已滿時群組語音不再聽寫", async (t) => {
  const env = makeEnv({ AI_DAILY_LIMIT: "1" });
  env.DB.raw.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, '1', 1)").run(`ai_count:${FAMILY}:2026-12-07`);
  const r = await send(t, env, { audio: true }, { voice: "小弟 你好" });
  assert.equal(r.gemini, 0);
});

test("N4: 提醒內容裡有「週／周／下個月／月底」不拒絕，照常回問時間", () => {
  for (const t of ["提醒 打給周阿姨", "提醒 週會資料", "提醒 帶 月底報表", "提醒 問房東下個月租金", "提醒阿公明天吃藥",
    "提醒 繳週刊訂閱費", "提醒 買禮拜用的花", "提醒阿公晚上量血壓", "提醒媽媽 3點 接小孩"]) {
    assert.equal(cmd(t)?.cmd, "remindAsk", t);
  }
  // 開頭是日期寫法但看不懂：仍然明說，不降級
  for (const t of ["提醒 下週 繳費", "提醒 2/30 繳費"]) assert.equal(cmd(t)?.cmd, "usage", t);
});
