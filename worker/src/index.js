// 看診燈號 LINE 機器人（Cloudflare Worker，臺大醫院）
//   fetch     : 接收 LINE webhook，處理群組指令與按鈕
//   scheduled : 每分鐘檢查到期的追蹤，抓燈號、推播

import { parseCommand, parseBulkDone, fixZhuyin, HELP, NOTE_HELP, NOTE_CATEGORIES, AI_HELP } from "./commands.js";
import { verifySignature, reply, push, textMsg, quickPostback, quickText, quickDatetime, getContent, imageMsg, quickCamera, quickCameraRoll, showLoading, getQuota } from "./line.js";
import { aiProvider, chat, parseAiOutput, parseLocalTime, buildSystemPrompt, transcribe, toBase64 } from "./ai.js";
import {
  HOSPITALS, AMPM, hospitalName, currentAmpm, fetchTable, fetchDetail, diagnose, parseDetailUrl, detailUrl, baseUrl,
} from "./ntuh.js";
import { loadConfig, onReading, onFailure, onDetail, isExpired, title, keepIfWaiting, CHECKIN_NOTE } from "./monitor.js";
import { formatWhen, parseWhen } from "./when.js";
import { datetimeOpts, parsePickedDatetime } from "./picker.js";
import { chatTimezone, dayIn, zoneName, zoneNote } from "./tz.js";
import { logHistory, memberName, historyReply, recentHistoryText } from "./history.js";
import {
  familyChats, isInvited, invitedPush, invitedAiLimit, parseInvite, isRightCode, tryJoin,
  authList, authRemove, mutedChats, PUSH_OFF,
} from "./access.js";
import {
  expAdd, expDelete, expEdit, expQuery, expHelp, currencyCmd, monthTotal, dayPhotoAsk, dayPhotoOnImage, dayPhotoCaption,
  dayPhotoDelete, dayPhotoShow, dayPhotoList, dayPhotoById, cleanupPhotos, expSetDay, dayPhotoPicked, timezoneCmd,
} from "./ledger.js";
import { announcePreview, announceAnswer, isAdmin, ANNOUNCE_TTL } from "./announce.js";
import { userReport, reportList, reportError, cleanupReports } from "./report.js";
import { insertNumbered, refWhere } from "./seq.js";
import { appConfigured, appLink, PINNED_TTL_MS } from "./appauth.js";
import { appPage } from "./appui.js";
import { handleAppApi } from "./appapi.js";
import { handleWidget, handleWidgetSetup, widgetCmd } from "./widget.js";
import { MAX_NOTES_PER_CHAT, MAX_REMINDERS_PER_CHAT, MAX_REMIND_AHEAD, catOf, noteLabel, noteHist, deleteImages, cleanupNoteUndo } from "./notes.js";
import { saveImage, measureImages } from "./storage.js";
import { captureOptions, looksLikeNote, buildCapturePrompt, parseCapture, captureQuota } from "./capture.js";

const MAX_ACTIVE_PER_CHAT = 10;
const MAX_PER_TICK = 30;
const PENDING_TTL = 10 * 60_000;
const BULK_TTL = 5 * 60_000;             // 整類完成的確認卡有效時間

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") return new Response("clinic-light-bot OK");
    if (url.pathname === "/app" || url.pathname === "/app/") {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
      return appPage(request, env);
    }
    if (url.pathname.startsWith("/app/api/")) return handleAppApi(request, env, ctx);
    if (url.pathname === "/widget/v1") return handleWidget(request, env, ctx);
    if (url.pathname === "/widget/setup") return handleWidgetSetup(request, env, ctx);
    const img = url.pathname.match(/^\/img\/([0-9a-f]{32}(?:_p)?)$/);
    if (request.method === "GET" && img) return serveImage(env, img[1]);
    if (request.method !== "POST" || url.pathname !== "/webhook") return new Response("Not found", { status: 404 });

    const body = await request.text();
    const ok = await verifySignature(env.LINE_CHANNEL_SECRET, body, request.headers.get("x-line-signature"));
    if (!ok) return new Response("Bad signature", { status: 401 });

    let events = [];
    try {
      events = JSON.parse(body).events ?? [];
    } catch {
      return new Response("Bad JSON", { status: 400 });
    }
    // 先回 200 給 LINE，指令在背景處理
    ctx.waitUntil(Promise.allSettled(events.map((e) => handleEvent(e, env, url.origin, ctx)
      .catch((err) => { console.error("webhook 處理失敗:", err); return reportError({ env, exec: ctx }, "webhook", err); }))));
    return new Response("OK");
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env, Date.now(), ctx).catch((err) => {
      console.error("tick 失敗:", err);
      return reportError({ env, exec: ctx }, "tick", err);
    }));
  },
};

// ───────────────────────── 事件 ─────────────────────────

// ── Webhook 重送去重：同一個 webhookEventId 只處理一次（D1 kv 表，tick 會清掉 1 小時前的） ──
const EVENT_TTL = 3600_000;

async function seenEvent(env, event) {
  const id = event.webhookEventId;
  if (!id || !env.DB) return false;
  try {
    const r = await env.DB.prepare("INSERT OR IGNORE INTO kv (key, value, updated_at) VALUES (?, '1', ?)")
      .bind(`ev:${id}`, Date.now()).run();
    return r.meta.changes === 0;
  } catch (e) {
    console.error("事件去重失敗（照常處理）:", e);
    return false;
  }
}

async function handleEvent(event, env, origin, exec) {
  const src = event.source ?? {};
  const chatId = src.groupId ?? src.roomId ?? src.userId;
  if (!chatId || !event.replyToken) return;
  if (await seenEvent(env, event)) return;

  let cmd = null;
  const tz = await chatTimezone(env, chatId);
  if (event.type === "message" && event.message?.type === "text") {
    const m = event.message;
    // @機器人：把提及的文字拿掉，整句交給 AI
    const selfMention = m.mention?.mentionees?.find((x) => x.isSelf);
    if (selfMention) {
      const stripped = m.mention.mentionees
        .filter((x) => x.isSelf)
        .sort((a, b) => b.index - a.index)
        .reduce((t, x) => t.slice(0, x.index) + t.slice(x.index + x.length), m.text);
      cmd = parseBulkDone(fixZhuyin(stripped)) ?? { cmd: "ai", text: stripped.trim() };
    } else {
      cmd = parseCommand(m.text, Date.now(), tz);
      // 「公告」「小工具」只有管理者能用；別人打的當作一般文字（不透露有這個指令）
      if (["announce", "widget"].includes(cmd?.cmd) && !isAdmin(env, src.userId)) cmd = null;
      // 規則認不出、但看起來像要記的事：請 AI 判斷（群組、一對一都做；引用訊息的交給小弟）
      if (!cmd && !m.quotedMessageId && captureOptions(env) && looksLikeNote(m.text)) cmd = { cmd: "capture", text: m.text.trim() };
      // 一對一聊天：不是指令的話都交給 AI
      if (!cmd && src.type === "user" && aiProvider(env)) cmd = { cmd: "ai", text: m.text.trim() };
    }
    // 回覆（引用）某則訊息時，把被引用的訊息帶給 AI（例如引用一張照片說「小弟 幫我看」）
    if (cmd?.cmd === "ai" && m.quotedMessageId) cmd.quotedMessageId = m.quotedMessageId;
  }
  else if (event.type === "message" && event.message?.type === "image") cmd = { cmd: "image", messageId: event.message.id };
  else if (event.type === "message" && event.message?.type === "audio") {
    cmd = { cmd: "audio", messageId: event.message.id, duration: event.message.duration ?? 0 };
  }
  else if (event.type === "postback") {
    try {
      cmd = { cmd: "postback", data: JSON.parse(event.postback.data), params: event.postback.params ?? null };
    } catch {
      return;
    }
  }
  const code = event.type === "message" && event.message?.type === "text" ? parseInvite(event.message.text) : null;
  if (!cmd && !code) return;

  const family = familyChats(env);
  if (family.length === 0) {
    if (!cmd) return;
    if (cmd.cmd === "number" || cmd.cmd === "image" || cmd.cmd === "audio") return;
    if (cmd.cmd === "capture" && src.type !== "user") return;
    return reply(env, event.replyToken,
      `🔒 尚未設定授權聊天室。\n這個聊天室的 ID：\n${chatId}\n請加到 ALLOWED_CHAT_IDS 後重新部署。`);
  }
  // 授權名單 = ALLOWED_CHAT_IDS（家人）＋邀請碼加入的聊天室。其他聊天室只認邀請碼，其餘一律安靜、不送 AI
  const invited = !family.includes(chatId);
  if (invited && !(await isInvited(env, chatId))) {
    if (code) await tryJoin(env, { chatId, userId: src.userId, replyToken: event.replyToken, code, now: Date.now() });
    return;
  }
  // 已授權的聊天室又打一次邀請碼：回一聲就好，邀請碼不要送去 AI
  if (code && isRightCode(env, code)) return reply(env, event.replyToken, "✅ 這個聊天室已經可以使用了，輸入「說明」看用法");
  if (!cmd) return;

  const ctx = { env, origin, chatId, userId: src.userId ?? "", isDirect: src.type === "user", now: Date.now(), tables: new Map(), exec,
    invited, canPush: !invited || invitedPush(env), tz };
  let out;
  try {
    out = await runCommand(cmd, ctx);
  } catch (e) {
    console.error("指令處理失敗:", cmd.cmd, e);
    await reportError(ctx, "command", `${cmd.cmd}: ${e?.name}: ${e?.message}`);
    out = `❌ 發生錯誤：${e.message}`;
  }
  const notice = await takeQuotaNotice(env, chatId);
  if (notice) out = [...(Array.isArray(out) ? out : out ? [out] : []), notice].slice(-5);
  if (out && !(await reply(env, event.replyToken, out))) await reportError(ctx, "reply", "LINE reply 回覆失敗");
}

// ── 推播額度用完的提醒：push 回 429 就記旗標，下一次回覆（免費）時告知一次 ──
const QUOTA_NOTICE = "⚠️ 這個月 LINE 推播額度用完了，提醒和看診通知可能收不到";

async function flagQuotaExhausted(env, chatId, now) {
  await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, '1', ?)")
    .bind(`quota_notice:${chatId}`, now).run();
}

async function takeQuotaNotice(env, chatId) {
  try {
    const key = `quota_notice:${chatId}`;
    const r = await env.DB.prepare("DELETE FROM kv WHERE key = ?").bind(key).run();
    return r.meta.changes ? QUOTA_NOTICE : null;
  } catch (e) {
    console.error("額度提醒旗標讀取失敗:", e);
    return null;
  }
}

/** 會用到推播的操作（看診追蹤、定時提醒）；帶日期的記事和 AI 動作另外在各自的地方擋 */
function needsPush(cmd) {
  if (cmd.cmd === "postback") return ["h", "p", "s", "rpick", "rtime", "nrem"].includes(cmd.data?.a);
  return ["add", "addUrl", "guide", "remind", "remindAsk"].includes(cmd.cmd);
}

async function runCommand(cmd, ctx) {
  if (!ctx.canPush && needsPush(cmd)) return PUSH_OFF;
  // 授權名單、回報列表看得到別的聊天室：只有管理者本人（受邀聊天室裡也不給看）
  if (["authList", "authRemove", "reportList"].includes(cmd.cmd) && (ctx.invited || !isAdmin(ctx.env, ctx.userId))) {
    return ctx.env.ADMIN_USER_ID ? "🔒 這個指令只有管理者本人可以用" : "🔒 這個指令只有管理者可以用（還沒設定 ADMIN_USER_ID）";
  }
  switch (cmd.cmd) {
    case "report": return userReport(ctx, cmd.text, await memberName(ctx.env, ctx.chatId, ctx.userId));
    case "reportList": return reportList(ctx);
    case "timezone": return timezoneCmd(cmd, ctx);
    case "authList": return authList(ctx);
    case "authRemove": return authRemove(cmd.id, ctx);
    case "announce": return announcePreview(cmd.text, ctx);
    case "widget": return widgetCmd(cmd, ctx);
    case "help": return textMsg(ctx.canPush ? HELP : `${PUSH_OFF}\n\n${HELP}`, [quickText("☰ 選單", "選單"), quickText("📝 記事說明", "記事 說明"), quickText("💰 花費說明", "花費 說明")]);
    case "noteHelp": return textMsg(NOTE_HELP, [
      quickText("📝 看記事", "記事"), quickText("🛒 買什麼", "記事 買"), quickText("🎒 帶什麼", "記事 帶"),
      quickText("✈️ 出國", "記事 出國"), quickText("☰ 選單", "選單"),
    ]);
    case "menu": return menuCard(ctx);
    case "app": return appCard(ctx);
    case "pinCard": return pinCard(ctx);
    case "usage": return `❓ ${cmd.reason}\n\n輸入「說明」看完整用法`;
    case "list": return listReply(ctx);
    case "cancel": return cancel(cmd, ctx);
    case "lookup": return lookup(cmd, ctx);
    case "add": return addByDoctor(cmd, ctx);
    case "guide": return guide(cmd, ctx);
    case "addUrl": return addByUrl(cmd, ctx);
    case "number": return answerNumber(cmd.number, ctx);
    case "postback": return onPostback(cmd.data, ctx, cmd.params);
    case "notes": return notesReply(ctx, null, [], cmd.category ?? null);
    case "noteAdd": return noteAdd(cmd, ctx);
    case "noteDone": return noteDone({ ...cmd, ids: cmd.ids.slice(0, 20) }, ctx);
    case "quota": return quotaReply(ctx);
    case "noteClear": return noteClear(cmd, ctx);
    case "noteBulkDone": return noteBulkAsk(cmd, ctx);
    case "noteEdit": return noteEdit(cmd, ctx);
    case "delete": return deleteByIds(cmd.ids, ctx);
    case "label": return setLabel(cmd, ctx);
    case "ai": return aiChat(cmd, ctx);
    case "capture": return capture(cmd, ctx);
    case "remind": return remind(cmd, ctx);
    case "remindAsk": return remindAsk(cmd, ctx);
    case "remindList": return remindList(ctx);
    case "remindCancel": return remindCancel(cmd.id, ctx);
    case "expAdd": return expAdd(cmd, ctx);
    case "expDelete": return expDelete({ num: cmd.id }, ctx);
    case "expEdit": return expEdit(cmd, ctx);
    case "expQuery": return expQuery(cmd, ctx);
    case "expHelp": return expHelp();
    case "currency": return currencyCmd(cmd, ctx);
    case "dayPhotoAsk": return dayPhotoAsk(cmd, ctx);
    case "dayPhotoList": return dayPhotoList(cmd, ctx);
    case "dayPhotoShow": return dayPhotoShow(cmd, ctx);
    case "dayPhotoCaption": return dayPhotoCaption(cmd, ctx);
    case "dayPhotoDelete": return dayPhotoDelete(cmd, ctx);
    case "photoAsk": return photoAsk({ num: cmd.id }, ctx);
    case "photoShow": return photoShow({ num: cmd.id }, ctx);
    case "image": return onImage(cmd, ctx);
    case "audio": return onVoice(cmd, ctx);
    case "history": return historyReply(ctx, cmd);
    case "diagnose": {
      const hosp = cmd.hosp ?? "CH";
      const ampm = cmd.ampm ?? currentAmpm(ctx.now);
      const trace = await diagnose(ctx.env, hosp, ampm);
      return [`🩺 診斷：${hospitalName(hosp)} ${AMPM[ampm]}`, "", ...trace.map((l) => `・${l}`)].join("\n");
    }
  }
  return null;
}

