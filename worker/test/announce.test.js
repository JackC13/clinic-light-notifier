// 管理者公告：只有 ADMIN_USER_ID、預覽、確認、逾時、失敗摘要（LINE 是假的，D1 用 node:sqlite）
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { splitText } from "../src/announce.js";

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

const ADMIN = "Uadmin", FAMILY = "Cfamily0001", GUEST = "Cguest000002";
const makeEnv = () => ({ LINE_CHANNEL_SECRET: "s", ALLOWED_CHAT_IDS: `${FAMILY},${ADMIN}`, ADMIN_USER_ID: ADMIN, DB: d1() });
const invite = (env, id = GUEST, label = "朋友群") =>
  env.DB.raw.prepare("INSERT INTO invited_chats (chat_id, added_by, added_at, label) VALUES (?, 'x', 1, ?)").run(id, label);

/** pushStatus：chat → 狀態（或狀態陣列，依序）；預設 200 */
function mockLine(t, pushStatus = {}) {
  const seen = { replies: [], pushes: [] };
  const queue = Object.fromEntries(Object.entries(pushStatus).map(([k, v]) => [k, [].concat(v)]));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = String(url);
    if (u.endsWith("/message/reply")) { seen.replies.push(...JSON.parse(init.body).messages); return new Response("{}"); }
    if (u.endsWith("/message/push")) {
      const b = JSON.parse(init.body);
      seen.pushes.push({ to: b.to, text: b.messages[0].text });
      const q = queue[b.to];
      const st = q ? (q.length > 1 ? q.shift() : q[0]) : 200;
      return new Response(st === 200 ? "{}" : "fail", { status: st });
    }
    if (u.endsWith("/members/count")) return new Response(JSON.stringify({ count: u.includes(FAMILY) ? 4 : 3 }));
    if (u.endsWith("/summary")) return new Response(JSON.stringify({ groupName: u.includes(FAMILY) ? "王家" : "別人家" }));
    if (u.endsWith("/message/quota")) return new Response(JSON.stringify({ type: "limited", value: 200 }));
    if (u.endsWith("/quota/consumption")) return new Response(JSON.stringify({ totalUsage: 12 }));
    return new Response(JSON.stringify({ displayName: "阿明" }));
  });
  t.mock.method(console, "error", () => {});
  return seen;
}

async function send(t, env, text, { chat = ADMIN, user = ADMIN, postback, seen = mockLine(t) } = {}) {
  const source = chat.startsWith("U") ? { type: "user", userId: user } : { type: "group", groupId: chat, userId: user };
  const event = postback
    ? { type: "postback", replyToken: "r", source, postback: { data: JSON.stringify(postback) } }
    : { type: "message", replyToken: "r", source, message: { type: "text", text } };
  const body = JSON.stringify({ events: [event] });
  const pending = [];
  await worker.fetch(new Request("https://x/webhook", {
    method: "POST", body, headers: { "x-line-signature": createHmac("sha256", "s").update(body).digest("base64") },
  }), env, { waitUntil: (p) => pending.push(p) });
  await Promise.allSettled(pending);
  return { ...seen, text: seen.replies.map((m) => m.text).join("\n") };
}

const token = (r) => JSON.parse(r.replies.at(-1).quickReply.items[0].action.data).t;
const buttons = (r) => r.replies.at(-1).quickReply.items.map((i) => i.action.label);

test("announce: 只有管理者；別人當作一般文字（沒有任何提示、不推播）", async (t) => {
  const env = makeEnv();
  // 家人聊天室裡別人打
  const r1 = await send(t, env, "公告 大家好", { chat: FAMILY, user: "Uother" });
  assert.equal(r1.replies.length, 0);
  assert.equal(r1.pushes.length, 0);
  // 沒設 ADMIN_USER_ID：誰都不行
  const env2 = { ...makeEnv(), ADMIN_USER_ID: undefined };
  assert.equal((await send(t, env2, "公告 hi")).replies.length, 0);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'announce:%'").get().n, 0);
});

test("announce: 只打「公告」＝用法；管理者在家人群組也能用", async (t) => {
  const env = makeEnv();
  assert.match((await send(t, env, "公告")).text, /格式：公告 內文/);
  const r = await send(t, env, "公告 hi", { chat: FAMILY });
  assert.match(r.text, /公告預覽/);
});

test("announce: 預覽列出內文、目標聊天室（家人 ∪ 受邀、去重）、預估用量與按鈕，不推播", async (t) => {
  const env = makeEnv();
  invite(env); invite(env, FAMILY, "重複");
  const r = await send(t, env, "公告 新功能上線\n第二行");
  assert.equal(r.pushes.length, 0);
  assert.equal(r.replies[0].text, "新功能上線\n第二行");
  const info = r.replies[1].text;
  assert.match(info, /3 個聊天室/);
  assert.match(info, /群組「王家」 …\w{6}｜4 人/);
  assert.match(info, /群組「朋友群」 …000002｜3 人/);
  assert.match(info, /個人「阿明」 …\w{6}｜1 人/);
  assert.match(info, /預估用掉 8 則/);   // 4 + 3 + 1
  assert.match(info, /本月已用 12 \/ 200/);
  assert.deepEqual(buttons(r), ["📢 確定發送", "取消"]);
  assert.equal(info.includes("Cfamily0001"), false);   // id 只露尾巴
});

