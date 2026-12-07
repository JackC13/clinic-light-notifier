// 推播失敗不能弄丟通知：提醒、追蹤重試；429 額度用完告知；tick 清理失敗不擋；完成上限；提醒 5
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker, { tick } from "../src/index.js";
import { parseCommand } from "../src/commands.js";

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
const makeEnv = () => ({ LINE_CHANNEL_SECRET: "s", ALLOWED_CHAT_IDS: FAMILY, DB: d1() });
const NOW = 1_800_000_000_000;

/** pushStatus：push 回的 HTTP 狀態（陣列＝依序） */
function mockLine(t, pushStatus = 200) {
  const seen = { pushes: [], replies: [] };
  const statuses = [].concat(pushStatus);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.endsWith("/message/push")) {
      seen.pushes.push(JSON.parse(init.body));
      const st = statuses.length > 1 ? statuses.shift() : statuses[0];
      return new Response(st === 200 ? "{}" : "fail", { status: st });
    }
    if (u.endsWith("/message/reply")) { seen.replies.push(...JSON.parse(init.body).messages); return new Response("{}"); }
    if (u.endsWith("/message/quota")) return new Response(JSON.stringify({ type: "limited", value: 200 }));
    if (u.endsWith("/quota/consumption")) return new Response(JSON.stringify({ totalUsage: 200 }));
    return new Response(JSON.stringify({ displayName: "阿明" }));
  });
  seen.errors = [];
  t.mock.method(console, "error", (...a) => seen.errors.push(a.join(" ")));
  return seen;
}

const addReminder = (env, text = "帶傘", due = NOW - 1000) =>
  env.DB.raw.prepare("INSERT INTO reminders (chat_id, text, due_at, created_at) VALUES (?, ?, ?, 1)").run(FAMILY, text, due).lastInsertRowid;
const reminders = (env) => env.DB.raw.prepare("SELECT * FROM reminders").all();
// service_id 空白＝舊版追蹤：一定會產生「已移除」通知，不用打醫院網站
const addTracking = (env) =>
  env.DB.raw.prepare("INSERT INTO trackings (chat_id, url, my_number, created_at, next_check_at) VALUES (?, 'u', 5, ?, ?)").run(FAMILY, NOW - 1000, NOW - 1000);
const trackings = (env) => env.DB.raw.prepare("SELECT * FROM trackings").all();

test("提醒：推播成功才刪", async (t) => {
  const env = makeEnv();
  addReminder(env);
  const seen = mockLine(t);
  await tick(env, NOW);
  assert.equal(seen.pushes.length, 1);
  assert.match(seen.pushes[0].messages[0].text, /帶傘/);
  assert.equal(reminders(env).length, 0);
});

test("提醒：推播失敗不刪，一分鐘後重試，成功後刪掉", async (t) => {
  const env = makeEnv();
  addReminder(env);
  const seen = mockLine(t, [500, 200]);
  await tick(env, NOW);
  const [r] = reminders(env);
  assert.equal(r.due_at, NOW + 60_000);
  assert.ok(seen.errors.some((e) => /推播失敗/.test(e)));
  await tick(env, NOW + 30_000);           // 還沒到重試時間
  assert.equal(seen.pushes.length, 1);
  await tick(env, NOW + 60_000);
  assert.equal(seen.pushes.length, 2);
  assert.equal(reminders(env).length, 0);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) n FROM kv WHERE key LIKE 'remtry:%'").get().n, 0);
});

test("提醒：連續失敗 10 次就放棄並記錄錯誤", async (t) => {
  const env = makeEnv();
  addReminder(env, "繳費");
  const seen = mockLine(t, 500);
  for (let i = 0; i < 10; i++) await tick(env, NOW + i * 60_000);
  assert.equal(seen.pushes.length, 10);
  assert.equal(reminders(env).length, 0);
  assert.ok(seen.errors.some((e) => /放棄.*繳費/.test(e)));
});