// ───────────────────────── 查詢 ─────────────────────────

/** 同一次處理內，同院區同時段只抓一次 */
function getTable(ctx, hosp, ampm) {
  const key = `${hosp}|${ampm}`;
  if (!ctx.tables.has(key)) ctx.tables.set(key, fetchTable(ctx.env, hosp, ampm));
  return ctx.tables.get(key);
}

/** 同一次處理內，同一診的燈號頁只抓一次 */
function getDetail(ctx, hosp, sid) {
  const key = `detail|${hosp}|${sid}`;
  if (!ctx.tables.has(key)) ctx.tables.set(key, fetchDetail(ctx.env, hosp, sid));
  return ctx.tables.get(key);
}

/** 找某一診：先查院區列表；列表查不到（例如查詢頁暫時 520）時改用不需要 token 的個別燈號頁 */
async function findClinic(ctx, hosp, ampm, sid) {
  try {
    const table = await getTable(ctx, hosp, ampm);
    return table.clinics.find((x) => x.sid === sid) ?? null;
  } catch (e) {
    const d = await getDetail(ctx, hosp, sid).catch(() => null);
    if (!d) throw e;
    console.warn(`列表失敗（${e.message}），改用燈號頁`);
    return {
      sid, hosp, number: d.current, note: "", byCheckin: false, fromDetail: true,
      room: d.room.replace(/^\S+\s+/, "").replace(/\s+/g, ""), doctor: d.doctor || "（醫師）",
    };
  }
}

/** 加入追蹤時，從燈號頁判斷你目前的報到狀態 */
function initialCheckin(d, my) {
  const me = d?.statuses.find((s) => s.n === my);
  if (!me) return { state: null };
  if (me.status === "checkin" || me.status === "oncall") {
    const ahead = d.statuses.filter((s) => s.n !== my && (s.status === "checkin" || s.status === "oncall")).map((s) => s.n);
    return { state: "approx", ahead };
  }
  return { state: "no" };
}

function searchHospitals(env) {
  return String(env.SEARCH_HOSPITALS ?? "CH,T0").split(",").map((s) => s.trim()).filter(Boolean);
}

const normName = (s) => String(s).replace(/\(代\)|（代）|\s/g, "");

/** 用醫師名找門診。沒指定院區 / 時段時，查 SEARCH_HOSPITALS 的所有時段（目前時段優先） */
async function search(ctx, { hosp, ampm, doctor }) {
  const hosps = hosp ? [hosp] : searchHospitals(ctx.env);
  const cur = currentAmpm(ctx.now);
  const ampms = ampm ? [ampm] : [cur, ...[1, 2, 3].filter((p) => p !== cur)];
  const combos = hosps.flatMap((h) => ampms.map((p) => [h, p]));
  const settled = await Promise.allSettled(combos.map(([h, p]) => getTable(ctx, h, p)));

  const q = normName(doctor);
  const matches = [];
  const errors = [];
  settled.forEach((r, i) => {
    const [h, p] = combos[i];
    if (r.status === "rejected") return errors.push(`${hospitalName(h)}${AMPM[p]}：${r.reason.message}`);
    for (const c of r.value.clinics) if (normName(c.doctor).includes(q)) matches.push({ ...c, hosp: h, ampm: p });
  });
  return { matches, errors, hosps, ampms };
}

const where = (c) => `${hospitalName(c.hosp)} ${AMPM[c.ampm]} ${c.room}`;
const status = (c) => (c.number === null ? "尚未開始看診" : `目前 ${c.number} 號`) + (c.note ? `（${c.note}）` : "");
const pickLabel = (c) => `${hospitalName(c.hosp).slice(0, 2)}${AMPM[c.ampm]} ${c.room} ${c.doctor}`;

function notFound(doctor, { errors, hosps, ampms }) {
  const scope = `${hosps.map(hospitalName).join("、")}（${ampms.map((p) => AMPM[p]).join("、")}）`;
  const lines = [`🔍 今天在 ${scope} 找不到「${doctor}」的門診。`];
  if (errors.length) lines.push("", "⚠️ 部分查詢失敗：", ...errors);
  lines.push("", "可以指定院區，例如：追蹤 25 總院 醫師名", "或輸入「追蹤」用按鈕選");
  return lines.join("\n");
}

async function lookup(cmd, ctx) {
  const res = await search(ctx, cmd);
  if (!res.matches.length) return notFound(cmd.doctor, res);
  const lines = res.matches.map((c) => `${c.doctor}｜${where(c)}\n  ${status(c)}`);
  const quick = res.matches.map((c) =>
    quickPostback(`追蹤 ${pickLabel(c)}`, { a: "s", h: c.hosp, p: c.ampm, s: c.sid }, `追蹤 ${c.doctor} ${c.room}`));
  return textMsg(["🔎 目前燈號", "", ...lines].join("\n"), quick);
}

// ───────────────────────── 新增追蹤 ─────────────────────────

async function addByDoctor(cmd, ctx) {
  const res = await search(ctx, cmd);
  if (!res.matches.length) return notFound(cmd.doctor, res);

  if (res.matches.length === 1) {
    const c = res.matches[0];
    if (cmd.number) return addTracking(ctx, { hosp: c.hosp, ampm: c.ampm, sid: c.sid, number: cmd.number });
    return askNumber(ctx, c, null);
  }
  // 同一位醫師今天有好幾診：用按鈕選
  const quick = res.matches.map((c) =>
    quickPostback(pickLabel(c), { a: "s", h: c.hosp, p: c.ampm, s: c.sid, n: cmd.number }, `選擇 ${c.doctor} ${where(c)}`));
  const lines = res.matches.map((c) => `・${where(c)} ${c.doctor}｜${status(c)}`);
  return textMsg([`找到 ${res.matches.length} 診，請選擇：`, ...lines].join("\n"), quick);
}

async function addByUrl(cmd, ctx) {
  const info = parseDetailUrl(cmd.url);
  if (!info || info.host !== new URL(baseUrl(ctx.env)).hostname) {
    return "❌ 請貼臺大醫院的燈號頁網址（含 ServiceIDSE=…）";
  }
  const cur = currentAmpm(ctx.now);
  for (const p of [cur, ...[1, 2, 3].filter((x) => x !== cur)]) {
    let table;
    try {
      table = await getTable(ctx, info.hosp, p);
    } catch {
      continue;
    }
    const c = table.clinics.find((x) => x.sid === info.sid);
    if (!c) continue;
    const clinic = { ...c, hosp: info.hosp, ampm: p };
    if (cmd.number) return addTracking(ctx, { hosp: info.hosp, ampm: p, sid: info.sid, number: cmd.number, label: cmd.label });
    return askNumber(ctx, clinic, cmd.label);
  }
  return "❌ 今天的看診列表中找不到這一診（網址可能不是今天的）";
}

/** 按鈕流程：院區 → 時段 → 診 */
async function guide(cmd, ctx) {
  const n = cmd.number ?? undefined;
  if (!cmd.hosp) {
    const quick = HOSPITALS.map((h) => quickPostback(h.name, { a: "h", h: h.code, n }, h.name));
    return textMsg("🏥 請選擇院區\n（也可以直接輸入：追蹤 25 醫師名）", quick);
  }
  if (!cmd.ampm) {
    const cur = currentAmpm(ctx.now);
    const quick = [1, 2, 3].map((p) =>
      quickPostback(`${AMPM[p]}${p === cur ? "（現在）" : ""}`, { a: "p", h: cmd.hosp, p, n }, `${hospitalName(cmd.hosp)} ${AMPM[p]}`));
    return textMsg(`${hospitalName(cmd.hosp)}：請選擇時段`, quick);
  }
  const table = await getTable(ctx, cmd.hosp, cmd.ampm);
  if (!table.clinics.length) return `${hospitalName(cmd.hosp)} ${AMPM[cmd.ampm]} 目前查不到門診。`;
  return clinicsFlex(table.clinics, cmd.hosp, cmd.ampm, n);
}

function clinicsFlex(clinics, hosp, ampm, n) {
  const PER = 10;
  const list = clinics.slice(0, PER * 12); // carousel 最多 12 頁
  const pages = [];
  for (let i = 0; i < list.length; i += PER) pages.push(list.slice(i, i + PER));
  const head = `${hospitalName(hosp)} ${AMPM[ampm]}`;
  const bubbles = pages.map((page, i) => ({
    type: "bubble",
    size: "kilo",
    header: {
      type: "box", layout: "vertical", paddingBottom: "sm",
      contents: [
        { type: "text", text: head, weight: "bold", size: "md" },
        { type: "text", text: `第 ${i + 1}/${pages.length} 頁・右側為目前燈號・※ 依報到順序`, size: "xxs", color: "#888888", wrap: true },
      ],
    },
    body: {
      type: "box", layout: "vertical", spacing: "xs", paddingTop: "none",
      contents: page.map((c) => ({
        type: "button", style: "secondary", height: "sm",
        action: {
          type: "postback",
          label: `${c.room} ${c.doctor} ${c.number ?? "－"}${c.byCheckin ? " ※" : ""}`.slice(0, 40),
          data: JSON.stringify({ a: "s", h: hosp, p: ampm, s: c.sid, n }),
          displayText: `選擇 ${c.room} ${c.doctor}`,
        },
      })),
    },
  }));
  const more = clinics.length > list.length ? `（只列前 ${list.length} 診，其餘請用醫師名搜尋）` : "";
  return [
    { type: "flex", altText: `${head} 共 ${clinics.length} 診，請選擇`, contents: { type: "carousel", contents: bubbles } },
    `👆 ${head} 共 ${clinics.length} 診，左右滑動選擇${more}`,
  ];
}

/** 用內部 id 找這個聊天室的那一列，找到才交給原本以編號運作的處理；找不到就說已經沒有了 */
async function byId(table, id, ctx, fn, gone) {
  const row = await ctx.env.DB.prepare(`SELECT num FROM ${table} WHERE id = ? AND chat_id = ?`).bind(Number(id), ctx.chatId).first();
  return row ? fn(row.num) : gone;
}

async function onPostback(d, ctx, params = null) {
  if (d.a === "h") return guide({ hosp: d.h, number: d.n }, ctx);
  if (d.a === "p") return guide({ hosp: d.h, ampm: d.p, number: d.n }, ctx);
  if (d.a === "photo") return photoAsk({ id: Number(d.id) }, ctx);
  if (d.a === "hint") return HINTS[d.k] ?? null;
  if (d.a === "rpick") return remindPicked(d, params, ctx);
  if (d.a === "rtime") return remindReschedule(d, params, ctx);
  if (d.a === "nrem") return noteRemindPicked(d, params, ctx);
  if (d.a === "expday") return expSetDay(d, params, ctx);
  if (d.a === "dpday") return dayPhotoPicked(params, ctx);
  if (d.a === "expundo") return expDelete({ id: Number(d.id) }, ctx, true);
  if (d.a === "dphoto") return dayPhotoById(Number(d.id), ctx);
  if (d.a === "bulk") return noteBulkAnswer(d, ctx);
  if (d.a === "ann") return announceAnswer(d, ctx);
  // 按鈕帶內部 id：訊息留在聊天室很久，編號可能已被別的項目用掉，不能用編號
  if (d.a === "ndone") return byId("notes", d.id, ctx, (n) => noteDone({ ids: [n] }, ctx), "這筆記事已經完成或刪除了");
  if (d.a === "tcancel") return byId("trackings", d.id, ctx, (n) => cancel({ id: n }, ctx), "這筆追蹤已經取消或結束了");
  if (d.a === "rcancel") return byId("reminders", d.id, ctx, (n) => remindCancel(n, ctx), "這個提醒已經取消或發出了");
  if (d.a === "pshow") return photoShow({ id: Number(d.id) }, ctx);
  if (d.a === "undo" && Array.isArray(d.ids) && d.ids.length) {
    const ids = d.ids.map(Number).filter(Number.isInteger).slice(0, 20);
    const marks = ids.map(() => "?").join(",");
    const { results: rows } = await ctx.env.DB.prepare(`SELECT * FROM notes WHERE chat_id = ? AND id IN (${marks})`)
      .bind(ctx.chatId, ...ids).all();
    await deleteImages(ctx.env, rows);
    await logHistory(ctx, noteHist("undo", rows));
    const r = await ctx.env.DB.prepare(`DELETE FROM notes WHERE chat_id = ? AND id IN (${marks})`).bind(ctx.chatId, ...ids).run();
    return r.meta.changes ? "↩️ 已撤銷" : "已經刪除或完成了";
  }
  if (d.a === "s") {
    if (d.n) return addTracking(ctx, { hosp: d.h, ampm: d.p, sid: d.s, number: d.n });
    const c = await findClinic(ctx, d.h, d.p, d.s);
    if (!c) return "❌ 今天的列表中找不到這一診";
    return askNumber(ctx, { ...c, hosp: d.h, ampm: d.p }, null);
  }
  return null;
}

