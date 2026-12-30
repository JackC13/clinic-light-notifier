// LINE 小程式（LIFF）的身分驗證
//
//   聊天室連結：機器人在聊天室裡發出 https://liff.line.me/<LIFF_ID>?c=<token>&v=notes|expense
//     token = base64url(JSON {c: chatId, e: 到期秒數}) + "." + base64url(HMAC-SHA256)
//     簽章金鑰：secret APP_SIGNING_KEY（沒設就用 LINE_CHANNEL_SECRET），效期 30 天（「公告卡」的置頂連結 10 年）
//   API 呼叫：Authorization: Bearer <LIFF ID token>、X-Chat-Token: <聊天室 token>
//     ID token 交給 LINE 驗證（POST /oauth2/v2.1/verify，client_id = LINE_LOGIN_CHANNEL_ID）
//
// 設定（都沒設時小程式顯示「還沒設定」，不影響機器人）：
//   LIFF_ID、LINE_LOGIN_CHANNEL_ID（wrangler.toml [vars] 或 secret 都可以）

import { familyChats, isInvited } from "./access.js";
import { memberProfile } from "./line.js";
import { chatSettings, DEFAULT_TZ } from "./tz.js";

export const TOKEN_TTL_MS = 30 * 86400_000;
// 置頂在群組公告的連結不能一個月就壞掉。token 只決定「看哪個聊天室」，不是通行證：
// 每次 API 呼叫仍要 LIFF ID token、聊天室仍在授權名單、本人現在仍是成員，所以效期長也不會讓外人看到資料
export const PINNED_TTL_MS = 3650 * 86400_000;
const RATE_LIMIT_PER_MIN = 90;
const ID_TOKEN_CACHE_MS = 5 * 60_000;

const enc = new TextEncoder();

const b64url = (bytes) => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const signingKey = (env) => String(env.APP_SIGNING_KEY || env.LINE_CHANNEL_SECRET || "");

/** LIFF_ID 與 LINE_LOGIN_CHANNEL_ID 都有、而且有簽章金鑰，小程式才算設定好 */
export const appConfigured = (env) => Boolean(env.LIFF_ID && env.LINE_LOGIN_CHANNEL_ID && signingKey(env));

async function hmac(env, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(signingKey(env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  // 加前綴：這把金鑰簽出來的東西只能當作聊天室 token 用
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`liff-chat.${data}`)));
}

/** 簽一個聊天室 token（預設 30 天） */
export async function signChatToken(env, chatId, now = Date.now(), ttl = TOKEN_TTL_MS) {
  const payload = b64url(enc.encode(JSON.stringify({ c: chatId, e: Math.floor((now + ttl) / 1000) })));
  return `${payload}.${b64url(await hmac(env, payload))}`;
}

/** 驗證聊天室 token；回傳 { chatId } 或 { error: "bad_token" | "expired" } */
export async function verifyChatToken(env, token, now = Date.now()) {
  const [payload, sig, ...rest] = String(token ?? "").split(".");
  if (!payload || !sig || rest.length || !signingKey(env)) return { error: "bad_token" };
  let body;
  try {
    const expected = await hmac(env, payload);
    const got = unb64url(sig);
    if (got.length !== expected.length) return { error: "bad_token" };
    let diff = 0;
    for (let i = 0; i < got.length; i++) diff |= got[i] ^ expected[i];
    if (diff !== 0) return { error: "bad_token" };
    body = JSON.parse(new TextDecoder().decode(unb64url(payload)));
  } catch {
    return { error: "bad_token" };
  }
  if (typeof body?.c !== "string" || !body.c || !Number.isFinite(body.e)) return { error: "bad_token" };
  if (body.e * 1000 < now) return { error: "expired" };
  return { chatId: body.c };
}

/** 聊天室裡發出去的連結：v = "notes" | "expense" */
export async function appLink(env, chatId, view, now = Date.now(), ttl = TOKEN_TTL_MS) {
  if (!appConfigured(env)) return null;
  const c = await signChatToken(env, chatId, now, ttl);
  return `https://liff.line.me/${encodeURIComponent(env.LIFF_ID)}?c=${c}&v=${view}`;
}

// ── LIFF ID token ──

const idCache = new Map();   // 同一個 isolate 內暫存驗證結果，不要每個 API 都問一次 LINE

