// Android 桌面小工具：唯讀的小 JSON（待辦＋這個月花費）
//
//   GET /widget/v1?t=<金鑰>
//     金鑰：256 位元亂數，每個聊天室一把，D1 只存 SHA-256；重新產生或撤銷後舊的立刻失效
//     每次都重新確認：聊天室仍在授權名單、產生金鑰的人仍是管理者、而且現在仍是成員
//     只讀 D1（群組名稱一天快取一次除外）、不推播；ETag 沒變就回 304
//
//   管理指令（只認 ADMIN_USER_ID，而且只能在一對一聊天：金鑰不會出現在群組裡）
//     小工具          列出可以用的聊天室
//     小工具 2        產生（或換新）第 2 個聊天室的網址
//     小工具 撤銷 2   撤銷

import { checkMember, appLink, PINNED_TTL_MS } from "./appauth.js";
import { familyChats, isInvited } from "./access.js";
import { isAdmin, authorizedChats, chatKind } from "./announce.js";
import { cachedChatName } from "./appapi.js";
import { NOTE_CATEGORIES } from "./commands.js";
import { fmtMoney } from "./expenses.js";
import { getChatName } from "./line.js";
import { reportError } from "./report.js";
import { chatSettings, dayIn, DEFAULT_TZ } from "./tz.js";

const TODO_CATEGORIES = ["buy", "todo"];     // 小工具只放「買」和「做」；帶、出國、其他在小程式裡看
const MAX_TODOS = 5;
const RATE_PER_MIN = 30;
const MAX_LOOKUPS = 20;                      // 列表最多向 LINE 確認幾個聊天室（免費方案每次最多 50 個外部請求）

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

// ───────────────────────── 端點 ─────────────────────────

const respond = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
});

// 同一個 isolate 內計次就好：寫 D1 計次反而更花免費額度。金鑰外流時擋掉狂刷
let bucket = { minute: 0, hits: new Map() };
function tooMany(hash, now) {
  const minute = Math.floor(now / 60_000);
  if (bucket.minute !== minute) bucket = { minute, hits: new Map() };
  const n = (bucket.hits.get(hash) ?? 0) + 1;
  bucket.hits.set(hash, n);
  return n > RATE_PER_MIN;
}