/** 選好診但還不知道號碼：記下來，等同一個人回覆號碼 */
async function askNumber(ctx, c, label) {
  await ctx.env.DB.prepare(
    `INSERT OR REPLACE INTO pending (chat_id, user_id, hosp, ampm, service_id, label, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(ctx.chatId, ctx.userId, c.hosp, c.ampm, c.sid, label, ctx.now + PENDING_TTL).run();
  return `👨‍⚕️ ${c.doctor}｜${where(c)}\n${status(c)}\n\n請輸入你的號碼（例如 25）`;
}

async function answerNumber(number, ctx) {
  const p = await ctx.env.DB.prepare("SELECT * FROM pending WHERE chat_id = ? AND user_id = ?")
    .bind(ctx.chatId, ctx.userId).first();
  if (!p || p.expires_at < ctx.now) return null; // 沒有待填號碼：一般數字訊息不理會
  await ctx.env.DB.prepare("DELETE FROM pending WHERE chat_id = ? AND user_id = ?").bind(ctx.chatId, ctx.userId).run();
  if (number <= 0) return "號碼必須大於 0";
  return addTracking(ctx, { hosp: p.hosp, ampm: p.ampm, sid: p.service_id, number, label: p.label });
}

async function addTracking(ctx, { hosp, ampm, sid, number, label = null }) {
  const c = await findClinic(ctx, hosp, ampm, sid);
  if (!c) return "❌ 今天的列表中找不到這一診";
  const clinic = { ...c, hosp, ampm };

  const rows = await activeRows(ctx);
  if (rows.length >= MAX_ACTIVE_PER_CHAT) return `❌ 最多同時追蹤 ${MAX_ACTIVE_PER_CHAT} 筆，請先取消一些`;
  const dup = rows.find((r) => r.service_id === sid && r.my_number === number);
  if (dup) return `ℹ️ 已經在追蹤了：${title(dup)}，${number} 號`;
  // 依報到順序的診不照號碼叫，不用號碼大小擋
  if (!c.byCheckin && c.number !== null && c.number >= number) {
    return c.number === number
      ? `🔔 ${c.doctor}｜${where(clinic)} 目前燈號就是你的 ${number} 號，請直接到診間（不需要追蹤）`
      : `⚠️ ${c.doctor}｜${where(clinic)} 目前燈號 ${c.number} 已超過你的 ${number} 號，請盡速到診間報到（沒有加入追蹤）`;
  }

  let detail = null;
  try {
    detail = await getDetail(ctx, hosp, sid);
  } catch (e) {
    console.warn("燈號頁讀取失敗", e.message);
  }
  const ci = initialCheckin(detail, number);

  // 加入時的回覆已經告知剩幾號：已跨過的門檻視為通知過，避免下一分鐘重複推播
  const remaining = c.byCheckin
    ? (ci.state === "approx" ? ci.ahead.length : Infinity)
    : c.number === null ? Infinity : number - c.number;
  const sent = loadConfig(ctx.env).thresholds.filter((th) => remaining <= th).join(",");

  const ins = await insertNumbered(ctx.env.DB, "trackings", ctx.chatId, {
    url: detailUrl(baseUrl(ctx.env), hosp, sid), my_number: number, label, hosp, ampm, service_id: sid, doctor: c.doctor, room: c.room,
    last_number: c.number, sent, by_checkin: c.byCheckin ? 1 : 0, checkin_state: ci.state,
    ahead: ci.ahead ? JSON.stringify(ci.ahead) : null, ahead_left: ci.ahead ? ci.ahead.length : null,
    fail_count: 0, fail_alerted: 0, drop_alerted: 0, created_at: ctx.now, next_check_at: ctx.now + 55_000,
  });
  const row = { id: ins.id, num: ins.num, doctor: c.doctor, room: c.room, hosp, ampm, label };
  await logHistory(ctx, [{ kind: "track", action: "add", ref_id: row.id, text: `${title(row)} ${number} 號` }]);

  const lines = [`✅ 已加入追蹤 ${title(row)}`, `你的號碼：${number}`];
  lines.push(c.number === null ? "目前尚未開始看診，開始後會通知"
    : c.byCheckin ? `目前燈號：${c.number}` : `目前燈號：${c.number}（還有 ${number - c.number} 號）`);
  if (ci.state === "no") lines.push(c.byCheckin ? "你目前：未報到（報到後開始計算前面還有幾位）" : "你目前：未報到");
  if (ci.state === "approx") {
    lines.push(c.byCheckin
      ? `你目前：已報到，前面最多 ${ci.ahead.length} 位（加入前就已報到，無法確定先後）`
      : "你目前：已報到");
  }
  if (c.byCheckin) lines.push("", "ℹ️ 此診依報到順序看診：會依「誰比你先報到」計算前面還有幾位，請盡早報到");
  const { results: bring } = await ctx.env.DB.prepare("SELECT text FROM notes WHERE chat_id = ? AND category = 'bring' ORDER BY id")
    .bind(ctx.chatId).all();
  if (bring.length) lines.push("", `🎒 記得帶：${bring.map((n) => n.text).join("、")}`);
  if (!label) lines.push("", `加備註：備註 ${row.num} 內容`);
  return lines.join("\n");
}

// ───────────────────────── 列表 / 取消 ─────────────────────────

async function activeRows(ctx) {
  const { results } = await ctx.env.DB.prepare("SELECT * FROM trackings WHERE chat_id = ? ORDER BY id").bind(ctx.chatId).all();
  return results;
}

function fmtTime(ms) {
  return new Date(ms).toLocaleTimeString("zh-TW", { timeZone: "Asia/Taipei", hour: "2-digit", minute: "2-digit", hour12: false });
}

async function listReply(ctx) {
  const rows = await activeRows(ctx);
  if (!rows.length) return "目前沒有追蹤中的看診。\n輸入「說明」看用法";
  const lines = [`📋 追蹤中 ${rows.length} 筆`];
  for (const r of rows) {
    const now = r.last_number === null ? "尚未開始看診" : `目前 ${r.last_number} 號`;
    let s;
    if (r.by_checkin) {
      s = r.checkin_state === "yes" || r.checkin_state === "approx"
        ? `${now}，已報到，前面${r.checkin_state === "approx" ? "最多" : "還有"} ${r.ahead_left ?? "?"} 位`
        : `${now}，未報到`;
    } else {
      s = r.last_number === null ? now : `${now}，剩 ${Math.max(r.my_number - r.last_number, 0)} 號`;
      if (r.checkin_state === "no") s += "，未報到";
    }
    const warn = (r.by_checkin ? "（依報到順序）" : "") + (r.fail_alerted ? "（⚠️ 讀取異常）" : "");
    lines.push("", title(r), `  你是 ${r.my_number} 號｜${s}${warn}｜${fmtTime(r.created_at)} 加入`);
  }
  const quick = rows.map((r) => quickPostback(`取消 #${r.num}`, { a: "tcancel", id: r.id }, `取消 ${r.num}`));
  return textMsg(lines.join("\n"), quick);
}

async function cancel(cmd, ctx) {
  const db = ctx.env.DB;
  if (cmd.all) {
    const { results: all } = await db.prepare("SELECT * FROM trackings WHERE chat_id = ?").bind(ctx.chatId).all();
    const r = await db.prepare("DELETE FROM trackings WHERE chat_id = ?").bind(ctx.chatId).run();
    await logHistory(ctx, all.map((t) => ({ kind: "track", action: "cancel", ref_id: t.id, text: `${title(t)} ${t.my_number} 號` })));
    return r.meta.changes ? `🗑 已取消全部 ${r.meta.changes} 筆追蹤` : "目前沒有追蹤中的看診";
  }
  const row = await db.prepare("SELECT * FROM trackings WHERE num = ? AND chat_id = ?").bind(cmd.id, ctx.chatId).first();
  if (!row) {
    const note = await db.prepare("SELECT id, text FROM notes WHERE num = ? AND chat_id = ?").bind(cmd.id, ctx.chatId).first();
    if (note) return textMsg(`追蹤裡沒有 #${cmd.id}。記事 #${cmd.id} 是「${note.text}」，要刪記事請用：刪除 ${cmd.id}`, [quickPostback(`🗑 刪除記事 #${cmd.id}`, { a: "ndone", id: note.id }, `刪除 ${cmd.id}`)]);
    return `找不到 #${cmd.id}，輸入「列表」查看編號`;
  }
  await db.prepare("DELETE FROM trackings WHERE id = ?").bind(row.id).run();
  await logHistory(ctx, [{ kind: "track", action: "cancel", ref_id: row.id, text: `${title(row)} ${row.my_number} 號` }]);
  return `🗑 已取消 ${title(row)}，${row.my_number} 號`;
}

// ───────────────────────── 選單卡片 ─────────────────────────

const HINTS = {
  ai: textMsg("🤖 開頭叫「小弟」（或辦事小弟、小幫手、AI），或在群組 @機器人：\n　小弟 明天要帶什麼？\n　辦事小弟 幫我記週五要買牛奶和吐司\n　小弟 小孩發燒 38 度要注意什麼？"),
  lookup: textMsg("🔎 直接輸入「燈號 醫師名」\n例：燈號 王小明"),
  track: textMsg("🩺 直接輸入「追蹤 號碼 醫師名」最快\n例：追蹤 25 王小明\n\n或用按鈕一步一步選：", [quickText("用按鈕選", "追蹤")]),
  expense: textMsg([
    "💰 直接打字就能記帳：",
    "　花 85 午餐　/　午餐 85　/　warehouse 32.5",
    "　昨天 午餐 85　/　12/5 加油 60",
    "　記帳 woolworths 牛奶、吐司 539台幣　（金額在哪都行，可帶幣別）",
    "　花 85 午餐 #小孩　（指定分類）",
    "",
    "查：花費　/　花費 上個月　/　花費 12/7",
    "收據、價目牌的照片：先說「照片」再傳（5 分鐘內都存到今天）",
    "完整用法：花費 說明",
  ].join("\n")),
  note: textMsg([
    "✏️ 直接打字就能記：",
    "　帶保鮮盒、買麵、買晚餐",
    "　記得帶健保卡",
    "　記得繳停車費",
    "　出國帶護照、轉接頭",
    "　明天帶月餅（前面加日期＝到時提醒）",
    "",
    "記下後可以按「📷 附圖」加照片",
    "完整用法：記事 說明",
  ].join("\n")),
};

// 配色：天空藍、白、項圈紅、鈴鐺黃
const THEME = {
  blue: "#0A9FE8",
  blueDark: "#0577B8",
  blueSoft: "#E3F4FD",
  red: "#E60033",
  yellow: "#FFD400",
  ink: "#12324A",
  muted: "#5B7A90",
};

async function menuCard(ctx) {
  const db = ctx.env.DB;
  const [t, n, spent, notesLink, expenseLink, reportLink, photosLink] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS c FROM trackings WHERE chat_id = ?").bind(ctx.chatId).first(),
    db.prepare("SELECT COUNT(*) AS c FROM notes WHERE chat_id = ?").bind(ctx.chatId).first(),
    monthTotal(ctx),
    appLink(ctx.env, ctx.chatId, "notes", ctx.now),
    appLink(ctx.env, ctx.chatId, "expense", ctx.now),
    appLink(ctx.env, ctx.chatId, "report", ctx.now),
    appLink(ctx.env, ctx.chatId, "photos", ctx.now),
  ]);

  const btn = (label, action, primary = false) => ({
    type: "button", height: "sm", flex: 1,
    style: primary ? "primary" : "secondary",
    color: primary ? THEME.blue : THEME.blueSoft,
    action: { label, ...action },
  });
  const msg = (label, text, primary) => btn(label, { type: "message", text }, primary);
  const hint = (label, k, primary) => btn(label, { type: "postback", data: JSON.stringify({ a: "hint", k }), displayText: label }, primary);
  const uri = (label, link, primary) => btn(label, { type: "uri", uri: link }, primary);
  const row = (...buttons) => ({ type: "box", layout: "horizontal", spacing: "sm", contents: buttons });
  const badge = (text) => ({
    type: "box", layout: "vertical", backgroundColor: THEME.yellow, cornerRadius: "xl",
    paddingStart: "md", paddingEnd: "md", paddingTop: "2px", paddingBottom: "2px", flex: 0,
    contents: [{ type: "text", text, size: "xxs", color: THEME.ink, weight: "bold" }],
  });
  const section = (title, badgeText) => ({
    type: "box", layout: "horizontal", margin: "lg", alignItems: "center",
    contents: [
      { type: "text", text: title, weight: "bold", size: "sm", color: THEME.ink, flex: 1 },
      badge(badgeText),
    ],
  });

  const bubble = {
    type: "bubble",
    size: "kilo",
    header: {
      type: "box", layout: "vertical", paddingAll: "none", backgroundColor: THEME.blue,
      contents: [
        {
          type: "box", layout: "horizontal", paddingAll: "md", alignItems: "center",
          contents: [
            {
              type: "box", layout: "vertical", flex: 1,
              contents: [
                { type: "text", text: "☰ 選單", weight: "bold", size: "lg", color: "#FFFFFF" },
                { type: "text", text: "點按鈕操作，也可以直接打字", size: "xxs", color: "#D6F0FF" },
              ],
            },
            // 黃色鈴鐺
            { type: "box", layout: "vertical", width: "18px", height: "18px", cornerRadius: "xxl",
              backgroundColor: THEME.yellow, borderColor: "#C9A400", borderWidth: "1px", contents: [] },
          ],
        },
        // 紅色項圈
        { type: "box", layout: "vertical", height: "6px", backgroundColor: THEME.red, contents: [] },
      ],
    },
    body: {
      type: "box", layout: "vertical", spacing: "sm", paddingTop: "sm",
      contents: [
        ...(notesLink ? [section("📱 小程式", "在 LINE 裡打開"), row(uri("📝 開啟記事", notesLink, true), uri("💰 記一筆", expenseLink, true)),
          row(uri("📊 花費月報", reportLink), uri("📷 相簿", photosLink)),
          { type: "separator", margin: "lg", color: THEME.blueSoft }] : []),
        section("🩺 看診", t.c ? `追蹤中 ${t.c} 筆` : "沒有追蹤"),
        row(hint("追蹤看診", "track", true), msg("追蹤列表", "列表")),
        row(hint("查燈號", "lookup"), msg("說明", "說明")),
        { type: "separator", margin: "lg", color: THEME.blueSoft },
        section("📝 記事", n.c ? `${n.c} 筆` : "空的"),
        row(msg("看記事", "記事", true), hint("記一筆", "note")),
        row(msg("⏰ 提醒列表", "提醒列表"), msg("記事說明", "記事 說明")),
        row(msg("📜 歷史紀錄", "歷史")),
        { type: "separator", margin: "lg", color: THEME.blueSoft },
        section("💰 花費", spent?.n ? `本月 ${spent.text}` : "本月沒有"),
        row(msg("花費", "花費", true), msg("📷 單據", "照片")),
        row(hint("記一筆", "expense"), msg("花費說明", "花費 說明")),
        ...(aiProvider(ctx.env) ? [row(hint("🤖 叫辦事小弟", "ai"))] : []),
      ],
    },
    styles: { header: { separator: false } },
  };
  return { type: "flex", altText: `☰ 選單（追蹤中 ${t.c} 筆、記事 ${n.c} 筆${spent?.n ? `、本月花費 ${spent.text}` : ""}）`, contents: bubble };
}