/** 交給 LINE 驗證 ID token；回傳 { sub, name } 或 null */
export async function verifyIdToken(env, idToken, now = Date.now()) {
  if (!idToken || idToken.length > 4096) return null;
  const cached = idCache.get(idToken);
  if (cached && cached.until > now && cached.exp * 1000 > now) return cached.user;
  try {
    const res = await fetch(`${env.LINE_API_BASE || "https://api.line.me"}/oauth2/v2.1/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ id_token: idToken, client_id: String(env.LINE_LOGIN_CHANNEL_ID) }).toString(),
    });
    if (!res.ok) return null;
    const b = await res.json();
    // 再自己檢查一次，不全靠對方：對象、到期、帳號
    if (!b?.sub || String(b.aud) !== String(env.LINE_LOGIN_CHANNEL_ID) || !(b.exp * 1000 > now)) return null;
    const user = { sub: String(b.sub), name: b.name ? String(b.name) : null };
    if (idCache.size > 500) idCache.clear();
    idCache.set(idToken, { user, exp: b.exp, until: now + ID_TOKEN_CACHE_MS });
    return user;
  } catch (e) {
    console.error("LIFF ID token 驗證失敗:", e);
    return null;
  }
}

export const __clearIdCacheForTest = () => idCache.clear();

// ── 每個人每分鐘的呼叫上限（寫在 kv 表，每個人每分鐘一列，舊的順便清掉） ──

// 回應不用等的寫入：交給 waitUntil（沒有 exec 時就直接等）
export async function background(exec, work) {
  const p = work.catch((e) => console.error("app 背景工作失敗:", e));
  if (exec?.waitUntil) exec.waitUntil(p); else await p;
}

async function rateLimited(env, userId, now, exec) {
  const minute = Math.floor(now / 60_000);
  const key = `rl:${userId}:${minute}`;
  const db = env.DB;
  const row = await db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, '1', ?)
     ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1, updated_at = excluded.updated_at
     RETURNING value`,
  ).bind(key, now).first();
  const n = parseInt(row?.value ?? "1", 10);
  if (n === 1) await background(exec, db.prepare("DELETE FROM kv WHERE key LIKE ? AND key != ?").bind(`rl:${userId}:%`, key).run());
  return n > RATE_LIMIT_PER_MIN;
}

/**
 * API 請求的身分檢查。成功回傳 { ctx }（ctx 跟聊天指令的 ctx 同形，可以直接丟給既有函式）；
 * 失敗回傳 { status, error }：
 *   503 not_configured｜401 no_login / bad_token / expired｜403 forbidden / not_member（不是本人／不在群組）｜503 member_check_failed｜429 rate_limited
 */
export async function authenticate(request, env, now = Date.now(), exec) {
  if (!appConfigured(env)) return { status: 503, error: "not_configured" };

  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const user = await verifyIdToken(env, bearer, now);
  if (!user) return { status: 401, error: "no_login" };

  const t = await verifyChatToken(env, request.headers.get("x-chat-token"), now);
  if (t.error) return { status: 401, error: t.error };
  const chatId = t.chatId;

  // 授權名單：ALLOWED_CHAT_IDS ∪ 邀請碼加入的聊天室。其他聊天室一律拒絕
  const invited = !familyChats(env).includes(chatId);
  const [allowed, member] = await Promise.all([invited ? isInvited(env, chatId) : true, checkMember(env, chatId, user, now)]);
  if (!allowed) return { status: 403, error: "forbidden" };
  if (member.denied) return member.denied;
  if (member.name) {
    await background(exec, env.DB.prepare("INSERT OR IGNORE INTO members (chat_id, user_id, name, updated_at) VALUES (?, ?, ?, ?)")
      .bind(chatId, user.sub, member.name, now).run());
  }
  // 通過身分檢查才計次、讀設定（兩個查詢互不相干，一起問）
  const [limited, settings] = await Promise.all([rateLimited(env, user.sub, now, exec), chatSettings(env, chatId)]);
  if (limited) return { status: 429, error: "rate_limited" };

  const ctx = { env, chatId, userId: user.sub, now, isDirect: chatId.startsWith("U"), invited, canPush: false, origin: new URL(request.url).origin, tz: settings?.timezone || DEFAULT_TZ };
  if (settings) ctx.currency = settings.currency || null;     // ledger 的 currencyOf 直接用，不用再查一次
  return { ctx, user };
}

const MEMBER_CACHE_MS = 5 * 60_000;
const memberCache = new Map();   // 同一個 isolate 內：確認過是成員的，5 分鐘內不用再問
export const __clearMemberCacheForTest = () => memberCache.clear();

/**
 * 這個人現在可以用這個聊天室嗎？可以＝{}（剛問到名字時 { name }），否則 { denied: { status, error } }
 *   一對一：LINE 帳號要就是聊天室本人
 *   群組／多人聊天室：問 LINE 的成員資料 API（免費）。404＝不是成員（含已退出）；
 *   問不到（網路、5xx、429）先擋下請對方再試，不能因此放行
 */
export async function checkMember(env, chatId, user, now) {
  const deny = (status, error) => ({ denied: { status, error } });
  if (chatId.startsWith("U")) return chatId === user.sub ? {} : deny(403, "not_member");
  const key = `${chatId}|${user.sub}`;
  if (memberCache.get(key) > now) return {};
  const profile = await memberProfile(env, chatId, user.sub);
  if (profile.status === 404) return deny(403, "not_member");
  if (profile.status !== 200) return deny(503, "member_check_failed");
  if (memberCache.size > 500) memberCache.clear();
  memberCache.set(key, now + MEMBER_CACHE_MS);
  return { name: profile.name ?? user.name };
}
