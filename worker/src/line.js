// LINE Messaging API：簽章驗證、reply（免費）、push（計入每月額度）

const enc = new TextEncoder();

function apiBase(env) {
  return env.LINE_API_BASE || "https://api.line.me";
}

export async function verifySignature(secret, body, signature) {
  if (!secret || !signature) return false;
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  let bin = "";
  for (const b of mac) bin += String.fromCharCode(b);
  const expected = btoa(bin);
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

async function call(env, path, payload) {
  const res = await fetch(apiBase(env) + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text();
    console.error(`LINE ${path} 失敗 ${res.status}: ${body}`);
  }
  return { ok: res.ok, status: res.status };
}

// LINE 單則文字上限 5000 字
const clip = (t) => (t.length > 4900 ? t.slice(0, 4900) + "…" : t);

/** 文字訊息，可附快速回覆按鈕（最多 13 個） */
export function textMsg(text, quickItems = []) {
  const msg = { type: "text", text: clip(text) };
  if (quickItems.length) msg.quickReply = { items: quickItems.slice(0, 13) };
  return msg;
}

/** 快速回覆：按下後送出 postback（displayText 會以使用者名義顯示在聊天室） */
export function quickPostback(label, data, displayText) {
  return {
    type: "action",
    action: { type: "postback", label: label.slice(0, 20), data: JSON.stringify(data), displayText },
  };
}

/** 快速回覆：按下後直接送出一段文字 */
export function quickText(label, text) {
  return { type: "action", action: { type: "message", label: label.slice(0, 20), text } };
}

/** 快速回覆：按下後開啟網址（例如小程式連結） */
export function quickUri(label, uri) {
  return { type: "action", action: { type: "uri", label: label.slice(0, 20), uri } };
}

/** 回覆使用者：不計入每月推播額度。msgs 可以是字串或訊息物件（最多 5 則） */
export function reply(env, replyToken, msgs) {
  const messages = (Array.isArray(msgs) ? msgs : [msgs])
    .map((m) => (typeof m === "string" ? textMsg(m) : m))
    .slice(0, 5);
  return call(env, "/v2/bot/message/reply", { replyToken, messages }).then((r) => r.ok);
}

/** 主動推播：計入每月額度（群組按人數計），多則合併成一則送出。回傳 { ok, status }；網路錯誤 status 為 0 */
export async function push(env, to, texts) {
  if (!texts.length) return { ok: true, status: 200 };
  try {
    return await call(env, "/v2/bot/message/push", {
      to,
      messages: [{ type: "text", text: clip(texts.join("\n")) }],
    });
  } catch (e) {
    console.error("LINE push 網路錯誤：", e);
    return { ok: false, status: 0 };
  }
}

/** 本月推播額度與已用量（唯讀、不計額度）；拿不到回傳 null */
export async function getQuota(env) {
  const headers = { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` };
  try {
    const [q, c] = await Promise.all([
      fetch(apiBase(env) + "/v2/bot/message/quota", { headers }),
      fetch(apiBase(env) + "/v2/bot/message/quota/consumption", { headers }),
    ]);
    if (!q.ok || !c.ok) {
      console.error(`LINE 額度查詢失敗 ${q.status}/${c.status}`);
      return null;
    }
    const quota = await q.json();
    const used = (await c.json()).totalUsage ?? 0;
    return { type: quota.type, limit: quota.type === "limited" ? quota.value : null, used };
  } catch (e) {
    console.error("LINE 額度查詢錯誤：", e);
    return null;
  }
}

/** 取得成員的顯示名稱（群組 / 多人聊天室 / 一對一）；拿不到回傳 null。不佔推播額度 */
export async function getMemberName(env, chatId, userId) {
  if (!userId) return null;
  const path = chatId.startsWith("C") ? `/v2/bot/group/${chatId}/member/${userId}`
    : chatId.startsWith("R") ? `/v2/bot/room/${chatId}/member/${userId}`
    : `/v2/bot/profile/${userId}`;
  try {
    const res = await fetch(apiBase(env) + path, { headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` } });
    if (!res.ok) return null;
    return (await res.json()).displayName ?? null;
  } catch {
    return null;
  }
}