const NOT_CONFIGURED = "📱 小程式還沒設定好（管理者需要設定 LIFF，做法見 README）。";
const appLinks = (ctx, ttl) => Promise.all(["notes", "expense", "report", "photos"].map((v) => appLink(ctx.env, ctx.chatId, v, ctx.now, ttl)));

/** 小程式入口卡片：四個分頁各一顆按鈕 */
function appBubble([notes, expense, report, photos], title, text) {
  const button = (label, uri, style) => ({ type: "button", style, height: "sm", color: style === "primary" ? THEME.blue : THEME.blueSoft, action: { type: "uri", label, uri } });
  return {
    type: "bubble", size: "kilo",
    body: {
      type: "box", layout: "vertical", spacing: "sm",
      contents: [
        { type: "text", text: title, weight: "bold", size: "md", color: THEME.ink },
        { type: "text", text, size: "xs", color: THEME.muted, wrap: true },
        button("📝 開啟記事", notes, "primary"),
        button("💰 記一筆", expense, "secondary"),
        button("📊 花費月報", report, "secondary"),
        button("📷 相簿", photos, "secondary"),
      ],
    },
  };
}

/** 「小程式」：開啟記事／記一筆的按鈕（連結 30 天內有效） */
async function appCard(ctx) {
  if (!appConfigured(ctx.env)) return NOT_CONFIGURED;
  const bubble = appBubble(await appLinks(ctx), "📱 小程式", "在 LINE 裡打開，記事、記帳、花費月報和照片相簿都更快。連結 30 天內有效，過期再輸入「小程式」。");
  return { type: "flex", altText: "📱 小程式：記事、記一筆、花費月報、相簿", contents: bubble };
}

/**
 * 「公告卡」：給群組設為公告的小程式入口（群組看不到圖文選單）。連結長效。
 * 多附一則純文字連結：LINE 不一定讓卡片訊息設為公告，文字訊息一定可以
 */
async function pinCard(ctx) {
  if (!appConfigured(ctx.env)) return NOT_CONFIGURED;
  const links = await appLinks(ctx, PINNED_TTL_MS);
  const bubble = appBubble(links, "🏠 家庭小幫手", "📌 長按這張卡片 → 設為公告，之後從公告就能打開。");
  return [
    { type: "flex", altText: "🏠 家庭小幫手：記事、記一筆、月報、相簿", contents: bubble },
    textMsg(`🏠 家庭小幫手（卡片不能設公告的話，長按這則 → 設為公告）\n${links[0]}`),
  ];
}

// ───────────────────────── 記事本 / 備註 ─────────────────────────


async function notesReply(ctx, header = null, extraQuick = [], category = null) {
  const { results: all } = await ctx.env.DB.prepare("SELECT * FROM notes WHERE chat_id = ? ORDER BY id").bind(ctx.chatId).all();
  const only = category ? catOf(category) : null;
  const { results: rems } = await ctx.env.DB.prepare("SELECT due_at, note_ids FROM reminders WHERE chat_id = ? AND note_ids IS NOT NULL")
    .bind(ctx.chatId).all();
  const due = new Map();
  for (const r of rems) for (const id of r.note_ids.split(",")) if (!due.has(+id) || due.get(+id) > r.due_at) due.set(+id, r.due_at);
  const dueMark = (id) => (due.has(id) ? ` ⏰${formatWhen(due.get(id), ctx.now).replace(/^(?:今天|明天|後天) /, "").replace(/（.）/, " ")}` : "");
  const results = only ? all.filter((n) => n.category === only.key) : all;
  if (!results.length) {
    const empty = only ? `${only.icon} ${only.name}：目前沒有記事。` : "📝 記事本是空的。";
    const tip = only ? `新增：記 ${only.name} …` : "新增：記 買 尿布、牛奶　/　記 帶 健保卡　/　記 做 繳費";
    const others = only && all.length ? `（其他分類還有 ${all.length} 筆，輸入「記事」看全部）` : "";
    return [header, empty, others, tip].filter(Boolean).join("\n");
  }
  const lines = header ? [header, ""] : [];
  lines.push(only ? `${only.icon} ${only.name}（${results.length}）` : `📝 記事（${results.length}）`);
  for (const c of NOTE_CATEGORIES) {
    const items = results.filter((n) => n.category === c.key);
    if (!items.length) continue;
    if (!only) lines.push("", `${c.icon} ${c.name}`);
    lines.push(...items.map((n) => `${only ? "" : "  "}#${n.num} ${n.text}${n.image_key ? " 📷" : ""}${dueMark(n.id)}`));
  }
  lines.push("", "完成：完成 編號（可多筆）", "修改：改 編號 新內容");
  if (only && all.length > results.length) lines.push(`其他分類還有 ${all.length - results.length} 筆，輸入「記事」看全部`);
  const quick = [
    ...extraQuick,
    ...results.filter((n) => n.image_key).map((n) => quickPostback(`🖼 看圖 #${n.num} ${n.text}`, { a: "pshow", id: n.id }, `看圖 ${n.num}`)),
    ...results.map((n) => quickPostback(`完成 #${n.num} ${n.text}`, { a: "ndone", id: n.id }, `完成 ${n.num}`)),
  ];
  return textMsg(lines.join("\n"), quick);
}

async function noteAdd(cmd, ctx) {
  const db = ctx.env.DB;
  const entries = cmd.entries ?? cmd.items.map((text) => ({ category: cmd.category, text }));
  const count = (await db.prepare("SELECT COUNT(*) AS n FROM notes WHERE chat_id = ?").bind(ctx.chatId).first()).n;
  if (count + entries.length > MAX_NOTES_PER_CHAT) return `❌ 記事最多 ${MAX_NOTES_PER_CHAT} 筆，請先完成一些`;
  // 一筆一筆寫：每筆都配這個聊天室的下一個編號（同時有別的事件也在記，撞號會自動重試）
  const ids = [], nums = [];
  for (const e of entries) {
    const r = await insertNumbered(db, "notes", ctx.chatId, { category: e.category, text: e.text, created_at: ctx.now });
    ids.push(r.id);
    nums.push(r.num);
  }
  await logHistory(ctx, noteHist("add", entries.map((e, i) => ({ ...e, id: ids[i] }))));
  // 依分類整理：「🎒 帶：保鮮盒｜🛒 買：麵、晚餐」（提醒文字用，不含編號）
  const group = (fmt) => NOTE_CATEGORIES
    .map((c) => ({ c, items: entries.map((e, i) => ({ ...e, id: ids[i], num: nums[i] })).filter((e) => e.category === c.key) }))
    .filter((x) => x.items.length)
    .map(({ c, items }) => `${c.icon} ${c.name}：${items.map(fmt).join("、")}`);
  const parts = group((e) => e.text);
  // 回覆附上編號，不用再查一次就能「完成 12」
  let head = `已記下 ${group((e) => `#${e.num} ${e.text}`).join("｜")}`;
  let remindQuick = null;
  if (cmd.remindAt) {
    if (!ctx.canPush) {
      head += `\n${PUSH_OFF}`;
    } else if (cmd.remindAt <= ctx.now + 30_000) {
      head += `\n（${formatWhen(cmd.remindAt, ctx.now, ctx.tz)} 已經過了，沒有設提醒）`;
    } else {
      const rem = await insertNumbered(db, "reminders", ctx.chatId, {
        text: parts.join("｜"), due_at: cmd.remindAt, note_ids: ids.join(","), created_by: ctx.userId, created_at: ctx.now,
      });
      head += `\n⏰ ${formatWhen(cmd.remindAt, ctx.now, ctx.tz)}${zoneNote(ctx.tz)} 提醒`;
      remindQuick = quickDatetime("⏰ 改時間", { a: "rtime", id: rem.id }, datetimeOpts(ctx.now, ctx.tz));
    }
  }
  // 「買菜 250」這種記事結尾帶金額：多半想記花費，記事照記，但提醒一下怎麼記花費
  const priced = entries.map((e) => e.text.match(/^(.*?)\s+(\d+(?:\.\d{1,2})?)\s*(?:元|塊)?$/)).find(Boolean);
  if (priced && !cmd.viaAi) head += `\n💡 這是記事。要記花費請打：花 ${priced[2]} ${priced[1].replace(/^買/, "")}`;
  // 沒設到提醒的記事：給一個「⏰ 設提醒」選擇器（之後才想到要提醒也行）
  if (!remindQuick && ctx.canPush) remindQuick = quickDatetime("⏰ 設提醒", { a: "nrem", ids: ids.slice(0, 8), k: pickKey() }, datetimeOpts(ctx.now, ctx.tz));
  // 附圖按鈕：一次記多項時，每項各一個（快速回覆最多 13 個）
  const photoQuick = ids.slice(0, 8).map((id, i) =>
    quickPostback(ids.length > 1 ? `📷 ${entries[i].text}` : "📷 附圖", { a: "photo", id }, `附圖給「${entries[i].text}」`));
  if (!cmd.natural) return notesReply(ctx, head, [...(remindQuick ? [remindQuick] : []), ...photoQuick]);
  // AI 判斷記下的：講清楚是小弟記的，按鈕消失後也能打字刪掉
  if (cmd.viaAi) head = `🤖 ${head}\n記錯了按「撤銷」，或輸入：刪除 ${nums.join(" ")}`;

  // 口語觸發：簡短回覆，附「撤銷」與「完成」按鈕（快速回覆最多 13 個）
  const doneQuick = ids.slice(0, 4).map((id, i) => quickPostback(`✔️ 完成 #${nums[i]} ${entries[i].text}`, { a: "ndone", id }, `完成 ${nums[i]}`));
  return textMsg(head, [
    quickPostback("↩️ 撤銷", { a: "undo", ids }, "撤銷"),
    ...(remindQuick ? [remindQuick] : []),
    ...doneQuick,
    ...photoQuick.slice(0, 4),
    quickText("📝 看記事", "記事"),
  ]);
}

async function noteDone(cmd, ctx) {
  const db = ctx.env.DB;
  const marks = cmd.ids.map(() => "?").join(",");
  const { results } = await db.prepare(`SELECT * FROM notes WHERE chat_id = ? AND num IN (${marks})`).bind(ctx.chatId, ...cmd.ids).all();
  if (!results.length) return `找不到 ${cmd.ids.map((i) => `#${i}`).join("、")}，輸入「記事」查看編號`;
  await deleteImages(ctx.env, results);
  await db.prepare(`DELETE FROM notes WHERE chat_id = ? AND num IN (${marks})`).bind(ctx.chatId, ...cmd.ids).run();
  await logHistory(ctx, noteHist("done", results));
  return notesReply(ctx, `✔️ 完成：${results.map((n) => n.text).join("、")}`);
}

