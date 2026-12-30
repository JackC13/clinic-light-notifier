// 公告：管理者（secret ADMIN_USER_ID）一次推播給所有授權聊天室（ALLOWED_CHAT_IDS ∪ invited_chats）
//   公告 <內文>   → 預覽（內文、目標聊天室、預估推播用量），按「確定發送」才真的推
//   只接受 ADMIN_USER_ID 本人；別人打「公告」當作一般文字（index.js 擋掉），按按鈕也不行

import { push, textMsg, quickPostback, getChatName, getMemberCount, getQuota } from "./line.js";
import { familyChats } from "./access.js";
import { logHistory } from "./history.js";

export const ANNOUNCE_TTL = 10 * 60_000;     // 預覽卡有效時間
const MAX_TEXT = 10_000;                      // 公告最長字數
const CHUNK = 4_800;                          // LINE 單則上限 5000 字；超過就分成多則
const LOOKUP_CHATS = 20;                      // 預覽最多查幾個聊天室的名稱／人數（免費方案每次最多 50 個外部請求）
const MAX_PUSHES = 40;                        // 一次確認最多推幾次，其餘列為未送

export const isAdmin = (env, userId) => Boolean(env.ADMIN_USER_ID) && Boolean(userId) && userId === env.ADMIN_USER_ID;

const mask = (id) => `…${id.slice(-6)}`;
export const chatKind = (id) => (id.startsWith("C") ? "群組" : id.startsWith("R") ? "多人聊天室" : "個人");

/** 所有授權聊天室：家人 ∪ 受邀（去重），附上受邀時記下的名稱 */
export async function authorizedChats(env) {
  const out = new Map(familyChats(env).map((id) => [id, { id, label: null }]));
  try {
    const { results } = await env.DB.prepare("SELECT chat_id, label FROM invited_chats ORDER BY id").all();
    for (const r of results) if (!out.has(r.chat_id)) out.set(r.chat_id, { id: r.chat_id, label: r.label });
  } catch (e) {
    console.error("invited_chats:", e);
  }
  return [...out.values()];
}

/** 一則公告切成多則（優先在換行處切） */
export function splitText(text, size = CHUNK) {
  const parts = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size / 2) cut = size;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) parts.push(rest);
  return parts;
}

export async function announcePreview(text, ctx) {
  const { env, chatId, now } = ctx;
  if (!isAdmin(env, ctx.userId)) return null;
  const body = String(text ?? "").trim();
  if (!body) return "📢 公告：發送訊息給所有授權的聊天室\n\n格式：公告 內文（可以多行）\n會先出預覽，按「確定發送」才會真的送出。";
  if (body.length > MAX_TEXT) return `❌ 公告太長了（${body.length} 字，上限 ${MAX_TEXT}）`;

  const list = await authorizedChats(env);
  if (!list.length) return "❌ 沒有任何授權的聊天室可以發送";
  const chunks = splitText(body);

  // 名稱、人數都是免費的查詢；查不到就顯示「?」
  const info = await Promise.all(list.map(async (t, i) => {
    if (i >= LOOKUP_CHATS) return { ...t, name: t.label, count: null };
    const [name, count] = await Promise.all([t.label ? t.label : getChatName(env, t.id), getMemberCount(env, t.id)]);
    return { ...t, name, count };
  }));
  const known = info.filter((x) => x.count !== null).reduce((n, x) => n + x.count, 0);
  const unknown = info.filter((x) => x.count === null).length;
  const quota = await getQuota(env);

  const token = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)")
    .bind(`announce:${token}`, JSON.stringify({ text: body, chats: list.map((x) => x.id), userId: ctx.userId }), now).run();

  const cost = known * chunks.length;
  const lines = [
    `📢 公告預覽（會推播給 ${list.length} 個聊天室）`,
    "",
    ...info.map((x) => `・${chatKind(x.id)}${x.name ? `「${x.name}」` : ""} ${mask(x.id)}｜${x.count ?? "?"} 人`),
    "",
    `預估用掉 ${cost}${unknown ? "+" : ""} 則推播額度（${known}${unknown ? `+${unknown} 個查不到人數` : ""} 人${chunks.length > 1 ? ` × ${chunks.length} 則` : ""}）`,
  ];
  if (quota) lines.push(quota.limit === null ? `本月已用 ${quota.used} 則（無上限）` : `本月已用 ${quota.used} / ${quota.limit} 則`);
  lines.push("按「確定發送」才會送出，10 分鐘內有效，只有管理者能按。");

  const quick = [
    quickPostback("📢 確定發送", { a: "ann", t: token, ok: 1 }, "確定發送公告"),
    quickPostback("取消", { a: "ann", t: token, ok: 0 }, "取消公告"),
  ];
  // 公告原文獨立一則（照實顯示）；說明和按鈕在第二則
  return [textMsg(body), textMsg(lines.join("\n"), quick)];
}

/** 推一則，網路錯誤或 5xx 重試一次；4xx（已退出、被封鎖）不重試 */
async function pushWithRetry(env, to, text) {
  let res = await push(env, to, [text]);
  if (!res.ok && (res.status === 0 || res.status >= 500)) res = await push(env, to, [text]);
  return res;
}

export async function announceAnswer(d, ctx) {
  const { env, now } = ctx;
  if (!isAdmin(env, ctx.userId)) return "🔒 只有管理者可以操作公告";
  const key = `announce:${d.t}`;
  const pending = await env.DB.prepare("SELECT value, updated_at FROM kv WHERE key = ?").bind(key).first();
  // 先刪再送：連按兩次只有一次有效
  const taken = pending && (await env.DB.prepare("DELETE FROM kv WHERE key = ?").bind(key).run()).meta.changes;
  if (!taken || now - pending.updated_at > ANNOUNCE_TTL) return "這張公告預覽已經用過或過期了，要發送請重新輸入「公告 內文」。";
  if (!d.ok) return "好，公告已取消。";

  const { text, chats } = JSON.parse(pending.value);
  const parts = splitText(text);
  const results = [];
  let pushes = 0, stopped = null;
  for (const id of chats) {
    if (stopped || pushes + parts.length > MAX_PUSHES) {
      results.push({ id, ok: false, why: stopped ?? "超過單次上限，沒送" });
      continue;
    }
    let res = { ok: true, status: 200 };
    for (const part of parts) {
      pushes++;
      res = await pushWithRetry(env, id, part);
      if (!res.ok) break;
    }
    if (res.ok) results.push({ id, ok: true });
    else {
      if (res.status === 429) stopped = "本月額度用完，沒送";
      results.push({ id, ok: false, why: res.status === 429 ? "額度用完" : res.status >= 400 && res.status < 500 ? `HTTP ${res.status}（可能已退出或被封鎖）` : `HTTP ${res.status || "網路錯誤"}` });
    }
  }

  const sent = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  await logHistory(ctx, [{ kind: "announce", action: "send", text: `${text.replace(/\s+/g, " ")}（${sent.length}/${results.length}）` }]);
  const lines = [`📢 公告已發送：成功 ${sent.length}、失敗 ${failed.length}`];
  if (sent.length) lines.push("", ...sent.map((r) => `✅ ${chatKind(r.id)} ${mask(r.id)}`));
  if (failed.length) lines.push("", ...failed.map((r) => `❌ ${chatKind(r.id)} ${mask(r.id)}｜${r.why}`));
  return lines.join("\n");
}