test("追蹤：推播失敗時追蹤留著，下一分鐘重試，成功才移除", async (t) => {
  const env = makeEnv();
  addTracking(env);
  const seen = mockLine(t, [503, 200]);
  await tick(env, NOW);
  assert.equal(trackings(env).length, 1);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) n FROM history").get().n, 0);
  await tick(env, NOW + 60_000);
  assert.equal(seen.pushes.length, 2);
  assert.equal(trackings(env).length, 0);
});

test("追蹤：已超過期限很久還推不出去就放棄，不會永遠卡住", async (t) => {
  const env = makeEnv();
  addTracking(env);
  const seen = mockLine(t, 500);
  await tick(env, NOW + 10 * 3_600_000);
  assert.equal(trackings(env).length, 0);
  assert.ok(seen.errors.some((e) => /放棄/.test(e)));
});

test("429：記旗標，下一則回覆提醒一次（提醒仍保留重試）", async (t) => {
  const env = makeEnv();
  addReminder(env);
  mockLine(t, 429);
  await tick(env, NOW);
  assert.equal(reminders(env).length, 1);
  t.mock.restoreAll();

  const send = async (text) => {
    const seen = mockLine(t);
    const body = JSON.stringify({ events: [{ type: "message", replyToken: "r", source: { type: "group", groupId: FAMILY, userId: "U1" }, message: { type: "text", text } }] });
    const pending = [];
    await worker.fetch(new Request("https://x/webhook", { method: "POST", body,
      headers: { "x-line-signature": createHmac("sha256", "s").update(body).digest("base64") } }), env, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    t.mock.restoreAll();
    return seen.replies.map((m) => m.text).join("\n");
  };
  assert.match(await send("提醒列表"), /額度用完了/);
  assert.doesNotMatch(await send("提醒列表"), /額度用完了/);
});

test("額度指令：顯示已用 / 上限", async (t) => {
  assert.deepEqual(parseCommand("額度"), { cmd: "quota" });
  const env = makeEnv();
  const seen = mockLine(t);
  const body = JSON.stringify({ events: [{ type: "message", replyToken: "r", source: { type: "group", groupId: FAMILY, userId: "U1" }, message: { type: "text", text: "額度" } }] });
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", { method: "POST", body,
    headers: { "x-line-signature": createHmac("sha256", "s").update(body).digest("base64") } }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  assert.match(seen.replies[0].text, /200 \/ 200/);
});

test("tick：清理的 DELETE 出錯，提醒照樣推播", async (t) => {
  const env = makeEnv();
  addReminder(env);
  const real = env.DB.prepare;
  env.DB.prepare = (sql) => {
    if (/^DELETE FROM pending/.test(sql) || /bulk:/.test(sql)) throw new Error("D1 壞了");
    return real(sql);
  };
  const seen = mockLine(t);
  await tick(env, NOW);
  assert.equal(seen.pushes.length, 1);
  assert.ok(seen.errors.some((e) => /tick 清理失敗/.test(e)));
});

test("完成：一次最多 20 個編號", () => {
  const ids = Array.from({ length: 150 }, (_, i) => i + 1);
  assert.equal(parseCommand(`完成 ${ids.join(" ")}`).ids.length, 20);
});

test("完成 3 $45 只是完成記事（說明裡不能再說會記花費）", async () => {
  const { HELP } = await import("../src/commands.js");
  assert.deepEqual(parseCommand("完成 3 $45").cmd, "noteDone");
  assert.doesNotMatch(HELP, /完成 3 \$45|順便記花費/);
});

test("提醒 5 是用法提示，不是記事；提醒大家記得帶口罩照舊", () => {
  assert.equal(parseCommand("提醒 5").cmd, "usage");
  assert.equal(parseCommand("提醒5").cmd, "usage");
  assert.notEqual(parseCommand("提醒大家記得帶口罩").cmd, "usage");
  assert.equal(parseCommand("提醒 明天 8點 帶傘").cmd, "remind");
});