/** 「刪除 30」：刪記事；編號只在追蹤裡才取消追蹤；兩邊都有就問 */
async function deleteByIds(ids, ctx) {
  const db = ctx.env.DB;
  const marks = ids.map(() => "?").join(",");
  const { results: notes } = await db.prepare(`SELECT * FROM notes WHERE chat_id = ? AND num IN (${marks})`).bind(ctx.chatId, ...ids).all();
  const { results: tracks } = await db.prepare(`SELECT * FROM trackings WHERE chat_id = ? AND num IN (${marks})`).bind(ctx.chatId, ...ids).all();
  // ids 是使用者打的編號（這個聊天室的 num）；記事、追蹤各自編號
  const noteNums = new Set(notes.map((n) => n.num));
  const trackNums = new Set(tracks.map((t) => t.num));

  if (!notes.length && !tracks.length) return `找不到 ${ids.map((i) => `#${i}`).join("、")}，輸入「記事」或「列表」查看編號`;

  // 同一個編號同時是記事和追蹤：問清楚
  const both = ids.filter((i) => noteNums.has(i) && trackNums.has(i));
  if (both.length) {
    const i = both[0];
    const n = notes.find((x) => x.num === i), t = tracks.find((x) => x.num === i);
    return textMsg(`#${i} 同時有記事和追蹤，要刪哪一個？\n📝 記事：${n.text}\n🩺 追蹤：${title(t)} ${t.my_number} 號`, [
      quickPostback(`📝 刪記事 ${n.text}`, { a: "ndone", id: n.id }, `完成 ${i}`),
      quickPostback(`🩺 取消追蹤 #${i}`, { a: "tcancel", id: t.id }, `取消 ${i}`),
    ]);
  }

  const lines = [];
  if (notes.length) {
    await deleteImages(ctx.env, notes);
    const nm = notes.map(() => "?").join(",");
    await db.prepare(`DELETE FROM notes WHERE chat_id = ? AND id IN (${nm})`).bind(ctx.chatId, ...notes.map((n) => n.id)).run();
    await logHistory(ctx, noteHist("delete", notes));
    lines.push(`🗑 已刪除記事：${notes.map((n) => `#${n.num} ${n.text}`).join("、")}`);
  }
  if (tracks.length) {
    const tm = tracks.map(() => "?").join(",");
    await db.prepare(`DELETE FROM trackings WHERE chat_id = ? AND id IN (${tm})`).bind(ctx.chatId, ...tracks.map((t) => t.id)).run();
    await logHistory(ctx, tracks.map((t) => ({ kind: "track", action: "cancel", ref_id: t.id, text: `${title(t)} ${t.my_number} 號` })));
    lines.push(...tracks.map((t) => `🗑 已取消追蹤：${title(t)}，${t.my_number} 號`));
  }
  const missing = ids.filter((i) => !noteNums.has(i) && !trackNums.has(i));
  if (missing.length) lines.push(`（找不到 ${missing.map((i) => `#${i}`).join("、")}）`);
  if (!notes.length) return lines.join("\n");
  return notesReply(ctx, lines.join("\n"));
}

async function noteEdit(cmd, ctx) {
  const db = ctx.env.DB;
  const note = await db.prepare("SELECT * FROM notes WHERE num = ? AND chat_id = ?").bind(cmd.id, ctx.chatId).first();
  if (!note) return `找不到記事 #${cmd.id}，輸入「記事」查看編號`;
  const category = cmd.category ?? note.category;
  const text = cmd.text ?? note.text;
  if (category === note.category && text === note.text) return "內容一樣，沒有修改";
  await db.prepare("UPDATE notes SET category = ?, text = ? WHERE id = ?").bind(category, text, note.id).run();
  await logHistory(ctx, [{ kind: "note", action: "edit", ref_id: note.id, text: `${noteLabel(note)} → ${noteLabel({ category, text })}` }]);
  const from = catOf(note.category), to = catOf(category);
  const head = category === note.category
    ? `✏️ 已修改 #${note.num}：${note.text} → ${text}`
    : `✏️ 已修改 #${note.num}：${from.icon} ${from.name}「${note.text}」→ ${to.icon} ${to.name}「${text}」`;
  return notesReply(ctx, head, [], category);
}

async function noteClear(cmd, ctx) {
  const db = ctx.env.DB;
  const { results: rows } = cmd.category
    ? await db.prepare("SELECT * FROM notes WHERE chat_id = ? AND category = ?").bind(ctx.chatId, cmd.category).all()
    : await db.prepare("SELECT * FROM notes WHERE chat_id = ?").bind(ctx.chatId).all();
  await deleteImages(ctx.env, rows);
  await logHistory(ctx, noteHist("clear", rows));
  const r = cmd.category
    ? await db.prepare("DELETE FROM notes WHERE chat_id = ? AND category = ?").bind(ctx.chatId, cmd.category).run()
    : await db.prepare("DELETE FROM notes WHERE chat_id = ?").bind(ctx.chatId).run();
  const what = cmd.category ? `「${catOf(cmd.category).name}」` : "全部記事";
  return r.meta.changes ? `🗑 已清空${what}（${r.meta.changes} 筆）` : `${what}本來就是空的`;
}

// ── 口語整類完成：先出確認卡，按「確定」才刪 ──

async function noteBulkAsk({ category, sub }, ctx) {
  const db = ctx.env.DB;
  const { results: all } = await db.prepare("SELECT * FROM notes WHERE chat_id = ? ORDER BY id").bind(ctx.chatId).all();
  let rows = category ? all.filter((n) => n.category === category) : all;
  // 「出國要買的」只算「買…」開頭的，「出國要帶的」是其餘的
  if (sub) rows = rows.filter((n) => n.text.startsWith("買") === (sub === "buy"));
  const cat = category ? catOf(category) : null;
  const name = cat ? `${cat.icon} ${cat.name}${sub ? (sub === "buy" ? "（要買的）" : "（要帶的）") : ""}` : "全部記事";
  if (!rows.length) return `${name}：目前沒有記事，不用清。`;

  // 卡片上列了哪幾筆就只刪那幾筆；編號太多放不進 postback，存在 kv
  const token = crypto.randomUUID();
  await db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)")
    .bind(`bulk:${ctx.chatId}:${token}`, JSON.stringify(rows.map((n) => n.id)), ctx.now).run();

  const question = `要把 ${name} 的 ${rows.length} 項都標為完成嗎？`;
  const list = NOTE_CATEGORIES.flatMap((c) => {
    const items = rows.filter((n) => n.category === c.key).map((n) => `#${n.num} ${n.text}`);
    return items.length ? [...(cat ? [] : [`${c.icon} ${c.name}`]), ...items] : [];
  });
  const button = (label, ok, style) => ({
    type: "button", style, height: "sm",
    action: { type: "postback", label, data: JSON.stringify({ a: "bulk", t: token, ok }), displayText: label },
  });
  return {
    type: "flex",
    altText: question,
    contents: {
      type: "bubble",
      body: {
        type: "box", layout: "vertical", spacing: "md",
        contents: [
          { type: "text", text: question, weight: "bold", wrap: true },
          { type: "text", text: list.join("\n"), size: "sm", wrap: true },
          { type: "text", text: "5 分鐘內有效", size: "xxs", color: "#888888" },
        ],
      },
      footer: {
        type: "box", layout: "horizontal", spacing: "sm",
        contents: [button("取消", 0, "secondary"), button("確定", 1, "primary")],
      },
    },
  };
}

async function noteBulkAnswer(d, ctx) {
  const db = ctx.env.DB;
  const key = `bulk:${ctx.chatId}:${d.t}`;
  const pending = await db.prepare("SELECT value, updated_at FROM kv WHERE key = ?").bind(key).first();
  // 先刪掉再動作：連按兩次、兩個人同時按都只有一次有效
  const taken = pending && (await db.prepare("DELETE FROM kv WHERE key = ?").bind(key).run()).meta.changes;
  if (!taken || ctx.now - pending.updated_at > BULK_TTL) return "這張確認卡已經用過或過期了，要完成請再說一次。";
  if (!d.ok) return "好，保留不動。";

  // D1 每個查詢最多 100 個參數，記事最多就 100 筆：編號整包用 json_each 帶進去
  const where = "chat_id = ? AND id IN (SELECT value FROM json_each(?))";
  const { results: rows } = await db.prepare(`SELECT * FROM notes WHERE ${where}`).bind(ctx.chatId, pending.value).all();
  if (!rows.length) return "這些項目已經都完成了。";
  await deleteImages(ctx.env, rows);
  await db.prepare(`DELETE FROM notes WHERE ${where}`).bind(ctx.chatId, pending.value).run();
  await logHistory(ctx, noteHist("done", rows));
  return notesReply(ctx, `✔️ 完成 ${rows.length} 項：${rows.map((n) => n.text).join("、")}`);
}

// ── AI 判斷口語記事 ──

/**
 * 只問 AI「這句要不要記」。不記、超過上限、AI 失敗：
 *   群組安靜不回（跟以前一樣），一對一照舊交給小弟聊天
 */
async function capture(cmd, ctx) {
  const fallback = () => (ctx.isDirect && aiProvider(ctx.env) ? aiChat({ cmd: "ai", text: cmd.text, skipQuota: counted }, ctx) : null);
  let found = null;
  // 受邀聊天室算在自己的 AI 次數裡，不佔家人的口語判斷額度
  let counted = false;
  try {
    if (ctx.invited ? (counted = !(await aiQuota(ctx))) : await captureQuota(ctx)) {
      const system = buildCapturePrompt(ctx.now, ctx.tz);
      const raw = await chat(ctx.env, system, [{ role: "user", content: cmd.text }], [], captureOptions(ctx.env));
      found = parseCapture(raw, ctx.tz);
    }
  } catch (e) {
    console.error("口語記事（capture/Gemini）失敗:", e);
    await reportError(ctx, "capture", e);
  }
  if (!found) return fallback();
  return noteAdd({ cmd: "noteAdd", ...found, natural: true, viaAi: true }, ctx);
}

// ── AI 小幫手 ──

const IMG_REF = /這張|那張|這個圖|圖片|照片|相片|截圖|單子|通知單|聯絡簿|藥袋|藥單|收據|發票|帳單|繳費單|看一下|看看|幫我看|讀一下|上面寫|裡面寫|寫什麼/;
const IMG_FOLLOW = /記下|記起來|記一下|幫我記|整理|提醒我|加到|存起來|都記|上面的/;
const LAST_MEDIA_TTL = 10 * 60_000;
const MAX_AI_IMAGE_BYTES = 5 * 1024 * 1024;

const MAX_VOICE_MS = 90_000;

/**
 * 語音訊息：用 Gemini 聽寫，再當成打字處理
 *   一對一：一律處理（不是指令就交給小弟）
 *   群組：VOICE_MODE=call（預設）要先叫「小弟…」才處理；all＝指令和口語記事也會處理；off＝不處理
 */
async function onVoice(cmd, ctx) {
  const env = ctx.env;
  const mode = String(env.VOICE_MODE ?? "call").toLowerCase();
  if (mode === "off") return null;
  const say = (t) => (ctx.isDirect ? t : null);   // 群組裡失敗不吵大家
  if (!env.GEMINI_API_KEY) return say("🎤 語音需要 Gemini 金鑰（GEMINI_API_KEY）");
  if (cmd.duration > MAX_VOICE_MS) return say("🎤 語音太長了，90 秒內比較好");
  // 先只看還有沒有額度（不扣）：群組裡沒叫「小弟」的語音只是被聽寫、丟掉，不該消耗大家的 AI 次數。
  // 要不要處理得等聽寫完才知道（語音內容無法事先判斷），所以聽寫本身（一次 Gemini 呼叫）省不掉
  const over = await aiQuota(ctx, false);
  if (over) return say(over);
  if (ctx.isDirect) await showLoading(env, ctx.chatId);

  let text;
  try {
    const a = await getContent(env, cmd.messageId);
    text = await transcribe(env, toBase64(a.body), "audio/m4a");
  } catch (e) {
    console.error("語音聽寫（Gemini）失敗:", e);
    await reportError(ctx, "voice", e);
    return say(`🎤 聽寫失敗：${e.message}`);
  }
  text = text.replace(/[。．.]+$/, "").trim();
  if (!text) return say("🎤 聽不清楚，再說一次？");

  let next = parseCommand(text, ctx.now, ctx.tz);
  if (ctx.isDirect) next ??= { cmd: "ai", text };
  else if (mode !== "all" && next?.cmd !== "ai" && !next?.called) return null;   // 群組：沒叫小弟就當沒聽到
  if (!next || next.cmd === "audio" || next.cmd === "number") return null;
  await aiQuota(ctx);                                              // 確定要處理了才扣這一次
  if (next.cmd === "ai") next.skipQuota = true;                    // 聽寫已經算過一次

  const out = await runCommand(next, ctx);
  const rest = out == null ? [] : Array.isArray(out) ? out : [out];
  return [`🎤「${text}」`, ...rest].slice(0, 5);
}

/** 每日 AI 次數上限，避免誤觸燒錢；超過回傳提示文字 */
async function aiQuota(ctx, commit = true) {
  const db = ctx.env.DB;
  const limit = ctx.invited ? invitedAiLimit(ctx.env) : parseInt(ctx.env.AI_DAILY_LIMIT ?? "200", 10);
  const day = new Date(ctx.now + 8 * 3600_000).toISOString().slice(0, 10);
  const key = `ai_count:${ctx.chatId}:${day}`;
  const used = parseInt((await db.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first())?.value ?? "0", 10);
  if (used >= limit && ctx.invited) return `🤖 今天的 AI 次數用完了（受邀聊天室每天 ${limit} 次），明天再來吧。記事指令還是可以用`;
  if (used >= limit) return `🤖 今天已經叫我 ${used} 次了，達到上限（AI_DAILY_LIMIT=${limit}），明天再來吧`;
  if (commit) await db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)").bind(key, String(used + 1), ctx.now).run();
  return null;
}

