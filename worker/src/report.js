// 回報給管理者（Jack）：
//   A. 家人用「回報 xxx」送來的問題
//   B. 機器人自己偵測到的錯誤（推播／回覆失敗、AI 失敗、webhook／tick 例外、臺大讀不到）
// 送達方式（兩個都是選用，沒設就跳過）：
//   1. LINE 推播到管理者自己的一對一聊天：secret ADMIN_USER_ID（會用掉推播額度，所以有去重）
//   2. POST JSON 到 secret ORCA_REPORT_WEBHOOK（網址本身是機密，絕不寫進日誌）
// 絕對不會推到家人群組。
import { push } from "./line.js";
import { formatHistoryLine } from "./history.js";

const DEDUPE_MS = 3_600_000;           // 同一種錯誤每小時最多報一次
export const REPORT_DAILY_LIMIT = 5;   // 每個聊天室每天最多幾則「回報」
const WEBHOOK_TIMEOUT_MS = 5000;
const KEEP_DAYS = 90;

/** 聊天室 ID 只留頭尾：Cabcd…wxyz */
export function maskChat(id) {
  const s = String(id ?? "");
  if (!s) return "";
  return s.length <= 8 ? s.slice(0, 1) + "…" : `${s.slice(0, 1)}…${s.slice(-4)}`;
}

/** 去掉網址和金鑰樣子的字串，避免把機密帶進回報或日誌 */
export function scrub(text) {
  return String(text ?? "")
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/\b(key|token|secret|code)=[^&\s]+/gi, "$1=<hidden>")
    .replace(/Bearer\s+\S+/gi, "Bearer <hidden>");
}

const versionOf = (env) => env.CF_VERSION_METADATA?.id?.slice(0, 8) || env.CF_VERSION_METADATA?.tag || "unknown";

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

const taipeiDay = (now) => new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);

/** 該聊天室最近幾筆紀錄（歷史表；拿不到就空） */
async function recentLines(env, chatId, now, limit = 5) {
  if (!chatId) return [];
  try {
    const { results } = await env.DB.prepare("SELECT * FROM history WHERE chat_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .bind(chatId, limit).all();
    return results.map((h) => formatHistoryLine(h, now));
  } catch {
    return [];
  }
}

async function deliver(env, r) {
  const jobs = [];
  if (env.ADMIN_USER_ID) {
    const text = [
      "⚠️ 小幫手回報", `${r.kind}${r.sender ? `｜${r.sender}` : ""}`, r.message.slice(0, 200),
      r.chat ? `聊天室：${r.chat}` : null,
    ].filter(Boolean).join("\n");
    jobs.push(push(env, env.ADMIN_USER_ID, [text]).catch((e) => console.error("回報推播失敗：", e?.name)));
  }
  if (env.ORCA_REPORT_WEBHOOK) {
    jobs.push((async () => {
      try {
        const res = await fetch(env.ORCA_REPORT_WEBHOOK, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: r.kind, message: r.message, chat: r.chat, sender: r.sender, recent: r.recent,
            version: r.version, time: new Date(r.now).toISOString() }),
          signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        });
        if (!res.ok) console.error(`回報 webhook 失敗 HTTP ${res.status}`);
      } catch (e) {
        console.error("回報 webhook 失敗：", e?.name);   // 不印 e.message：可能含網址
      }
    })());
  }
  await Promise.all(jobs);
}

/**
 * 送出一則回報（存起來＋兩種送達）。永遠不丟例外。
 * @param opt  { chatId, sender, dedupe (預設 true), now }
 * @returns "sent" | "deduped"
 */
export async function sendReport(env, kind, message, opt = {}) {
  try {
    const now = opt.now ?? Date.now();
    const msg = scrub(message).slice(0, 1000);
    if (opt.dedupe !== false) {
      const key = `report_dedupe:${kind}:${hash(msg)}`;
      const seen = await env.DB.prepare("SELECT updated_at FROM kv WHERE key = ?").bind(key).first().catch(() => null);
      if (seen && now - seen.updated_at < DEDUPE_MS) return "deduped";
      await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, '1', ?)").bind(key, now).run()
        .catch((e) => console.error("回報去重寫入失敗：", e?.message));
    }
    const recent = (await recentLines(env, opt.chatId, now)).join("\n");
    const r = { kind, message: msg, chat: maskChat(opt.chatId), sender: opt.sender ?? null, recent, version: versionOf(env), now };
    await env.DB.prepare("INSERT INTO reports (kind, message, chat, sender, recent, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(r.kind, r.message, r.chat || null, r.sender, r.recent || null, r.version, now).run()
      .catch((e) => console.error("回報存檔失敗：", e?.message));
    await deliver(env, r);
    return "sent";
  } catch (e) {
    console.error("回報處理失敗：", e?.message);
    return "failed";
  }
}

/** 自動錯誤回報：丟進 waitUntil，不拖慢回覆。沒有 exec（例如測試）就直接等 */
export function reportError(ctx, kind, err, opt = {}) {
  const message = typeof err === "string" ? err : `${err?.name ?? "Error"}: ${err?.message ?? err}`;
  const p = sendReport(ctx.env, kind, message, { chatId: ctx.chatId, now: ctx.now, ...opt });
  if (ctx.exec?.waitUntil) { ctx.exec.waitUntil(p); return; }
  return p;
}

/** 使用者的「回報 xxx」 */
export async function userReport(ctx, text, senderName) {
  const { env, chatId, now } = ctx;
  const key = `report_rl:${chatId}:${taipeiDay(now)}`;
  try {
    const n = parseInt((await env.DB.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first())?.value ?? "0", 10);
    if (n >= REPORT_DAILY_LIMIT) return `🙏 今天已經回報 ${REPORT_DAILY_LIMIT} 則了，明天再試，謝謝！`;
    await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)").bind(key, String(n + 1), now).run();
  } catch (e) {
    console.error("回報次數檢查失敗：", e?.message);
  }
  const p = sendReport(env, "user", text.slice(0, 1000), { chatId, sender: senderName, dedupe: false, now });
  if (ctx.exec?.waitUntil) ctx.exec.waitUntil(p); else await p;
  return "👍 已轉給 Jack，謝謝！";
}

/** 「回報列表」：最近 10 則（只有家人聊天室） */
export async function reportList(ctx) {
  const { results } = await ctx.env.DB.prepare("SELECT * FROM reports ORDER BY created_at DESC, id DESC LIMIT 10").all();
  if (!results.length) return "📮 還沒有任何回報。";
  const lines = results.map((r) => {
    const t = new Date(r.created_at + 8 * 3_600_000).toISOString().slice(5, 16).replace("T", " ");
    return `${t}｜${r.kind}${r.sender ? `｜${r.sender}` : ""}｜${r.chat ?? "-"}\n  ${r.message.slice(0, 80)}`;
  });
  return [`📮 最近 ${results.length} 則回報`, "", ...lines].join("\n");
}

export const cleanupReports = (env, now) =>
  env.DB.prepare("DELETE FROM reports WHERE created_at < ?").bind(now - KEEP_DAYS * 86400_000).run();