/** 成員資料：{ status, name }。status 404＝LINE 說這個人不在聊天室裡；查不到（網路、額度）status 是 0 */
export async function memberProfile(env, chatId, userId) {
  const path = chatId.startsWith("C") ? `/v2/bot/group/${chatId}/member/${userId}`
    : chatId.startsWith("R") ? `/v2/bot/room/${chatId}/member/${userId}`
    : `/v2/bot/profile/${userId}`;
  try {
    const res = await fetch(apiBase(env) + path, { headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` } });
    if (!res.ok) return { status: res.status, name: null };
    return { status: 200, name: (await res.json()).displayName ?? null };
  } catch {
    return { status: 0, name: null };
  }
}

/** 群組名稱或個人顯示名稱；多人聊天室沒有名稱、或拿不到時回傳 null。不佔推播額度 */
export async function getChatName(env, chatId) {
  if (chatId.startsWith("R")) return null;
  const path = chatId.startsWith("C") ? `/v2/bot/group/${chatId}/summary` : `/v2/bot/profile/${chatId}`;
  try {
    const res = await fetch(apiBase(env) + path, { headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` } });
    if (!res.ok) return null;
    const body = await res.json();
    return body.groupName ?? body.displayName ?? null;
  } catch {
    return null;
  }
}

/** 聊天室人數（群組 / 多人聊天室；一對一＝1）；拿不到回傳 null。不佔推播額度 */
export async function getMemberCount(env, chatId) {
  if (!chatId.startsWith("C") && !chatId.startsWith("R")) return 1;
  const path = `/v2/bot/${chatId.startsWith("C") ? "group" : "room"}/${chatId}/members/count`;
  try {
    const res = await fetch(apiBase(env) + path, { headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` } });
    if (!res.ok) return null;
    const n = (await res.json()).count;
    return Number.isInteger(n) ? n : null;
  } catch {
    return null;
  }
}

/** 下載使用者傳來的圖片（原圖與預覽圖） */
export async function getContent(env, messageId, preview = false) {
  const base = env.LINE_DATA_BASE || "https://api-data.line.me";
  const res = await fetch(`${base}/v2/bot/message/${messageId}/content${preview ? "/preview" : ""}`, {
    headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
  });
  if (!res.ok) throw new Error(`下載圖片失敗 HTTP ${res.status}`);
  return { body: await res.arrayBuffer(), type: res.headers.get("Content-Type") || "image/jpeg" };
}

/** 「輸入中…」動畫（只有一對一聊天有效） */
export function showLoading(env, chatId, seconds = 20) {
  return call(env, "/v2/bot/chat/loading/start", { chatId, loadingSeconds: seconds }).then((r) => r.ok, () => false);
}

export function imageMsg(url, previewUrl = url) {
  return { type: "image", originalContentUrl: url, previewImageUrl: previewUrl };
}

/** 快速回覆：開相機 / 相簿 */
export const quickCamera = () => ({ type: "action", action: { type: "camera", label: "📷 拍照" } });
export const quickCameraRoll = () => ({ type: "action", action: { type: "cameraRoll", label: "🖼 相簿" } });

/**
 * 快速回覆：LINE 內建日期時間選擇器。選好後送出 postback（data 照樣帶，params.date / time / datetime 是選的值）。
 * mode: "date" | "time" | "datetime"；initial / min / max 為沒有時區的字串（例 2026-12-08T08:00）
 */
export function quickDatetime(label, data, { mode = "datetime", initial, min, max } = {}) {
  const action = { type: "datetimepicker", label: label.slice(0, 20), data: JSON.stringify(data), mode };
  if (initial) action.initial = initial;
  if (min) action.min = min;
  if (max) action.max = max;
  return { type: "action", action };
}