const AI_HISTORY_TURNS = 8;              // 保留最近幾則（問＋答）
const AI_HISTORY_TTL = 3 * 3600_000;     // 超過 3 小時的對話不帶入

async function aiChat(cmd, ctx) {
  const env = ctx.env, db = env.DB;
  if (!aiProvider(env)) {
    return "🤖 AI 小幫手還沒設定金鑰。\n請在 worker 資料夾執行：\nnpx wrangler secret put ANTHROPIC_API_KEY\n（或 GEMINI_API_KEY）";
  }
  // 要給 AI 看的照片：引用（回覆）的那張，或這個人 10 分鐘內傳的最後一張（句子有提到「這張 / 單子…」時）
  // 要給 AI 看的照片：
  //   1. 引用（回覆）的那則
  //   2. 句子提到「這張 / 通知單…」：群組裡 10 分鐘內最後一張照片（誰傳的都算）
  //   3. 接著剛才看過的照片說「幫我記下來 / 整理一下」：同一張再看一次
  let imageId = cmd.quotedMessageId ?? null;
  if (!imageId && cmd.text && IMG_REF.test(cmd.text)) {
    const m = await db.prepare("SELECT message_id FROM last_media WHERE chat_id = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1")
      .bind(ctx.chatId, ctx.now - LAST_MEDIA_TTL).first();
    imageId = m?.message_id ?? null;
  }
  const seenKey = `ai_img:${ctx.chatId}`;
  if (!imageId && cmd.text && IMG_FOLLOW.test(cmd.text)) {
    const seen = await db.prepare("SELECT value FROM kv WHERE key = ? AND updated_at > ?").bind(seenKey, ctx.now - LAST_MEDIA_TTL).first();
    imageId = seen?.value ?? null;
  }
  if (!cmd.text && imageId) cmd = { ...cmd, text: "幫我看這張" };
  if (!cmd.text) return textMsg(`${AI_HELP}\n\n可以問：\n・明天要帶什麼？\n・幫我記週五要買牛奶和吐司\n・（先傳照片）小弟 幫我看這張通知單\n・小孩發燒 38 度要注意什麼？`);

  if (!cmd.skipQuota) {
    const over = await aiQuota(ctx);
    if (over) return over;
  }

  if (ctx.chatId.startsWith("U")) await showLoading(env, ctx.chatId);

  const images = [];
  if (imageId) {
    try {
      const img = await getContent(env, imageId);
      if (img.body.byteLength > MAX_AI_IMAGE_BYTES) return "🤖 這張圖太大了（上限 5MB），截圖或壓小一點再傳";
      images.push({ mime: /png|gif|webp/.test(img.type) ? img.type : "image/jpeg", data: toBase64(img.body) });
      await db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)").bind(seenKey, imageId, ctx.now).run();
    } catch (e) {
      console.warn("讀取照片失敗", e.message);
      // 引用的是文字訊息就沒有圖可以拿，照常回答；主動說「這張」卻拿不到才提示
      if (!cmd.quotedMessageId) return "🤖 那張照片我拿不到了（太久以前或已刪除），再傳一次吧";
    }
  }

  // 給 AI 的背景資料
  const [{ results: notes }, { results: rems }, { results: tracks }, { results: hist }] = await Promise.all([
    db.prepare("SELECT id, num, category, text FROM notes WHERE chat_id = ? ORDER BY id").bind(ctx.chatId).all(),
    db.prepare("SELECT id, num, text, due_at, note_ids FROM reminders WHERE chat_id = ? ORDER BY due_at LIMIT 20").bind(ctx.chatId).all(),
    db.prepare("SELECT * FROM trackings WHERE chat_id = ? ORDER BY id").bind(ctx.chatId).all(),
    db.prepare("SELECT role, content FROM ai_history WHERE chat_id = ? AND created_at > ? ORDER BY id DESC LIMIT ?")
      .bind(ctx.chatId, ctx.now - AI_HISTORY_TTL, AI_HISTORY_TURNS).all(),
  ]);
  const system = buildSystemPrompt({
    nowText: formatWhen(ctx.now, ctx.now, ctx.tz).replace(/^今天 /, "") + `（${dayIn(ctx.now, ctx.tz).slice(0, 4)} 年）`,
    zone: zoneName(ctx.tz),
    notes: notes.map((n) => `#${n.num} ${catOf(n.category).name}：${n.text}`).join("；"),
    reminders: rems.map((r) => `#${r.num} ${formatWhen(r.due_at, ctx.now, ctx.tz)} ${r.text}`).join("；"),
    trackings: tracks.map((t) => `${title(t)} ${t.my_number} 號，目前 ${t.last_number ?? "未開始"}`).join("；"),
    history: await recentHistoryText(ctx),
    direct: ctx.isDirect,
  });
  const messages = [...hist.reverse(), { role: "user", content: cmd.text.slice(0, 2000) }];
  // Claude 要求第一則是 user
  while (messages.length && messages[0].role !== "user") messages.shift();

  let out;
  try {
    out = parseAiOutput(await chat(env, system, messages, images));
  } catch (e) {
    console.error("小弟（AI/Gemini）失敗:", e);
    await reportError(ctx, "ai", e);
    return `🤖 AI 暫時無法回應：${e.name === "TimeoutError" ? "等太久了，請再試一次" : e.message}`;
  }

  // 執行 AI 要求的動作（只有新增記事 / 提醒）
  const done = [], noteIds = [], quick = [];
  let pushRefused = false;
  for (const a of out.actions) {
    try {
      if (a?.type === "note" && a.text) {
        const category = NOTE_CATEGORIES.some((c) => c.key === a.category) ? a.category : "other";
        const text = String(a.text).slice(0, 30);
        const { id, num } = await insertNumbered(db, "notes", ctx.chatId, { category, text, created_at: ctx.now });
        noteIds.push(id);
        await logHistory(ctx, noteHist("add", [{ id, category, text }]));
        let line = `📝 ${catOf(category).icon} ${catOf(category).name}：${text}（#${num}）`;
        const at = parseLocalTime(a.at, ctx.tz);
        if (at && !ctx.canPush) pushRefused = true;
        else if (at && at > ctx.now + 30_000) {
          await insertNumbered(db, "reminders", ctx.chatId, {
            text: `${catOf(category).icon} ${catOf(category).name}：${text}`, due_at: at, note_ids: String(id), created_by: ctx.userId, created_at: ctx.now,
          });
          line += ` ⏰ ${formatWhen(at, ctx.now, ctx.tz)}`;
        } else if (String(a.at ?? "").trim()) {
          // AI 給了時間但解析不了或已經過了：不能悄悄略過，要讓大家知道沒有設提醒
          line += at ? `\n⚠️ ${formatWhen(at, ctx.now, ctx.tz)} 已經過了，沒有設提醒` : `\n⚠️ 看不懂提醒時間「${String(a.at).slice(0, 20)}」，沒有設提醒`;
        }
        done.push(line);
      } else if (a?.type === "remind" && a.text) {
        if (!ctx.canPush) {
          pushRefused = true;
          continue;
        }
        const at = parseLocalTime(a.at, ctx.tz);
        if (!at || at <= ctx.now + 30_000) {
          done.push(at ? `⚠️ ${formatWhen(at, ctx.now, ctx.tz)} 已經過了，沒有設「${String(a.text).slice(0, 30)}」的提醒（請說明天或加上日期）`
            : `⚠️ 看不懂提醒時間，沒有設「${String(a.text).slice(0, 30)}」的提醒（請說明確的日期時間）`);
          continue;
        }
        const text = String(a.text).slice(0, 60);
        const r = await insertNumbered(db, "reminders", ctx.chatId, { text, due_at: at, note_ids: null, created_by: ctx.userId, created_at: ctx.now });
        done.push(`⏰ ${formatWhen(at, ctx.now, ctx.tz)}${zoneNote(ctx.tz)}：${text}（提醒 #${r.num}）`);
        quick.push(quickPostback(`取消提醒 #${r.num}`, { a: "rcancel", id: r.id }, `取消提醒 ${r.num}`));
      }
    } catch (e) {
      console.error("AI action:", e);
    }
  }
  if (noteIds.length) quick.unshift(quickPostback("↩️ 撤銷記事", { a: "undo", ids: noteIds }, "撤銷"));

  const replyText = out.reply || (done.length ? "好的！" : "🤖 （沒有回應）");
  await db.batch([
    db.prepare("INSERT INTO ai_history (chat_id, role, content, created_at) VALUES (?, 'user', ?, ?)")
      .bind(ctx.chatId, (images.length ? "（附了一張照片）" : "") + cmd.text.slice(0, 2000), ctx.now),
    db.prepare("INSERT INTO ai_history (chat_id, role, content, created_at) VALUES (?, 'assistant', ?, ?)").bind(ctx.chatId, replyText.slice(0, 2000), ctx.now + 1),
    db.prepare("DELETE FROM ai_history WHERE created_at < ?").bind(ctx.now - AI_HISTORY_TTL),
  ]);

  if (pushRefused) done.push(PUSH_OFF);
  const text = done.length ? `${replyText}\n\n${done.join("\n")}` : replyText;
  return textMsg(`🤖 ${text}`, quick);
}

// ── 提醒 ──