test("announce: 確定發送 → 每個聊天室推一次、回結果、寫歷史、不能重複送", async (t) => {
  const env = makeEnv();
  invite(env);
  const tk = token(await send(t, env, "公告 新功能上線"));
  const r = await send(t, env, "", { postback: { a: "ann", t: tk, ok: 1 } });
  assert.deepEqual(r.pushes.map((p) => p.to).sort(), [ADMIN, FAMILY, GUEST].sort());
  assert.ok(r.pushes.every((p) => p.text === "新功能上線"));
  assert.match(r.text, /成功 3、失敗 0/);
  const h = env.DB.raw.prepare("SELECT * FROM history WHERE kind = 'announce'").all();
  assert.equal(h.length, 1);
  assert.match(h[0].text, /新功能上線（3\/3）/);
  // 再按一次：已經用過
  const again = await send(t, env, "", { postback: { a: "ann", t: tk, ok: 1 } });
  assert.equal(again.pushes.length, 0);
  assert.match(again.text, /用過或過期/);
});

test("announce: 取消不送；別人按不了（也不會吃掉預覽）", async (t) => {
  const env = makeEnv();
  const tk = token(await send(t, env, "公告 hi", { chat: FAMILY }));
  const other = await send(t, env, "", { chat: FAMILY, user: "Uother", postback: { a: "ann", t: tk, ok: 1 } });
  assert.equal(other.pushes.length, 0);
  assert.match(other.text, /只有管理者/);
  const cancel = await send(t, env, "", { chat: FAMILY, postback: { a: "ann", t: tk, ok: 0 } });
  assert.equal(cancel.pushes.length, 0);
  assert.match(cancel.text, /已取消/);
  const late = await send(t, env, "", { chat: FAMILY, postback: { a: "ann", t: tk, ok: 1 } });
  assert.equal(late.pushes.length, 0);
});

test("announce: 超過 10 分鐘就失效", async (t) => {
  const env = makeEnv();
  const tk = token(await send(t, env, "公告 hi"));
  env.DB.raw.prepare("UPDATE kv SET updated_at = updated_at - ?").run(11 * 60_000);
  const r = await send(t, env, "", { postback: { a: "ann", t: tk, ok: 1 } });
  assert.equal(r.pushes.length, 0);
  assert.match(r.text, /用過或過期/);
});

test("announce: 失敗摘要——退出的聊天室 4xx 不重試、5xx 重試一次、429 後面不再送", async (t) => {
  const env = makeEnv();
  invite(env);
  env.ALLOWED_CHAT_IDS = FAMILY;
  // FAMILY 成功；GUEST 404（已退出）
  const tk = token(await send(t, env, "公告 hi", { chat: FAMILY }));
  const seen = mockLine(t, { [GUEST]: 404 });
  let r = await send(t, env, "", { chat: FAMILY, postback: { a: "ann", t: tk, ok: 1 }, seen });
  assert.equal(seen.pushes.filter((p) => p.to === GUEST).length, 1);   // 404 不重試
  assert.match(r.text, /成功 1、失敗 1/);
  assert.match(r.text, /❌ 群組 …000002｜HTTP 404/);

  // 5xx：第一次 500、重試 200 ＝成功
  const tk2 = token(await send(t, env, "公告 hi2", { chat: FAMILY }));
  const seen2 = mockLine(t, { [GUEST]: [500, 200] });
  r = await send(t, env, "", { chat: FAMILY, postback: { a: "ann", t: tk2, ok: 1 }, seen: seen2 });
  assert.equal(seen2.pushes.filter((p) => p.to === GUEST).length, 2);
  assert.match(r.text, /成功 2、失敗 0/);

  // 429：停止，後面的都不送
  const tk3 = token(await send(t, env, "公告 hi3", { chat: FAMILY }));
  const seen3 = mockLine(t, { [FAMILY]: 429 });
  r = await send(t, env, "", { chat: FAMILY, postback: { a: "ann", t: tk3, ok: 1 }, seen: seen3 });
  assert.equal(seen3.pushes.length, 1);
  assert.match(r.text, /成功 0、失敗 2/);
  assert.match(r.text, /額度用完/);
});

test("announce: 超過 5000 字分成多則、每則都送；太長拒絕", async (t) => {
  const env = makeEnv();
  env.ALLOWED_CHAT_IDS = ADMIN;
  const long = Array.from({ length: 700 }, (_, i) => `第${i}行內容內容`).join("\n");   // > 5000 字
  assert.ok(long.length > 5000);
  const tk = token(await send(t, env, `公告 ${long}`));
  const r = await send(t, env, "", { postback: { a: "ann", t: tk, ok: 1 } });
  assert.ok(r.pushes.length >= 2);
  assert.ok(r.pushes.every((p) => p.text.length <= 4800));
  assert.equal(r.pushes.map((p) => p.text).join("\n"), long);
  assert.match((await send(t, env, `公告 ${"字".repeat(10_001)}`)).text, /太長/);
  assert.deepEqual(splitText("a\nb", 10), ["a\nb"]);
});
