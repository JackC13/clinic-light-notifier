// 誰可以用機器人
//   家人聊天室：secret ALLOWED_CHAT_IDS（可以看、移除授權名單）
//   受邀聊天室：輸入邀請碼（secret INVITE_CODE）加入，存在 D1 invited_chats；AI 次數較少、預設不推播
//
// 設定（wrangler.toml [vars]）：
//   INVITED_AI_DAILY_LIMIT  受邀聊天室每天最多用幾次 AI，預設 20
//   INVITED_PUSH            "on" 才讓受邀聊天室用看診追蹤、定時提醒（推播會用到 LINE 每月額度）

import { reply, textMsg, quickText, getChatName } from "./line.js";
import { formatWhen } from "./when.js";

const MAX_WRONG_PER_DAY = 5;
const DEFAULT_INVITED_AI_LIMIT = 20;

export const PUSH_OFF = "🙏 受邀聊天室暫時不提供看診追蹤通知和定時提醒（推播的免費額度有限）。記事、查燈號、問小弟都可以照常用。";

export function familyChats(env) {
  return String(env.ALLOWED_CHAT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

export async function isInvited(env, chatId) {
  try {
    return Boolean(await env.DB.prepare("SELECT 1 FROM invited_chats WHERE chat_id = ?").bind(chatId).first());
  } catch (e) {
    console.error("invited_chats:", e);   // 還沒跑 migration：當作沒受邀
    return false;
  }
}

export const invitedPush = (env) => String(env.INVITED_PUSH ?? "").trim().toLowerCase() === "on";

export function invitedAiLimit(env) {
  const n = parseInt(env.INVITED_AI_DAILY_LIMIT, 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_INVITED_AI_LIMIT;
}

/** 整句是「加入 xxx」或「邀請碼 xxx」時回傳 xxx，否則 null */
export function parseInvite(text) {
  return String(text ?? "").trim().match(/^(?:加入|邀請碼)\s+(\S+)$/)?.[1] ?? null;
}

const inviteCode = (env) => String(env.INVITE_CODE ?? "").trim().toLowerCase();

export const isRightCode = (env, code) => Boolean(inviteCode(env)) && String(code).toLowerCase() === inviteCode(env);

/** 沒授權的聊天室輸入邀請碼。INVITE_CODE 沒設定、或今天猜錯太多次：安靜不回 */
export async function tryJoin(env, { chatId, userId, replyToken, code, now }) {
  if (!inviteCode(env)) return;
  const db = env.DB;
  const day = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
  const key = `invite_fail:${chatId}:${day}`;
  const wrong = parseInt((await db.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first())?.value ?? "0", 10);
  if (wrong >= MAX_WRONG_PER_DAY) return;   // 鎖住後連正確的碼也不收

  if (!isRightCode(env, code)) {
    // 在資料庫裡加一，同時送很多次也不會少算
    await db.prepare(
      `INSERT INTO kv (key, value, updated_at) VALUES (?, '1', ?)
       ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1, updated_at = excluded.updated_at`,
    ).bind(key, now).run();
    return reply(env, replyToken, "❌ 邀請碼不對");
  }

  const label = await getChatName(env, chatId);
  await db.prepare("INSERT OR IGNORE INTO invited_chats (chat_id, added_by, added_at, label) VALUES (?, ?, ?, ?)")
    .bind(chatId, userId || null, now, label).run();
  const lines = ["🎉 歡迎！這個聊天室可以開始用了。", "輸入「說明」看用法。"];
  lines.push("", `小弟（AI）每天最多 ${invitedAiLimit(env)} 次。`);
  if (!invitedPush(env)) lines.push("看診追蹤通知和定時提醒暫不提供。");
  return reply(env, replyToken, textMsg(lines.join("\n"), [quickText("📋 說明", "說明"), quickText("☰ 選單", "選單")]));
}

// ── 管理（只給家人聊天室） ──

const kindOf = (chatId) => (chatId.startsWith("C") ? "群組" : chatId.startsWith("R") ? "多人聊天室" : "個人");
const describe = (r) => `#${r.id} ${kindOf(r.chat_id)}${r.label ? `「${r.label}」` : ""} …${r.chat_id.slice(-6)}`;

export async function authList(ctx) {
  const db = ctx.env.DB;
  const { results } = await db.prepare("SELECT * FROM invited_chats ORDER BY id").all();
  if (!results.length) return "🔑 目前沒有受邀的聊天室。";
  // 加入時沒拿到名稱的再試一次（免費 API）；一次最多補 10 個
  await Promise.all(results.filter((r) => !r.label).slice(0, 10).map(async (r) => {
    r.label = await getChatName(ctx.env, r.chat_id);
    if (r.label) await db.prepare("UPDATE invited_chats SET label = ? WHERE id = ?").bind(r.label, r.id).run();
  }));
  return [
    `🔑 受邀聊天室（${results.length}）`,
    "",
    ...results.map((r) => `${describe(r)}｜${formatWhen(r.added_at, ctx.now, ctx.tz)} 加入`),
    "",
    "移除：移除授權 編號",
  ].join("\n");
}

export async function authRemove(id, ctx) {
  const db = ctx.env.DB;
  const r = await db.prepare("SELECT * FROM invited_chats WHERE id = ?").bind(id).first();
  if (!r) return `找不到授權 #${id}，輸入「授權列表」查看編號`;
  const statements = [db.prepare("DELETE FROM invited_chats WHERE id = ?").bind(id)];
  // 停掉之後還會推播或等回覆的東西；記事和歷史保留，重新加入就看得到
  if (!familyChats(ctx.env).includes(r.chat_id)) {
    for (const table of ["trackings", "reminders", "pending", "pending_photo"]) {
      statements.push(db.prepare(`DELETE FROM ${table} WHERE chat_id = ?`).bind(r.chat_id));
    }
  }
  await db.batch(statements);
  // 小工具金鑰也作廢：重新加入後要重新產生（還沒跑 migration 0018 時略過）
  if (!familyChats(ctx.env).includes(r.chat_id)) {
    await db.prepare("DELETE FROM widget_tokens WHERE chat_id = ?").bind(r.chat_id).run().catch((e) => console.error("widget_tokens:", e));
  }
  const again = inviteCode(ctx.env) ? "\n對方知道邀請碼的話還能再加入，要擋掉請換 INVITE_CODE。" : "";
  return `🗑 已移除授權 ${describe(r)}${again}`;
}

/** 排程不要推播給哪些聊天室（INVITED_PUSH 沒開時的受邀聊天室） */
export async function mutedChats(env) {
  if (invitedPush(env)) return new Set();
  try {
    const { results } = await env.DB.prepare("SELECT chat_id FROM invited_chats").all();
    const family = familyChats(env);
    return new Set(results.map((r) => r.chat_id).filter((id) => !family.includes(id)));
  } catch (e) {
    console.error("invited_chats:", e);
    return new Set();
  }
}