async function remind(cmd, ctx) {
  const db = ctx.env.DB;
  if (cmd.at <= ctx.now + 30_000) {
    return cmd.hasTime
      ? `❌ ${formatWhen(cmd.at, ctx.now, ctx.tz)} 已經過了`
      : `❌ ${formatWhen(cmd.at, ctx.now, ctx.tz)} 已經過了，請加上時間（例：提醒 今天 18:00 ${cmd.text}）`;
  }
  if (cmd.at > ctx.now + MAX_REMIND_AHEAD) return "❌ 最多只能設一年內的提醒";
  const n = (await db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE chat_id = ?").bind(ctx.chatId).first()).n;
  if (n >= MAX_REMINDERS_PER_CHAT) return `❌ 提醒最多 ${MAX_REMINDERS_PER_CHAT} 筆，請先取消一些`;
  const { id, num } = await insertNumbered(db, "reminders", ctx.chatId, { text: cmd.text, due_at: cmd.at, note_ids: null, created_by: ctx.userId, created_at: ctx.now });
  ctx.createdReminder = id;
  return textMsg(`⏰ 好的，${formatWhen(cmd.at, ctx.now, ctx.tz)}${zoneNote(ctx.tz)} 提醒：${cmd.text}`, [
    quickPostback("↩️ 取消這個提醒", { a: "rcancel", id }, `取消提醒 ${num}`),
    quickDatetime("⏰ 改時間", { a: "rtime", id }, datetimeOpts(ctx.now, ctx.tz)),
    quickText("⏰ 提醒列表", "提醒列表"),
  ]);
}

/** 「提醒 帶傘」沒有時間：問要什麼時候（快速回覆＋時間選擇器）。按鈕帶的是提醒內容，選好才建立 */
function remindAsk(cmd, ctx) {
  const text = cmd.text;
  const quick = [];
  const k = pickKey();   // 同一張卡片只設一次
  const add = (label, at) => quick.push(quickPostback(label, { a: "rpick", t: text, at, k }, `${label} 提醒`));
  add("明天 8:00", parseWhen("明天 8:00", ctx.now, 8, 0, ctx.tz).at);
  const tonight = parseWhen("今晚 20:00", ctx.now, 8, 0, ctx.tz).at;
  if (tonight > ctx.now + 30_000) add("今晚 20:00", tonight);
  quick.push(quickDatetime("⏰ 選時間", { a: "rpick", t: text, k }, datetimeOpts(ctx.now, ctx.tz)));
  return textMsg(`⏰ 要什麼時候提醒「${text}」？${zoneNote(ctx.tz)}`, quick);
}

const pickKey = () => crypto.randomUUID().slice(0, 8);
const PICK_TTL = 30 * 86400_000;

/**
 * 選擇器／快速回覆按鈕不重複建立：
 *   同內容、同時間的提醒已經有了 → 「已經設過了」
 *   同一張卡片（k）選過同一個時間、那個提醒還在（可能被改過時間）→ 一樣
 * 時間不對的交給 make 回錯誤訊息；make 成功時會把提醒 id 放在 ctx.createdReminder
 */
async function pickOnce(d, at, ctx, findSame, make) {
  if (at === null || at <= ctx.now + 30_000) return make();
  const db = ctx.env.DB;
  const already = (r) => `⏰ 已經設過了 #${r.num}（${formatWhen(r.due_at, ctx.now, ctx.tz)}${zoneNote(ctx.tz)}）\n要改時間請輸入「提醒列表」`;
  const same = await findSame();
  if (same) return already(same);
  if (!d.k) return make();
  const key = `picked:${ctx.chatId}:${String(d.k).slice(0, 12)}:${at}`;
  const first = (await db.prepare("INSERT OR IGNORE INTO kv (key, value, updated_at) VALUES (?, '', ?)").bind(key, ctx.now).run()).meta.changes;
  if (!first) {
    const id = (await db.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first())?.value;
    if (!id) return "⏰ 已經設過了，輸入「提醒列表」查看";
    const r = await db.prepare("SELECT num, due_at FROM reminders WHERE id = ? AND chat_id = ?").bind(Number(id), ctx.chatId).first();
    if (r) return already(r);
  }
  const out = await make();
  if (ctx.createdReminder) await db.prepare("UPDATE kv SET value = ? WHERE key = ?").bind(String(ctx.createdReminder), key).run();
  else await db.prepare("DELETE FROM kv WHERE key = ?").bind(key).run();
  return out;
}

/** 選好時間（快速回覆的 at，或選擇器的 params.datetime）→ 建立提醒 */
function remindPicked(d, params, ctx) {
  const text = String(d.t ?? "").trim().slice(0, 60);
  const at = Number.isFinite(d.at) ? d.at : parsePickedDatetime(params, ctx.tz);
  if (!text || at === null) return "❌ 沒有收到時間，請再說一次：提醒 明天 8點 帶傘";
  return pickOnce(d, at, ctx,
    () => ctx.env.DB.prepare("SELECT num, due_at FROM reminders WHERE chat_id = ? AND text = ? AND due_at = ?").bind(ctx.chatId, text, at).first(),
    () => remind({ at, hasTime: true, text }, ctx));
}

/** 檢查新的提醒時間；有問題回傳訊息字串 */
function badRemindTime(at, ctx) {
  if (at === null) return "❌ 沒有收到時間，請再選一次";
  if (at <= ctx.now + 30_000) return `❌ ${formatWhen(at, ctx.now, ctx.tz)} 已經過了，請選之後的時間`;
  if (at > ctx.now + MAX_REMIND_AHEAD) return "❌ 最多只能設一年內的提醒";
  return null;
}

/** 「⏰ 改時間」：用提醒的內部 id（只改這個聊天室的），改 due_at */
async function remindReschedule(d, params, ctx) {
  const db = ctx.env.DB;
  const r = await db.prepare("SELECT * FROM reminders WHERE id = ? AND chat_id = ?").bind(Number(d.id), ctx.chatId).first();
  if (!r) return "這個提醒已經送出或取消了，輸入「提醒列表」查看現有的提醒";
  const at = parsePickedDatetime(params, ctx.tz);
  const bad = badRemindTime(at, ctx);
  if (bad) return bad;
  await db.prepare("UPDATE reminders SET due_at = ? WHERE id = ? AND chat_id = ?").bind(at, r.id, ctx.chatId).run();
  const what = r.note_ids ? (await noteSummary(ctx.env, ctx.chatId, r.note_ids)) ?? r.text : r.text;
  return textMsg(`⏰ 已改成 ${formatWhen(at, ctx.now, ctx.tz)}${zoneNote(ctx.tz)} 提醒：${what}\n（原本 ${formatWhen(r.due_at, ctx.now, ctx.tz)}）`, [
    quickDatetime("⏰ 再改時間", { a: "rtime", id: r.id }, datetimeOpts(ctx.now, ctx.tz)),
    quickPostback("↩️ 取消這個提醒", { a: "rcancel", id: r.id }, `取消提醒 ${r.num}`),
    quickText("⏰ 提醒列表", "提醒列表"),
  ]);
}

/** 「⏰ 設提醒」：幫剛記下的記事（內部 id）加一個提醒 */
function noteRemindPicked(d, params, ctx) {
  const at = parsePickedDatetime(params, ctx.tz);
  const ids = (Array.isArray(d.ids) ? d.ids : []).map(Number).filter(Number.isInteger).join(",");
  return pickOnce(d, at, ctx,
    () => ctx.env.DB.prepare("SELECT num, due_at FROM reminders WHERE chat_id = ? AND note_ids = ? AND due_at = ?").bind(ctx.chatId, ids, at).first(),
    () => addNoteReminder(d, params, ctx));
}

async function addNoteReminder(d, params, ctx) {
  const db = ctx.env.DB;
  const ids = (Array.isArray(d.ids) ? d.ids : []).map(Number).filter(Number.isInteger).slice(0, 20);
  const at = parsePickedDatetime(params, ctx.tz);
  const bad = badRemindTime(at, ctx);
  if (bad) return bad;
  const marks = ids.map(() => "?").join(",");
  const { results } = ids.length
    ? await db.prepare(`SELECT id FROM notes WHERE chat_id = ? AND id IN (${marks})`).bind(ctx.chatId, ...ids).all()
    : { results: [] };
  if (!results.length) return "這幾筆記事已經刪除或完成了，不用設提醒";
  const live = results.map((n) => n.id);
  const n = (await db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE chat_id = ?").bind(ctx.chatId).first()).n;
  if (n >= MAX_REMINDERS_PER_CHAT) return `❌ 提醒最多 ${MAX_REMINDERS_PER_CHAT} 筆，請先取消一些`;
  const text = (await noteSummary(ctx.env, ctx.chatId, live.join(","))) ?? "記事";
  const { id, num } = await insertNumbered(db, "reminders", ctx.chatId, { text, due_at: at, note_ids: live.join(","), created_by: ctx.userId, created_at: ctx.now });
  ctx.createdReminder = id;
  return textMsg(`⏰ 好的，${formatWhen(at, ctx.now, ctx.tz)}${zoneNote(ctx.tz)} 提醒：${text}`, [
    quickPostback("↩️ 取消這個提醒", { a: "rcancel", id }, `取消提醒 ${num}`),
    quickDatetime("⏰ 改時間", { a: "rtime", id }, datetimeOpts(ctx.now, ctx.tz)),
    quickText("📝 看記事", "記事"),
  ]);
}

async function remindList(ctx) {
  const { results } = await ctx.env.DB.prepare("SELECT * FROM reminders WHERE chat_id = ? ORDER BY due_at LIMIT 30")
    .bind(ctx.chatId).all();
  if (!results.length) return textMsg("⏰ 目前沒有提醒。\n新增：提醒 明天 8點 帶傘　/　明天帶月餅（記事＋提醒）");
  const lines = [`⏰ 提醒（${results.length}）${zoneNote(ctx.tz)}`, ""];
  for (const r of results) {
    if (r.note_ids) r.text = (await noteSummary(ctx.env, r.chat_id, r.note_ids)) ?? "（記事都完成了，不會提醒）";
    lines.push(`#${r.num} ${formatWhen(r.due_at, ctx.now, ctx.tz)}　${r.note_ids ? "📝 " : ""}${r.text}`);
  }
  lines.push("", "取消：取消提醒 編號");
  // 快速回覆最多 13 個：前 6 筆各有「改時間」＋「取消」，其餘只有「取消」
  const quick = [];
  results.forEach((r, i) => {
    if (i < 6) quick.push(quickDatetime(`⏰ 改 #${r.num} 時間`, { a: "rtime", id: r.id }, datetimeOpts(ctx.now, ctx.tz)));
    quick.push(quickPostback(`取消 #${r.num} ${r.text}`, { a: "rcancel", id: r.id }, `取消提醒 ${r.num}`));
  });
  return textMsg(lines.join("\n"), quick.slice(0, 13));
}

async function remindCancel(id, ctx) {
  const db = ctx.env.DB;
  const r = await db.prepare("SELECT * FROM reminders WHERE num = ? AND chat_id = ?").bind(id, ctx.chatId).first();
  if (!r) return `找不到提醒 #${id}，輸入「提醒列表」查看編號`;
  await db.prepare("DELETE FROM reminders WHERE id = ?").bind(r.id).run();
  return `🗑 已取消提醒：${formatWhen(r.due_at, ctx.now, ctx.tz)} ${r.text}${r.note_ids ? "\n（記事還在，要刪記事請用「完成」）" : ""}`;
}

/** 連結的記事（還沒完成的）整理成「🎒 帶：月餅、餅乾」；都完成了回傳 null */
async function noteSummary(env, chatId, noteIds) {
  const ids = String(noteIds).split(",").map(Number).filter(Number.isInteger);
  if (!ids.length) return null;
  const marks = ids.map(() => "?").join(",");
  const { results: notes } = await env.DB.prepare(`SELECT category, text FROM notes WHERE chat_id = ? AND id IN (${marks}) ORDER BY id`)
    .bind(chatId, ...ids).all();
  if (!notes.length) return null;
  return NOTE_CATEGORIES
    .map((c) => ({ c, t: notes.filter((n) => n.category === c.key).map((n) => n.text) }))
    .filter((x) => x.t.length)
    .map(({ c, t }) => `${c.icon} ${c.name}：${t.join("、")}`)
    .join("｜");
}

const REMINDER_MAX_TRIES = 10;

/** 到期的提醒 → Map<chatId, { msgs, reminders }>；連結的記事都完成了就不提醒。這裡不刪提醒，推播成功後才刪 */
async function dueReminders(env, now) {
  const { results } = await env.DB.prepare("SELECT * FROM reminders WHERE due_at <= ? ORDER BY due_at LIMIT 50").bind(now).all();
  const out = new Map();
  const skip = [];
  for (const r of results) {
    let text = r.text;
    if (r.note_ids) {
      text = await noteSummary(env, r.chat_id, r.note_ids);
      if (!text) { skip.push(r.id); continue; }
    }
    const cur = out.get(r.chat_id) ?? { msgs: [], reminders: [] };
    cur.msgs.push(`⏰ 提醒：${text}`);
    cur.reminders.push(r);
    out.set(r.chat_id, cur);
  }
  if (skip.length) await env.DB.prepare(`DELETE FROM reminders WHERE id IN (${skip.map(() => "?").join(",")})`).bind(...skip).run();
  return out;
}

/** 推播成功：刪掉這些提醒；失敗：一分鐘後重試，試滿 REMINDER_MAX_TRIES 次就放棄 */
async function settleReminders(env, reminders, ok, now, exec) {
  if (!reminders.length) return;
  const db = env.DB;
  const ids = reminders.map((r) => r.id);
  const marks = ids.map(() => "?").join(",");
  const keys = ids.map((id) => `remtry:${id}`);
  if (ok) {
    await db.prepare(`DELETE FROM reminders WHERE id IN (${marks})`).bind(...ids).run();
    await db.prepare(`DELETE FROM kv WHERE key IN (${marks})`).bind(...keys).run();
    return;
  }
  for (const r of reminders) {
    const key = `remtry:${r.id}`;
    const tries = parseInt((await db.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first())?.value ?? "0", 10) + 1;
    if (tries >= REMINDER_MAX_TRIES) {
      console.error(`提醒 #${r.num ?? r.id}（${r.chat_id}）推播失敗 ${tries} 次，放棄：${r.text}`);
      await reportError({ env, now, exec, chatId: r.chat_id }, "push", `提醒推播失敗 ${tries} 次，放棄`);
      await db.prepare("DELETE FROM reminders WHERE id = ?").bind(r.id).run();
      await db.prepare("DELETE FROM kv WHERE key = ?").bind(key).run();
    } else {
      await db.prepare("UPDATE reminders SET due_at = ? WHERE id = ?").bind(now + 60_000, r.id).run();
      await db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)").bind(key, String(tries), now).run();
    }
  }
}

// ── 記事附圖 ──

const PHOTO_TTL = 5 * 60_000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** ref：{ num }＝使用者打的編號；{ id }＝按鈕帶的內部 id */
async function photoAsk(ref, ctx) {
  const [w, v] = refWhere(ref);
  const note = await ctx.env.DB.prepare(`SELECT * FROM notes WHERE ${w} AND chat_id = ?`).bind(v, ctx.chatId).first();
  if (!note) return `找不到記事 #${ref.num ?? "?"}，輸入「記事」查看編號`;
  if (!ctx.env.IMAGES) return "❌ 附圖功能尚未設定（wrangler.toml 缺少 IMAGES 的 KV 設定）";
  await ctx.env.DB.prepare("INSERT OR REPLACE INTO pending_photo (chat_id, user_id, note_id, expires_at) VALUES (?, ?, ?, ?)")
    .bind(ctx.chatId, ctx.userId, note.id, ctx.now + PHOTO_TTL).run();
  await ctx.env.DB.prepare("DELETE FROM pending_day_photo WHERE chat_id = ? AND user_id = ?").bind(ctx.chatId, ctx.userId).run();   // 不要同時等兩種照片
  return textMsg(`📷 請在 5 分鐘內傳一張照片給「${note.text}」`, [quickCamera(), quickCameraRoll()]);
}

async function onImage(cmd, ctx) {
  const db = ctx.env.DB;
  // 先說了「照片」：存到那一天（沒有在等照片時回傳 undefined，照舊流程）
  const day = await dayPhotoOnImage(cmd, ctx);
  if (day !== undefined) return day;
  const p = await db.prepare("SELECT * FROM pending_photo WHERE chat_id = ? AND user_id = ?").bind(ctx.chatId, ctx.userId).first();
  if (!p || p.expires_at < ctx.now) {
    // 一般照片：不回應，只記下編號，之後「小弟 幫我看這張」用得到
    await db.prepare("INSERT OR REPLACE INTO last_media (chat_id, user_id, message_id, created_at) VALUES (?, ?, ?, ?)")
      .bind(ctx.chatId, ctx.userId, cmd.messageId, ctx.now).run();
    return null;
  }
  await db.prepare("DELETE FROM pending_photo WHERE chat_id = ? AND user_id = ?").bind(ctx.chatId, ctx.userId).run();
  const note = await db.prepare("SELECT * FROM notes WHERE id = ? AND chat_id = ?").bind(p.note_id, ctx.chatId).first();
  if (!note) return "這筆記事已經不在了";

  const orig = await getContent(ctx.env, cmd.messageId);
  if (orig.body.byteLength > MAX_IMAGE_BYTES) return "❌ 圖片太大（上限 10MB）";
  let prev = orig;
  try {
    prev = await getContent(ctx.env, cmd.messageId, true);
  } catch {
    // 沒有預覽圖就用原圖
  }
  const key = crypto.randomUUID().replace(/-/g, "");
  const refused = await saveImage(ctx, key, orig, prev);
  if (refused) return `📷 ${refused}`;
  if (note.image_key) await deleteImages(ctx.env, [note]);
  await db.prepare("UPDATE notes SET image_key = ? WHERE id = ?").bind(key, note.id).run();
  return textMsg(`📷 已附圖：#${note.num} ${note.text}`, [quickText("🖼 看圖", `看圖 ${note.num}`), quickText("📝 看記事", "記事")]);
}

async function photoShow(ref, ctx) {
  const [w, v] = refWhere(ref);
  const note = await ctx.env.DB.prepare(`SELECT * FROM notes WHERE ${w} AND chat_id = ?`).bind(v, ctx.chatId).first();
  if (!note) return `找不到記事 #${ref.num}`;
  if (!note.image_key) return textMsg(`#${note.num} ${note.text} 還沒有附圖`, [quickPostback("📷 附圖", { a: "photo", id: note.id }, `附圖給「${note.text}」`)]);
  return [
    `🖼 #${note.num} ${note.text}`,
    imageMsg(`${ctx.origin}/img/${note.image_key}`, `${ctx.origin}/img/${note.image_key}_p`),
  ];
}

async function serveImage(env, key) {
  if (!env.IMAGES) return new Response("Not found", { status: 404 });
  const { value, metadata } = await env.IMAGES.getWithMetadata(`img:${key}`, { type: "arrayBuffer" });
  if (!value) return new Response("Not found", { status: 404 });
  return new Response(value, {
    headers: { "Content-Type": metadata?.type ?? "image/jpeg", "Cache-Control": "private, max-age=86400" },
  });
}

async function setLabel(cmd, ctx) {
  const row = await ctx.env.DB.prepare("SELECT * FROM trackings WHERE num = ? AND chat_id = ?").bind(cmd.id, ctx.chatId).first();
  if (!row) return `找不到追蹤 #${cmd.id}，輸入「列表」查看編號`;
  await ctx.env.DB.prepare("UPDATE trackings SET label = ? WHERE id = ?").bind(cmd.text, row.id).run();
  const updated = { ...row, label: cmd.text };
  return cmd.text ? `📝 已加上備註：${title(updated)}\n之後的通知都會顯示這段備註` : `已清除 #${cmd.id} 的備註`;
}

// ───────────────────────── 排程 ─────────────────────────

export async function tick(env, now, exec) {
  await runTick(env, now, exec);
  // 放最後：盤點舊照片大小不能耽誤提醒和追蹤
  if (now % 600_000 >= 300_000 && now % 600_000 < 360_000) await measureImages(env, now).catch((e) => console.error("照片大小盤點:", e));
}

async function runTick(env, now, exec) {
  const cfg = loadConfig(env);
  // 清理失敗不能害到這一分鐘的追蹤和提醒
  const cleanups = [
    ["DELETE FROM pending WHERE expires_at < ?", now],
    ["DELETE FROM pending_photo WHERE expires_at < ?", now],
    ["DELETE FROM pending_day_photo WHERE expires_at < ?", now],
    ["DELETE FROM kv WHERE key LIKE 'bulk:%' AND updated_at < ?", now - BULK_TTL],
    ["DELETE FROM kv WHERE key LIKE 'announce:%' AND updated_at < ?", now - ANNOUNCE_TTL],
    ["DELETE FROM kv WHERE key LIKE 'ev:%' AND updated_at < ?", now - EVENT_TTL],
    ["DELETE FROM kv WHERE key LIKE 'picked:%' AND updated_at < ?", now - PICK_TTL],
    ["DELETE FROM kv WHERE key LIKE 'rid:%' AND updated_at < ?", now - 600_000],     // 小程式防重複送出的請求代號
  ];
  await cleanupNoteUndo(env, now).catch((e) => console.error("tick 清理失敗:", e));
  await Promise.allSettled(cleanups.map(async ([sql, arg]) => env.DB.prepare(sql).bind(arg).run()))
    .then((rs) => rs.forEach((r) => r.status === "rejected" && console.error("tick 清理失敗:", r.reason)));
  // 每小時清一次舊資料：歷史保留 1 年、照片編號保留 1 天
  if (now % 3_600_000 < 60_000) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM history WHERE created_at < ?").bind(now - 365 * 86400_000),
      env.DB.prepare("DELETE FROM last_media WHERE created_at < ?").bind(now - 86400_000),
    ]).catch((e) => console.error("cleanup:", e));
    await cleanupPhotos(env, now).catch((e) => console.error("photo cleanup:", e));
    await cleanupReports(env, now).catch((e) => console.error("reports cleanup:", e));
    // 回報的去重／次數紀錄過兩天就沒用了；不清的話這張表會一直長大，每分鐘的掃描會吃掉 D1 讀取額度
    await env.DB.prepare("DELETE FROM kv WHERE key LIKE 'report_%' AND updated_at < ?").bind(now - 2 * 86400_000).run()
      .catch((e) => console.error("cleanup:", e));
  }

  // 每個聊天室這一分鐘要推的東西：訊息、到期提醒（推成功才刪）、追蹤的狀態寫入（推成功才寫）
  const byChat = new Map();
  const slot = (chat) => {
    if (!byChat.has(chat)) byChat.set(chat, { msgs: [], reminders: [], commits: [] });
    return byChat.get(chat);
  };

  try {
    for (const [chat, r] of await dueReminders(env, now)) {
      const c = slot(chat);
      c.msgs.push(...r.msgs);
      c.reminders.push(...r.reminders);
    }
  } catch (e) {
    console.error("reminders:", e);
  }

  let results = [];
  try {
    ({ results } = await env.DB.prepare(
      "SELECT * FROM trackings WHERE next_check_at <= ? ORDER BY next_check_at LIMIT ?",
    ).bind(now, MAX_PER_TICK).all());
  } catch (e) {
    console.error("trackings 查詢失敗:", e);
  }

  // 同院區同時段只抓一次列表
  const ctx = { env, now, tables: new Map(), exec };
  const settled = await Promise.allSettled(results.map((row) => checkOne(row, cfg, ctx)));

  // 同一個群組在同一分鐘的通知合併成一則推播，節省額度
  for (const [i, s] of settled.entries()) {
    const row = results[i];
    if (s.status === "rejected") {
      console.error(`tracking #${row.id}:`, s.reason);
      await reportError({ env, now, exec, chatId: row.chat_id }, "tick", s.reason);
      continue;
    }
    const { messages, commit } = s.value;
    if (!messages.length) {
      await commit().catch((e) => console.error(`tracking #${row.id} 寫入失敗:`, e));
      continue;
    }
    // 追蹤已經過了期限很久還送不出去就不再重試，免得永遠卡住
    const stale = ctx.now - row.created_at > (cfg.maxHours + 1) * 3_600_000;
    const c = slot(row.chat_id);
    c.msgs.push(...messages);
    c.commits.push({ row, commit, stale });
  }
  // 快輪到時（剩 5 以內、預計叫號、輪到了），附上「帶」的記事
  for (const [chat, c] of byChat) {
    if (!c.msgs.some((m) => /🟠|🔴|預計叫號|輪到了/.test(m))) continue;
    try {
      const { results: bring } = await env.DB.prepare("SELECT text FROM notes WHERE chat_id = ? AND category = 'bring' ORDER BY id")
        .bind(chat).all();
      if (bring.length) c.msgs.push(`🎒 記得帶：${bring.map((n) => n.text).join("、")}`);
    } catch (e) {
      console.error("帶的記事查詢失敗:", e);
    }
  }
  let muted = new Set();
  try {
    muted = byChat.size ? await mutedChats(env) : muted;
  } catch (e) {
    console.error("mutedChats 失敗:", e);
  }
  await Promise.allSettled([...byChat].map(async ([chat, c]) => {
    // 不推播的聊天室（受邀且沒開推播）：照舊直接處理掉
    const res = muted.has(chat) ? { ok: true, status: 200 } : await push(env, chat, c.msgs);
    if (!res.ok) {
      console.error(`推播失敗 ${chat} (HTTP ${res.status})：${c.reminders.length} 則提醒、${c.commits.length} 筆追蹤通知，稍後重試`);
      if (res.status === 429) await reportError({ env, now, exec, chatId: chat }, "push", "LINE 推播 429：本月額度用完");
      if (res.status === 429) await flagQuotaExhausted(env, chat, now).catch((e) => console.error("額度旗標寫入失敗:", e));
    }
    await settleReminders(env, c.reminders, res.ok, now, exec).catch((e) => console.error("提醒結算失敗:", e));
    for (const { row, commit, stale } of c.commits) {
      if (!res.ok && !stale) continue;   // 沒推出去就不更新狀態，下一分鐘再算一次再推
      if (!res.ok) {
        console.error(`追蹤 #${row.id} 通知一直送不出去，放棄`);
        await reportError({ env, now, exec, chatId: chat }, "push", `追蹤通知推播失敗（HTTP ${res.status}），放棄`);
      }
      await commit().catch((e) => console.error(`tracking #${row.id} 寫入失敗:`, e));
    }
  }));
}