export async function handleWidget(request, env, exec) {
  if (request.method !== "GET") return respond(405, { error: "method_not_allowed" }, { Allow: "GET" });
  try {
    const token = new URL(request.url).searchParams.get("t") ?? "";
    if (!/^[0-9a-f]{64}$/.test(token)) return respond(401, { error: "bad_token" });
    const now = Date.now();
    const hash = await sha256(token);
    const row = await env.DB.prepare("SELECT * FROM widget_tokens WHERE token_hash = ?").bind(hash).first();
    if (!row) return respond(401, { error: "bad_token" });
    if (tooMany(hash, now)) return respond(429, { error: "rate_limited" }, { "Retry-After": "60" });

    const chatId = row.chat_id;
    const invited = !familyChats(env).includes(chatId);
    if (!isAdmin(env, row.user_id) || (invited && !(await isInvited(env, chatId)))) return respond(403, { error: "forbidden" });
    const { denied } = await checkMember(env, chatId, { sub: row.user_id }, now);
    if (denied) return respond(denied.status, { error: denied.error });

    const data = await widgetData({ env, exec, chatId, now, isDirect: chatId.startsWith("U") }, row.created_at);
    const etag = `"${(await sha256(JSON.stringify(data))).slice(0, 32)}"`;
    const headers = { ETag: etag, "Cache-Control": "private, no-cache" };
    // Cloudflare 壓縮回應時會把 ETag 改成弱的（W/）
    const seen = (request.headers.get("if-none-match") ?? "").split(",").map((s) => s.trim().replace(/^W\//, ""));
    return seen.includes(etag) ? new Response(null, { status: 304, headers }) : respond(200, data, headers);
  } catch (e) {
    console.error("widget 失敗:", e);
    await reportError({ env, exec }, "app", `GET widget: ${e?.name}: ${e?.message}`);
    return respond(500, { error: "server_error" });
  }
}

/** 內容不能放「現在時間」之類每次都變的東西，不然 ETag 永遠對不上 */
async function widgetData(ctx, tokenCreatedAt) {
  const { env, chatId } = ctx;
  const db = env.DB;
  const settings = await chatSettings(env, chatId);
  const month = dayIn(ctx.now, settings?.timezone || DEFAULT_TZ).slice(0, 7);
  const [notes, sums, chatName, appUrl] = await Promise.all([
    db.prepare(`SELECT category, text FROM notes WHERE chat_id = ? AND category IN (${TODO_CATEGORIES.map(() => "?").join(", ")}) ORDER BY id DESC`)
      .bind(chatId, ...TODO_CATEGORIES).all(),
    db.prepare("SELECT currency, SUM(cents) AS total FROM expenses WHERE chat_id = ? AND spent_on BETWEEN ? AND ? GROUP BY currency")
      .bind(chatId, `${month}-01`, `${month}-31`).all(),
    ctx.isDirect ? "我的聊天室" : cachedChatName(ctx),
    // 用金鑰的產生時間簽，每次簽出來都一樣。這個連結不是通行證，打開仍要 LINE 登入和成員檢查
    appLink(env, chatId, "notes", tokenCreatedAt, PINNED_TTL_MS),
  ]);

  // 沒標幣別的＝聊天室的幣別，合併；不同幣別不換算、不相加
  const home = settings?.currency || "";
  const totals = new Map();
  for (const r of sums.results) totals.set(r.currency || home, (totals.get(r.currency || home) ?? 0) + r.total);
  return {
    chatName: chatName || "聊天室",
    todos: notes.results.slice(0, MAX_TODOS).map((n) => ({ text: n.text, icon: NOTE_CATEGORIES.find((c) => c.key === n.category).icon })),
    todoCount: notes.results.length,
    month,
    totals: [...totals].sort(([a], [b]) => (a === home ? -1 : b === home ? 1 : a < b ? -1 : 1))
      .map(([currency, cents]) => ({ currency, amount: cents / 100, text: fmtMoney(cents, currency || null) })),
    appUrl,
  };
}

// ───────────────────────── 管理指令 ─────────────────────────

const label = (chat, name) => `${chatKind(chat.id)}${name ? `「${name}」` : ""} …${chat.id.slice(-6)}`;

export async function widgetCmd({ action, n }, ctx) {
  const { env, now } = ctx;
  if (!isAdmin(env, ctx.userId)) return null;
  if (!ctx.isDirect) return "🔒 小工具的網址等於鑰匙，請到跟我的一對一聊天輸入「小工具」。";
  const db = env.DB;
  // 編號＝在授權名單裡的位置；自己看不到的聊天室不列，但編號照算
  const chats = await authorizedChats(env);
  const allowed = async (chat) => (await checkMember(env, chat.id, { sub: ctx.userId }, now)).denied ?? null;

  if (action === "list") {
    const { results } = await db.prepare("SELECT chat_id FROM widget_tokens").all();
    const active = new Set(results.map((r) => r.chat_id));
    const lines = await Promise.all(chats.slice(0, MAX_LOOKUPS).map(async (chat, i) => {
      if (await allowed(chat)) return null;
      return `${i + 1}. ${label(chat, chat.label ?? (await getChatName(env, chat.id)))}${active.has(chat.id) ? "｜已啟用" : ""}`;
    }));
    return [
      "📱 Android 桌面小工具：選一個聊天室", "", ...lines.filter(Boolean), "",
      "產生網址：小工具 編號", "撤銷：小工具 撤銷 編號", "再產生一次會換新網址，舊的立刻失效。",
    ].join("\n");
  }

  const chat = chats[n - 1];
  if (!chat) return `找不到第 ${n} 個聊天室，輸入「小工具」查看編號`;
  if (action === "revoke") {
    const { meta } = await db.prepare("DELETE FROM widget_tokens WHERE chat_id = ?").bind(chat.id).run();
    return meta.changes ? `🗑 已撤銷 ${label(chat, chat.label)} 的小工具網址` : "這個聊天室沒有啟用小工具";
  }
  const denied = await allowed(chat);
  if (denied) return denied.status === 503 ? "❌ 暫時問不到 LINE，請稍後再試" : "🔒 你不是這個聊天室的成員，不能產生小工具";

  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await db.prepare("INSERT OR REPLACE INTO widget_tokens (chat_id, token_hash, user_id, created_at) VALUES (?, ?, ?, ?)")
    .bind(chat.id, await sha256(token), ctx.userId, now).run();
  const name = chat.label ?? (await getChatName(env, chat.id));
  // 網址單獨一則，長按就能整則複製
  return [
    `📱 ${label(chat, name)} 的小工具網址在下一則。長按複製，貼到「家庭小工具」App。\n\n有網址的人就看得到這個聊天室的待辦和花費總額，不要轉傳；外流就輸入「小工具 撤銷 ${n}」。`,
    `${ctx.origin}/widget/v1?t=${token}`,
  ];
}