const merge = (a, b) => ({ ...a, ...b, update: { ...a.update, ...b.update }, messages: [...a.messages, ...b.messages] });

/** 依列表 + 個別燈號頁判斷一筆追蹤 */
async function evaluate(row, c, cfg, ctx) {
  let d = null;
  try {
    d = await getDetail(ctx, row.hosp, row.service_id);
  } catch (e) {
    console.warn(`#${row.id} 燈號頁讀取失敗，改用號碼判斷：${e.message}`);
  }

  if (d && c.byCheckin) {
    const r = onDetail(row, d, true, cfg, ctx.now);
    if (r.handled) {
      // 報到順序模式：補上「改為依報到順序」提醒與讀取恢復
      const head = { update: { fail_count: 0, fail_alerted: 0 }, messages: [] };
      if (!row.by_checkin) {
        head.update.by_checkin = 1;
        head.messages.push(`ℹ️ ${title(row)}｜${CHECKIN_NOTE}`);
      }
      if (row.fail_alerted) head.messages.push(`✅ ${title(row)}｜恢復讀取`);
      return merge(head, r);
    }
    return merge(r, onReading(row, c.number, cfg, ctx.now, true));
  }

  const base = keepIfWaiting(onReading(row, c.number, cfg, ctx.now, c.byCheckin), row, d, cfg, ctx.now);
  if (!d || base.done) return base;
  const extra = onDetail(row, d, false, cfg, ctx.now);
  return { ...base, update: { ...extra.update, ...base.update }, messages: [...base.messages, ...extra.messages] };
}

/** 檢查一筆追蹤；回傳 { messages, commit }，commit 才會寫資料庫（有通知時要等推播成功才呼叫） */
async function checkOne(row, cfg, ctx) {
  const db = ctx.env.DB;
  if (!row.service_id || isExpired(row, cfg, ctx.now)) {
    return {
      messages: [row.service_id
        ? `⏹ ${title(row)}｜已追蹤超過 ${cfg.maxHours} 小時，自動移除（最後燈號 ${row.last_number ?? "未知"}，你是 ${row.my_number} 號）`
        : `⏹ #${row.num ?? row.id}｜舊版追蹤資料，已移除，請重新追蹤`],
      commit: async () => {
        await db.prepare("DELETE FROM trackings WHERE id = ?").bind(row.id).run();
        await logHistory({ ...ctx, chatId: row.chat_id }, [{ kind: "track", action: "end", ref_id: row.id,
          text: `${title(row)} ${row.my_number} 號（超過 ${cfg.maxHours} 小時自動移除）` }], { system: true });
      },
    };
  }

  let result;
  try {
    const c = await findClinic(ctx, row.hosp, row.ampm, row.service_id);
    if (c?.fromDetail) c.byCheckin = !!row.by_checkin; // 燈號頁沒有這個標示：沿用上次列表的判斷
    result = c ? await evaluate(row, c, cfg, ctx) : onFailure(row, cfg, ctx.now, "列表中找不到這一診");
  } catch (e) {
    result = onFailure(row, cfg, ctx.now, e.message);
  }

  if (result.update?.fail_alerted === 1 && !row.fail_alerted) {
    await reportError({ env: ctx.env, now: ctx.now, exec: ctx.exec, chatId: row.chat_id }, "ntuh",
      `臺大燈號連續 ${result.update.fail_count} 次讀不到（${result.messages[0]?.match(/（(.*?)）/)?.[1] ?? "未知原因"}）`);
  }

  const commit = async () => {
    if (result.done) {
      await db.prepare("DELETE FROM trackings WHERE id = ?").bind(row.id).run();
      const why = result.messages.find((m) => /輪到|看診中|過號|不在候診/.test(m))?.match(/輪到了|看診中|已過號|過號|不在候診清單/)?.[0];
      await logHistory({ ...ctx, chatId: row.chat_id }, [{ kind: "track", action: "end", ref_id: row.id,
        text: `${title(row)} ${row.my_number} 號${why ? `（${why}）` : ""}` }], { system: true });
    } else {
      const keys = Object.keys(result.update);
      if (keys.length) {
        await db.prepare(`UPDATE trackings SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`)
          .bind(...keys.map((k) => result.update[k]), row.id).run();
      }
    }
  };
  return { messages: result.messages, commit };
}

/** 「額度」：本月 LINE 推播額度與已用量（唯讀，用 reply 回覆，不計額度） */
async function quotaReply(ctx) {
  const q = await getQuota(ctx.env);
  if (!q) return "❌ 查不到 LINE 推播額度，稍後再試";
  if (q.limit === null) return `📨 本月 LINE 推播：已用 ${q.used} 則（沒有上限）`;
  return `📨 本月 LINE 推播：已用 ${q.used} / ${q.limit} 則（剩 ${Math.max(q.limit - q.used, 0)}）\n群組推播按人數計算，每次追蹤通知約會用掉好幾則`;
}

// 測試用
export const __menuCardForTest = (ctx) => menuCard(ctx);
export const __notesReplyForTest = (ctx, ...a) => notesReply(ctx, ...a);
