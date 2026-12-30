// LINE 小程式（LIFF）的 API：/app/api/...
// 資料操作盡量重用聊天指令用的函式與規則（每個聊天室自己的編號、歷史紀錄、幣別），
// 只是回 JSON 而不是 LINE 訊息；而且不會推播任何東西到聊天室（推播會用掉每月額度）。
// 每個請求只看得到簽章 token 裡那個聊天室的資料。

import { authenticate, background } from "./appauth.js";
import { NOTE_CATEGORIES } from "./commands.js";
import { MAX_NOTES_PER_CHAT, MAX_REMINDERS_PER_CHAT, MAX_REMIND_AHEAD, noteLabel, noteHist, NOTE_UNDO_MS, noteUndoKey } from "./notes.js";
import { saveImage } from "./storage.js";
import { invitedPush } from "./access.js";
import { parsePickedDatetime } from "./picker.js";
import { dayIn, toWall, zoneName, zoneNote } from "./tz.js";
import { insertNumbered } from "./seq.js";
import { logHistory, memberName } from "./history.js";
import {
  addExpense, expDelete, expEdit, monthTotal, totalsText, insertPhotoRow, removePhoto, findPhoto, countDayPhotos,
  invitedPhotoLimit, invitedPhotosLeft,
} from "./ledger.js";
import { EXPENSE_CATEGORIES, MAX_CENTS, MAX_PHOTOS_PER_DAY, categorize, expCat, fmtMoney, addDays, CURRENCY_LABEL } from "./expenses.js";
import { getChatName } from "./line.js";
import { reportError } from "./report.js";

const MAX_BODY = 10_000;
const MAX_NOTE_LEN = 30;       // 跟聊天指令一樣
const MAX_TITLE_LEN = 40;
const RECENT_EXPENSES = 20;
const MAX_BACKDATE_DAYS = 3650;
const MAX_REPORT_ROWS = 400;           // 月報裡的明細最多回傳幾筆
const MAX_CAPTION_LEN = 60;            // 跟聊天指令一樣
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;   // 跟聊天照片一樣
const MAX_THUMB_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = MAX_IMAGE_BYTES + MAX_THUMB_BYTES + 64 * 1024;
const UNDO_MS = 10 * 60_000;           // 刪除花費後可以復原的時間
const CHAT_NAME_TTL = 86400_000;       // 群組名稱多久向 LINE 重問一次

const RID_TTL = 120_000;               // 同一個請求代號 2 分鐘內不會重複建立

const COMMON_CURRENCIES = ["NZD", "TWD", "AUD", "USD", "JPY"];

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});
const fail = (status, error, message) => json({ error, message }, status);

class BadRequest extends Error {}
const bad = (msg) => { throw new BadRequest(msg); };

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) bad("內容太長");
  try {
    const b = JSON.parse(text || "{}");
    return b && typeof b === "object" && !Array.isArray(b) ? b : bad("格式不對");
  } catch (e) {
    if (e instanceof BadRequest) throw e;
    return bad("格式不對");
  }
}

const cleanText = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const categoryKey = (v) => (NOTE_CATEGORIES.some((c) => c.key === v) ? v : bad("分類不對"));

/** "30.34"、"1,200" → 分（整數）；不合法丟 BadRequest */
export function parseCents(v) {
  const s = String(v ?? "").replace(/[,，\s]/g, "");
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(s)) bad("金額要是數字，最多兩位小數");
  const cents = Math.round(parseFloat(s) * 100);
  if (!(cents > 0)) bad("金額要大於 0");
  if (cents > MAX_CENTS) bad("金額太大了");
  return cents;
}

function parseDate(v, { now, tz }) {
  const today = dayIn(now, tz);
  if (v == null || v === "") return today;
  const s = String(v);
  const t = Date.parse(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) bad("日期不對");
  if (s > today) bad("不能選未來的日期");
  if (s < addDays(today, -MAX_BACKDATE_DAYS)) bad("日期太久以前了");
  return s;
}

// ───────────────────────── 資料 ─────────────────────────

// 群組名稱存在 kv（每個聊天室一列）：過期先用舊的、背景再問 LINE，不讓畫面等
export async function cachedChatName(ctx) {
  const db = ctx.env.DB, key = `chatname:${ctx.chatId}`;
  const row = await db.prepare("SELECT value, updated_at FROM kv WHERE key = ?").bind(key).first();
  if (row && ctx.now - row.updated_at < CHAT_NAME_TTL) return row.value;
  const ask = async () => {
    const name = await getChatName(ctx.env, ctx.chatId);
    if (name) {
      await db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)").bind(key, name, ctx.now).run();
    }
    return name;
  };
  if (!row) return ask();
  await background(ctx.exec, ask());
  return row.value;
}

async function me(ctx) {
  const db = ctx.env.DB;
  const [name, home, chatName] = await Promise.all([
    memberName(ctx.env, ctx.chatId, ctx.userId),
    homeCurrency(ctx),
    (async () => {
      const inv = ctx.invited ? await db.prepare("SELECT label FROM invited_chats WHERE chat_id = ?").bind(ctx.chatId).first() : null;
      return inv?.label || (ctx.isDirect ? "我的聊天室" : (await cachedChatName(ctx)) || "聊天室");
    })(),
  ]);
  const codes = [...new Set([home, ...COMMON_CURRENCIES].filter(Boolean))];
  const currencies = [
    ...(home ? [] : [{ code: "", label: "預設 $" }]),
    ...codes.map((code) => ({ code, label: CURRENCY_LABEL[code] ?? code })),
  ];
  return {
    name, chatName, today: dayIn(ctx.now, ctx.tz), now: ctx.now,
    nowWall: toWall(ctx.now, ctx.tz), remindEnabled: remindEnabled(ctx), maxNotesPerAdd: MAX_NOTES_PER_ADD,
    timezone: ctx.tz, zone: zoneNote(ctx.tz) ? `${zoneName(ctx.tz)}時間` : "",
    defaultCurrency: home ?? "",
    currencies,
    noteCategories: NOTE_CATEGORIES,
    expenseCategories: EXPENSE_CATEGORIES,
    maxNotes: MAX_NOTES_PER_CHAT, maxNoteLen: MAX_NOTE_LEN, maxTitleLen: MAX_TITLE_LEN,
    maxPhotosPerDay: MAX_PHOTOS_PER_DAY, maxCaptionLen: MAX_CAPTION_LEN, maxImageBytes: MAX_IMAGE_BYTES,
    photosEnabled: Boolean(ctx.env.IMAGES),
  };
}

const noteView = (ctx, n, dueAt = null) => ({
  id: n.id, num: n.num, category: n.category, text: n.text, hasImage: Boolean(n.image_key),
  ...(n.image_key ? { thumb: `/img/${n.image_key}_p`, full: `/img/${n.image_key}` } : {}),
  dueAt, dueWall: dueAt === null ? null : toWall(dueAt, ctx.tz),     // dueWall：畫面直接用 getUTC* 顯示當地時間
});

async function listNotes(ctx) {
  const db = ctx.env.DB;
  const [{ results: rows }, { results: rems }] = await Promise.all([
    db.prepare("SELECT * FROM notes WHERE chat_id = ? ORDER BY id").bind(ctx.chatId).all(),
    db.prepare("SELECT due_at, note_ids FROM reminders WHERE chat_id = ? AND note_ids IS NOT NULL").bind(ctx.chatId).all(),
  ]);
  const due = new Map();
  for (const r of rems) for (const id of r.note_ids.split(",")) if (!due.has(+id) || due.get(+id) > r.due_at) due.set(+id, r.due_at);
  return {
    notes: rows.map((n) => noteView(ctx, n, due.get(n.id) ?? null)),
  };
}

// 小程式一律用內部 id 指定資料：編號會重用，舊畫面不能因此動到別筆
const findNote = (ctx, id) =>
  ctx.env.DB.prepare("SELECT * FROM notes WHERE id = ? AND chat_id = ?").bind(id, ctx.chatId).first();

// ── 提醒（跟聊天室的提醒同一張表；到時由排程推播） ──

// 受邀聊天室沒開 INVITED_PUSH 時，聊天室不能設提醒，小程式也一樣
const remindEnabled = (ctx) => !ctx.invited || invitedPush(ctx.env);

/** "2026-12-08T20:00"（聊天室時區）→ epoch ms */
function parseRemindAt(ctx, v) {
  if (!remindEnabled(ctx)) bad("這個聊天室沒有開放定時提醒");
  const at = parsePickedDatetime({ datetime: v }, ctx.tz);
  if (at === null) bad("提醒時間不對，請再選一次");
  if (at <= ctx.now + 30_000) bad("這個時間已經過了，請選之後的時間");
  if (at > ctx.now + MAX_REMIND_AHEAD) bad("最多只能設一年內的提醒");
  return at;
}

const remindersOf = async (ctx, noteId) => (await ctx.env.DB.prepare(
  "SELECT * FROM reminders WHERE chat_id = ? AND (',' || note_ids || ',') LIKE ? ORDER BY due_at, id",
).bind(ctx.chatId, `%,${noteId},%`).all()).results;

async function checkReminderRoom(ctx) {
  const n = (await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM reminders WHERE chat_id = ?").bind(ctx.chatId).first()).n;
  if (n >= MAX_REMINDERS_PER_CHAT) bad(`提醒最多 ${MAX_REMINDERS_PER_CHAT} 筆，請先取消一些`);
}

const insertReminder = (ctx, notes, at) => insertNumbered(ctx.env.DB, "reminders", ctx.chatId, {
  text: notes.map(noteLabel).join("｜").slice(0, 200), due_at: at, note_ids: notes.map((n) => n.id).join(","), created_by: ctx.userId, created_at: ctx.now,
});

/**
 * 改（at＝時間）或取消（at＝null）畫面上顯示的那一個提醒（這筆記事最早的那個）。
 * 一個提醒掛好幾筆記事時（「明天帶月餅跟餅乾」），只動這一筆，其他記事照原時間提醒。
 */
async function setReminder(ctx, note, at) {
  const db = ctx.env.DB;
  const [first] = await remindersOf(ctx, note.id);
  const others = first ? first.note_ids.split(",").filter((x) => Number(x) !== note.id) : [];
  if (first && !others.length) {
    if (at === null) await db.prepare("DELETE FROM reminders WHERE id = ? AND chat_id = ?").bind(first.id, ctx.chatId).run();
    else await db.prepare("UPDATE reminders SET due_at = ? WHERE id = ? AND chat_id = ?").bind(at, first.id, ctx.chatId).run();
    return;
  }
  if (at !== null) await checkReminderRoom(ctx);
  if (first) await db.prepare("UPDATE reminders SET note_ids = ? WHERE id = ? AND chat_id = ?").bind(others.join(","), first.id, ctx.chatId).run();
  if (at !== null) await insertReminder(ctx, [note], at);
}

const MAX_NOTES_PER_ADD = 10;          // 免費方案一個請求最多 50 個 D1 查詢

/** split＝跟聊天指令一樣用「、」分成多筆 */
async function addNote(ctx, body) {
  const category = categoryKey(body.category ?? "other");
  const raw = String(body.text ?? "");
  const texts = (body.split ? raw.split("、") : [raw]).map((t) => cleanText(t, MAX_NOTE_LEN)).filter(Boolean);
  if (!texts.length) bad("請輸入內容");
  if (texts.length > MAX_NOTES_PER_ADD) bad(`一次最多加 ${MAX_NOTES_PER_ADD} 筆，請分次加`);
  const at = body.remindAt ? parseRemindAt(ctx, body.remindAt) : null;
  const db = ctx.env.DB;
  const count = (await db.prepare("SELECT COUNT(*) AS n FROM notes WHERE chat_id = ?").bind(ctx.chatId).first()).n;
  if (count + texts.length > MAX_NOTES_PER_CHAT) bad(`記事最多 ${MAX_NOTES_PER_CHAT} 筆，請先完成一些`);
  if (at !== null) await checkReminderRoom(ctx);
  const rows = [];
  for (const text of texts) {
    const { id, num } = await insertNumbered(db, "notes", ctx.chatId, { category, text, created_at: ctx.now });
    rows.push({ id, num, category, text });
  }
  await logHistory(ctx, noteHist("add", rows));
  if (at !== null) await insertReminder(ctx, rows, at);
  const notes = rows.map((n) => noteView(ctx, n, at));
  return { note: notes[0], notes };
}

/**
 * 完成＝跟聊天室的「完成 3」一樣把記事刪掉、歷史記「完成」；
 * 但整筆（含提醒）先存 24 小時讓「放回」用，附圖等過期後才由排程刪掉
 */
async function doneNote(ctx, id) {
  const db = ctx.env.DB;
  const note = await findNote(ctx, id);
  if (!note) return null;
  const { results: reminders } = await db.prepare("SELECT * FROM reminders WHERE chat_id = ? AND (',' || note_ids || ',') LIKE ?")
    .bind(ctx.chatId, `%,${note.id},%`).all();
  await db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, ?, ?)")
    .bind(noteUndoKey(ctx.chatId, note.id), JSON.stringify({ note, reminders }), ctx.now).run();
  await db.prepare("DELETE FROM notes WHERE id = ? AND chat_id = ?").bind(note.id, ctx.chatId).run();
  await logHistory(ctx, noteHist("done", [note]));
  return { ok: true, note: { id: note.id, category: note.category, text: note.text } };
}

/** 照原本的 id 寫回去（AUTOINCREMENT 不會把舊 id 給別人）；編號被別筆用掉就給新編號 */
async function reinsert(db, table, row) {
  const put = (r) => db.prepare(`INSERT INTO ${table} (${Object.keys(r).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`)
    .bind(...Object.values(r)).run();
  try {
    await put(row);
  } catch (e) {
    if (!/UNIQUE/i.test(String(e.message))) throw e;
    const max = (await db.prepare(`SELECT COALESCE(MAX(num), 0) AS n FROM ${table} WHERE chat_id = ?`).bind(row.chat_id).first()).n;
    await put({ ...row, num: max + 1 });
  }
}

/** 歷史紀錄的「🛒 買：牛奶」拆回分類和內容 */
export function parseNoteLabel(label) {
  const c = NOTE_CATEGORIES.find((x) => label.startsWith(noteLabel({ category: x.key, text: "" })));
  return c ? { category: c.key, text: label.slice(noteLabel({ category: c.key, text: "" }).length) } : { category: "other", text: label };
}

/**
 * 24 小時內完成、還沒放回的記事（含聊天室裡完成的），新到舊。
 * 以每筆記事最後一個動作為準：完成後又被放回、撤銷、刪除的不列。
 */
async function completedNotes(ctx) {
  const { results } = await ctx.env.DB.prepare(
    `SELECT h.ref_id, h.action, h.text, h.user_name, h.created_at,
        EXISTS (SELECT 1 FROM notes n WHERE n.id = h.ref_id) AS alive
       FROM history h WHERE h.chat_id = ? AND h.kind = 'note' AND h.action IN ('done', 'delete', 'clear', 'undo')
        AND h.ref_id IS NOT NULL AND h.created_at > ?
      ORDER BY h.created_at DESC, h.id DESC LIMIT 300`,
  ).bind(ctx.chatId, ctx.now - NOTE_UNDO_MS).all();
  const seen = new Set();
  return results.filter((r) => !seen.has(r.ref_id) && seen.add(r.ref_id) && r.action === "done" && !r.alive)
    .map((r) => ({ id: r.ref_id, ...parseNoteLabel(r.text), who: r.user_name ?? "", at: r.created_at }));
}

const recentNotes = async (ctx) => ({ notes: (await completedNotes(ctx)).slice(0, 30) });

/**
 * 放回完成的記事。小程式裡完成的有整筆暫存：記事、附圖、提醒一起回來；
 * 聊天室裡完成的只有歷史紀錄：內容和分類回來（沿用原本的 id，還沒到期的提醒會接回去），附圖已經刪了。
 */
async function restoreNote(ctx, body) {
  const db = ctx.env.DB;
  const id = Number(body.id);
  const key = noteUndoKey(ctx.chatId, id);
  const saved = await db.prepare("SELECT value, updated_at FROM kv WHERE key = ?").bind(key).first();
  const snapshot = saved && ctx.now - saved.updated_at <= NOTE_UNDO_MS ? JSON.parse(saved.value) : null;
  const done = snapshot ? null : (await completedNotes(ctx)).find((n) => n.id === id);
  if (!snapshot && !done) bad((await findNote(ctx, id)) ? "已經放回了" : "超過 24 小時，沒辦法放回");
  const count = (await db.prepare("SELECT COUNT(*) AS n FROM notes WHERE chat_id = ?").bind(ctx.chatId).first()).n;
  if (count >= MAX_NOTES_PER_CHAT) bad(`記事最多 ${MAX_NOTES_PER_CHAT} 筆，請先完成一些`);

  let reminders = [];
  if (snapshot) {
    // 先刪再寫回：連按兩次只有一次有效
    if (!(await db.prepare("DELETE FROM kv WHERE key = ?").bind(key).run()).meta.changes) bad("已經放回了");
    reminders = snapshot.reminders;
    await reinsert(db, "notes", snapshot.note);
    for (const r of reminders) {
      if (!(await db.prepare("SELECT 1 FROM reminders WHERE id = ?").bind(r.id).first())) await reinsert(db, "reminders", r);
    }
  } else {
    await insertNumbered(db, "notes", ctx.chatId, { id, category: done.category, text: done.text, created_at: ctx.now });
  }
  const row = await findNote(ctx, id);
  await logHistory(ctx, noteHist("undo", [row]));
  const due = await db.prepare("SELECT MIN(due_at) AS d FROM reminders WHERE chat_id = ? AND (',' || note_ids || ',') LIKE ?")
    .bind(ctx.chatId, `%,${id},%`).first();
  return { note: noteView(ctx, row, due?.d ?? null) };
}

async function editNote(ctx, id, body) {
  const note = await findNote(ctx, id);
  if (!note) return null;
  const category = body.category == null ? note.category : categoryKey(body.category);
  const text = body.text == null ? note.text : cleanText(body.text, MAX_NOTE_LEN) || bad("請輸入內容");
  // remindAt：沒帶＝不動；null＝取消；字串＝新時間。先檢查完再寫入
  const at = body.remindAt === undefined ? undefined : body.remindAt === null ? null : parseRemindAt(ctx, body.remindAt);
  if (at !== undefined) await setReminder(ctx, { ...note, category, text }, at);
  if (category !== note.category || text !== note.text) {
    await ctx.env.DB.prepare("UPDATE notes SET category = ?, text = ? WHERE id = ? AND chat_id = ?").bind(category, text, note.id, ctx.chatId).run();
    await logHistory(ctx, [{ kind: "note", action: "edit", ref_id: note.id, text: `${noteLabel(note)} → ${noteLabel({ category, text })}` }]);
  }
  const [next] = await remindersOf(ctx, note.id);
  return { note: noteView(ctx, { ...note, category, text }, next?.due_at ?? null) };
}

const expenseView = (r, home, names, { now, tz }) => {
  const currency = r.currency || home || "";
  return {
    id: r.id, num: r.num, title: r.title, category: r.category, cents: r.cents, currency,
    money: fmtMoney(r.cents, currency || null), date: r.spent_on, who: names.get(r.user_id) ?? "（某人）",
    today: r.spent_on === dayIn(now, tz),
  };
};

/**
 * hide=3,5：小程式裡按了刪除、還在 5 秒可復原期間的花費。總額和統計先不算它們（明細照列，畫面劃掉）。
 * 只留下整數，可以直接接進 SQL。
 */
function skipSql(hide) {
  const ids = String(hide ?? "").split(",").filter((s) => /^\d{1,15}$/.test(s)).slice(0, 100);
  return ids.length ? ` AND id NOT IN (${ids.join(",")})` : "";
}

async function listExpenses(ctx, hide) {
  const db = ctx.env.DB;
  const [{ results }, home, month] = await Promise.all([
    db.prepare("SELECT * FROM expenses WHERE chat_id = ? ORDER BY spent_on DESC, id DESC LIMIT ?").bind(ctx.chatId, RECENT_EXPENSES).all(),
    homeCurrency(ctx),
    monthTotal(ctx, skipSql(hide)),
  ]);
  const names = new Map();
  await Promise.all([...new Set(results.map((r) => r.user_id).filter(Boolean))].map(async (u) => names.set(u, await memberName(ctx.env, ctx.chatId, u))));
  return { expenses: results.map((r) => expenseView(r, home, names, ctx)), month: month?.n ? month.text : null, monthCount: month?.n ?? 0 };
}

async function createExpense(ctx, body) {
  const cents = parseCents(body.amount);
  const currencyIn = body.currency == null || body.currency === "" ? null : String(body.currency).toUpperCase();
  if (currencyIn && !/^[A-Z]{3}$/.test(currencyIn)) bad("幣別不對");
  const category = body.category == null || body.category === ""
    ? null
    : EXPENSE_CATEGORIES.some((c) => c.key === body.category) ? body.category : bad("分類不對");
  const rawTitle = cleanText(body.title, MAX_TITLE_LEN);
  const title = rawTitle || (category ? expCat(category).name : bad("請輸入內容"));
  const day = parseDate(body.date, ctx);
  const r = await addExpense(ctx, { cents, title, category: category ?? categorize(title), day, currency: currencyIn });
  return { id: r.id, num: r.num, line: r.line };
}


// ───────────────────────── 花費月報 ─────────────────────────

function parseMonth(v, { now, tz }) {
  const cur = dayIn(now, tz).slice(0, 7);
  if (v == null || v === "") return cur;
  const s = String(v);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s) || s > cur || s < "2000-01") bad("月份不對");
  return s;
}
const monthRange = (m) => [`${m}-01`, `${m}-31`];

async function homeCurrency(ctx) {
  if (ctx.currency !== undefined) return ctx.currency;
  return (await ctx.env.DB.prepare("SELECT currency FROM chat_settings WHERE chat_id = ?").bind(ctx.chatId).first())?.currency || null;
}

async function nameMap(ctx, userIds) {
  const names = new Map();
  await Promise.all([...new Set(userIds.filter(Boolean))].map(async (u) => names.set(u, await memberName(ctx.env, ctx.chatId, u))));
  return names;
}

/**
 * 月報：依「幣別」分開統計（不換算、不相加）。每個幣別各自有總額、分類、每天、每個人；
 * 明細（最多 400 筆，新到舊）與每天的照片張數另外給，給畫面點某一天時用。
 */
async function monthReport(ctx, monthIn, hide) {
  const month = parseMonth(monthIn, ctx);
  const [from, to] = monthRange(month);
  const db = ctx.env.DB;
  const W = "chat_id = ? AND spent_on BETWEEN ? AND ?";
  const args = [ctx.chatId, from, to];
  const SUMS = W + skipSql(hide);
  const [home, byCat, byDay, byUser, detail, photos, firstExp, firstPhoto] = await Promise.all([
    homeCurrency(ctx),
    db.prepare(`SELECT currency, category, SUM(cents) AS total, COUNT(*) AS n FROM expenses WHERE ${SUMS} GROUP BY currency, category`).bind(...args).all(),
    db.prepare(`SELECT currency, spent_on AS day, SUM(cents) AS total, COUNT(*) AS n FROM expenses WHERE ${SUMS} GROUP BY currency, spent_on`).bind(...args).all(),
    db.prepare(`SELECT currency, user_id, SUM(cents) AS total, COUNT(*) AS n FROM expenses WHERE ${SUMS} GROUP BY currency, user_id`).bind(...args).all(),
    db.prepare(`SELECT * FROM expenses WHERE ${W} ORDER BY spent_on DESC, id DESC LIMIT ?`).bind(...args, MAX_REPORT_ROWS).all(),
    db.prepare("SELECT day, COUNT(*) AS n FROM day_photos WHERE chat_id = ? AND day BETWEEN ? AND ? GROUP BY day").bind(ctx.chatId, from, to).all(),
    db.prepare("SELECT MIN(spent_on) AS d FROM expenses WHERE chat_id = ?").bind(ctx.chatId).first(),
    db.prepare("SELECT MIN(day) AS d FROM day_photos WHERE chat_id = ?").bind(ctx.chatId).first(),
  ]);
  const names = await nameMap(ctx, [...byUser.results.map((r) => r.user_id), ...detail.results.map((r) => r.user_id)]);

  // 每個幣別一包（NULL 幣別＝聊天室幣別，兩邊合併）
  const groups = new Map();
  const group = (cur) => {
    const code = cur || home || "";
    if (!groups.has(code)) groups.set(code, { currency: code, cents: 0, n: 0, cats: new Map(), days: new Map(), people: new Map() });
    return groups.get(code);
  };
  const bump = (map, key, total, n) => { const e = map.get(key) ?? { cents: 0, n: 0 }; e.cents += total; e.n += n; map.set(key, e); };
  for (const r of byCat.results) { const g = group(r.currency); g.cents += r.total; g.n += r.n; bump(g.cats, r.category, r.total, r.n); }
  for (const r of byDay.results) bump(group(r.currency).days, r.day, r.total, r.n);
  for (const r of byUser.results) bump(group(r.currency).people, r.user_id ?? "", r.total, r.n);

  const money = (cents, code) => fmtMoney(cents, code || null);
  const sorted = (map, f) => [...map].map(([k, v]) => f(k, v)).sort((a, b) => b.cents - a.cents);
  const homeKey = home || "";
  const currencies = [...groups.values()]
    .sort((a, b) => (a.currency === homeKey ? -1 : b.currency === homeKey ? 1 : a.currency < b.currency ? -1 : 1))
    .map((g) => ({
      currency: g.currency, label: CURRENCY_LABEL[g.currency] ?? (g.currency || "預設 $"), cents: g.cents, money: money(g.cents, g.currency), count: g.n,
      categories: sorted(g.cats, (key, v) => ({ key, cents: v.cents, money: money(v.cents, g.currency), count: v.n })),
      days: [...g.days].map(([day, v]) => ({ day, cents: v.cents, money: money(v.cents, g.currency), count: v.n })).sort((a, b) => (a.day < b.day ? -1 : 1)),
      people: sorted(g.people, (id, v) => ({ name: id ? names.get(id) ?? "（某人）" : "（某人）", cents: v.cents, money: money(v.cents, g.currency), count: v.n })),
    }));

  const count = currencies.reduce((a, g) => a + g.count, 0);
  const earliest = [firstExp?.d, firstPhoto?.d].filter(Boolean).sort()[0];
  return {
    month, currencies, count,
    entries: detail.results.map((r) => expenseView(r, home, names, ctx)),
    truncated: count > detail.results.length,
    photoDays: Object.fromEntries(photos.results.map((p) => [p.day, p.n])),
    earliest: earliest ? earliest.slice(0, 7) : month,
  };
}

async function viewExpense(ctx, id) {
  const row = await ctx.env.DB.prepare("SELECT * FROM expenses WHERE id = ? AND chat_id = ?").bind(id, ctx.chatId).first();
  if (!row) return null;
  return expenseView(row, await homeCurrency(ctx), await nameMap(ctx, [row.user_id]), ctx);
}

/** 修改花費：金額、內容、分類、日期、幣別（沒給的不動），跟聊天室的「改花費」同一個函式 */
async function patchExpense(ctx, id, body) {
  const row = await ctx.env.DB.prepare("SELECT * FROM expenses WHERE id = ? AND chat_id = ?").bind(id, ctx.chatId).first();
  if (!row) return null;
  const cmd = { ref: { id: row.id } };
  if (body.amount != null) cmd.cents = parseCents(body.amount);
  if (body.title != null) cmd.title = cleanText(body.title, MAX_TITLE_LEN) || bad("請輸入內容");
  if (body.category != null) cmd.category = EXPENSE_CATEGORIES.some((c) => c.key === body.category) ? body.category : bad("分類不對");
  if (body.date != null) cmd.day = parseDate(body.date, ctx);
  if (body.currency !== undefined) {
    const c = body.currency === null || body.currency === "" ? null : String(body.currency).toUpperCase();
    if (c && !/^[A-Z]{3}$/.test(c)) bad("幣別不對");
    cmd.currency = c;
  }
  await expEdit(cmd, ctx);
  return { expense: await viewExpense(ctx, row.id) };
}

const undoKey = (ctx) => `app-undo:${ctx.chatId}:${ctx.userId}`;

/** 刪除花費：先把整列記在 kv（10 分鐘內可以「復原」，連編號、記帳的人一起還原） */
async function deleteExpense(ctx, id) {
  const db = ctx.env.DB;
  const row = await db.prepare("SELECT * FROM expenses WHERE id = ? AND chat_id = ?").bind(id, ctx.chatId).first();
  if (!row) return null;
  await db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(undoKey(ctx), JSON.stringify(row), ctx.now).run();
  await expDelete({ id: row.id }, ctx);
  return { ok: true };
}

async function restoreExpense(ctx) {
  const db = ctx.env.DB;
  const saved = await db.prepare("SELECT value, updated_at FROM kv WHERE key = ?").bind(undoKey(ctx)).first();
  if (!saved || ctx.now - saved.updated_at > UNDO_MS) bad("太久了，沒辦法復原");
  const r = JSON.parse(saved.value);
  if (r.chat_id !== ctx.chatId) bad("沒辦法復原");
  await reinsert(db, "expenses", r);
  await db.prepare("DELETE FROM kv WHERE key = ?").bind(undoKey(ctx)).run();
  await logHistory(ctx, [{ kind: "expense", action: "undo", ref_id: r.id, text: `${r.title} ${fmtMoney(r.cents, r.currency || (await homeCurrency(ctx)))}` }]);
  const expense = await viewExpense(ctx, r.id);
  return { num: expense.num, expense };
}

// ───────────────────────── 照片相簿 ─────────────────────────

const photoView = (r, names) => ({
  id: r.id, day: r.day, seq: r.seq, caption: r.caption ?? "", who: r.user_id ? names.get(r.user_id) ?? "（某人）" : "（某人）",
  thumb: `/img/${r.image_key}_p`, full: `/img/${r.image_key}`,
});

/** 一個月的照片，依日期新到舊；每天附當天的花費總額（依幣別分開） */
async function listPhotos(ctx, monthIn, hide) {
  const month = parseMonth(monthIn, ctx);
  const [from, to] = monthRange(month);
  const db = ctx.env.DB;
  const [photos, spent, home, left, firstPhoto] = await Promise.all([
    db.prepare("SELECT * FROM day_photos WHERE chat_id = ? AND day BETWEEN ? AND ? ORDER BY day DESC, seq").bind(ctx.chatId, from, to).all(),
    db.prepare("SELECT spent_on AS day, currency, SUM(cents) AS total FROM expenses WHERE chat_id = ? AND spent_on BETWEEN ? AND ?" + skipSql(hide) + " GROUP BY spent_on, currency").bind(ctx.chatId, from, to).all(),
    homeCurrency(ctx),
    invitedPhotosLeft(ctx),
    db.prepare("SELECT MIN(day) AS d FROM day_photos WHERE chat_id = ?").bind(ctx.chatId).first(),
  ]);
  const names = await nameMap(ctx, photos.results.map((r) => r.user_id));
  const spendByDay = new Map();
  for (const r of spent.results) spendByDay.set(r.day, [...(spendByDay.get(r.day) ?? []), r]);
  const days = [];
  for (const r of photos.results) {
    if (days.at(-1)?.day !== r.day) days.push({ day: r.day, spend: spendByDay.get(r.day) ? totalsText(spendByDay.get(r.day), home) : "", photos: [] });
    days.at(-1).photos.push(photoView(r, names));
  }
  return {
    month, days, count: photos.results.length, earliest: firstPhoto?.d ? firstPhoto.d.slice(0, 7) : month,
    invitedLeft: left, invitedLimit: ctx.invited ? invitedPhotoLimit(ctx.env) : null,
  };
}

const photoById = (ctx, id) => ctx.env.DB.prepare("SELECT * FROM day_photos WHERE id = ? AND chat_id = ?").bind(id, ctx.chatId).first();

async function patchPhoto(ctx, id, body) {
  const row = await photoById(ctx, id);
  if (!row) return null;
  const caption = body.caption === undefined ? row.caption ?? "" : cleanText(body.caption, MAX_CAPTION_LEN);
  await ctx.env.DB.prepare("UPDATE day_photos SET caption = ? WHERE id = ? AND chat_id = ?").bind(caption || null, row.id, ctx.chatId).run();
  return { photo: photoView({ ...row, caption }, await nameMap(ctx, [row.user_id])) };
}

async function deletePhoto(ctx, id) {
  const row = await photoById(ctx, id);
  if (!row) return null;
  await removePhoto(ctx, row);
  return { ok: true };
}

/** 判斷圖片格式（看檔頭，不信瀏覽器給的 type）；不是常見圖片回傳 null */
function sniffImage(bytes) {
  const b = new Uint8Array(bytes.slice(0, 12));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

/**
 * 新增照片到某一天：multipart，image＝大圖，thumb＝縮圖（沒給就用大圖）。
 * 儲存位置與上限跟聊天室傳的照片一樣：KV 兩個 key（原圖、_p）、每天 30 張、受邀聊天室每天的總額度。
 */
async function uploadPhoto(ctx, request, url) {
  if (!ctx.env.IMAGES) bad("照片功能尚未設定");
  const day = parseDate(url.searchParams.get("day"), ctx);
  const declared = Number(request.headers.get("content-length"));
  if (declared > MAX_UPLOAD_BYTES) return fail(413, "too_large", "圖片太大（上限 10MB）");
  if (!/^multipart\/form-data/i.test(request.headers.get("content-type") ?? "")) bad("格式不對");

  // 先擋掉明顯超過的：不用先把圖寫進 KV 再退掉
  if ((await countDayPhotos(ctx, day)) >= MAX_PHOTOS_PER_DAY) bad(`這天已經 ${MAX_PHOTOS_PER_DAY} 張了（每天最多 ${MAX_PHOTOS_PER_DAY} 張）`);
  if (ctx.invited && (await invitedPhotosLeft(ctx)) <= 0) bad(`這個聊天室今天最多存 ${invitedPhotoLimit(ctx.env)} 張照片（保護免費額度），明天再存吧`);

  let form;
  try { form = await request.formData(); } catch { bad("格式不對"); }
  const image = form.get("image");
  if (!image || typeof image === "string") bad("沒有收到圖片");
  if (image.size > MAX_IMAGE_BYTES) return fail(413, "too_large", "圖片太大（上限 10MB）");
  const body = await image.arrayBuffer();
  const type = sniffImage(body);
  if (!type) bad("只能存圖片（JPG、PNG、GIF、WebP）");
  let prev = body, prevType = type;
  const thumb = form.get("thumb");
  if (thumb && typeof thumb !== "string" && thumb.size > 0) {
    if (thumb.size > MAX_THUMB_BYTES) bad("縮圖太大");
    const t = await thumb.arrayBuffer();
    const tt = sniffImage(t);
    if (!tt) bad("縮圖格式不對");
    prev = t; prevType = tt;
  }
  const caption = cleanText(form.get("caption"), MAX_CAPTION_LEN) || null;

  const key = crypto.randomUUID().replace(/-/g, "");
  const refused = await saveImage(ctx, key, { body, type }, { body: prev, type: prevType });
  if (refused) return fail(507, "storage_full", refused);
  const ins = await insertPhotoRow(ctx, day, key, caption);     // 失敗時會把剛寫的圖刪掉
  if (ins.full) bad(`這天已經 ${MAX_PHOTOS_PER_DAY} 張了（每天最多 ${MAX_PHOTOS_PER_DAY} 張）`);
  if (ins.daily) bad(`這個聊天室今天最多存 ${invitedPhotoLimit(ctx.env)} 張照片（保護免費額度），明天再存吧`);
  const row = await findPhoto(ctx, day, ins.seq);
  return { photo: photoView(row, await nameMap(ctx, [row.user_id])), invitedLeft: await invitedPhotosLeft(ctx) };
}

// ───────────────────────── 防重複送出 ─────────────────────────

/**
 * 畫面每次「新增」都帶一個請求代號（rid）；網路慢、連點、逾時後再試時，同一個代號只會建立一次，
 * 重複的請求直接拿到第一次的結果（不會再多一筆）。只用 kv 一列、2 分鐘後過期（排程順便清掉），
 * 沒帶 rid 的舊畫面照舊。內容不同（fp 不一樣）的請求不算重複。
 * 失敗（丟錯）就放掉，讓使用者可以再試。
 */
async function dedupe(ctx, rid, fp, run, status = 200) {
  // run 可以直接回 Response（例如 413）：原樣送出、不記錄
  const send = (r) => (r instanceof Response ? r : json(r, status));
  if (typeof rid !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(rid)) return send(await run());
  const db = ctx.env.DB, key = `rid:${ctx.chatId}:${ctx.userId}:${rid}`;
  await db.prepare("DELETE FROM kv WHERE key = ? AND updated_at < ?").bind(key, ctx.now - RID_TTL).run();
  const claim = await db.prepare("INSERT OR IGNORE INTO kv (key, value, updated_at) VALUES (?, ?, ?)")
    .bind(key, JSON.stringify({ fp, s: 0 }), ctx.now).run();
  if (!claim.meta.changes) {
    const prev = await db.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first();
    const v = prev ? JSON.parse(prev.value) : null;
    if (v && v.fp === fp) {
      return v.s ? json(v.b, v.s) : fail(409, "in_progress", "上一次的送出還在處理，請稍後再看一下有沒有存到");
    }
    return send(await run());       // 同代號但內容不同：當成新的，不記錄
  }
  try {
    const data = await run();
    if (data instanceof Response) { await db.prepare("DELETE FROM kv WHERE key = ?").bind(key).run(); return data; }
    await db.prepare("UPDATE kv SET value = ? WHERE key = ?").bind(JSON.stringify({ fp, s: status, b: data }), key).run();
    return json(data, status);
  } catch (e) {
    await db.prepare("DELETE FROM kv WHERE key = ?").bind(key).run().catch(() => {});
    throw e;
  }
}

async function fingerprint(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const bodyDedupe = async (ctx, body, run, status) => {
  const { rid, ...rest } = body;
  return dedupe(ctx, rid, await fingerprint(JSON.stringify(rest)), () => run(rest), status);
};

// ───────────────────────── 路由 ─────────────────────────

// 開啟時一次拿 me 和第一個畫面的資料。清單讀失敗時 data 給 null，頁面再照一般方式重抓、顯示錯誤
async function boot(ctx, params) {
  const view = params.get("view"), hide = params.get("hide");
  const read = () => (view === "expense" ? listExpenses(ctx, hide)
    : view === "report" ? monthReport(ctx, null, hide)
    : view === "photos" ? listPhotos(ctx, null, hide)
    : listNotes(ctx));
  const [meData, data] = await Promise.all([
    me(ctx),
    read().catch(async (e) => {
      console.error("app boot 清單失敗:", view, e);
      await reportError({ env: ctx.env, exec: ctx.exec }, "app", `GET boot ${view}: ${e?.name}: ${e?.message}`);
      return null;
    }),
  ]);
  return { me: meData, data };
}

export async function handleAppApi(request, env, exec) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/app\/api\/?/, "");
  const method = request.method;

  const auth = await authenticate(request, env, Date.now(), exec).catch((e) => {
    console.error("app auth:", e);
    return { status: 500, error: "server_error" };
  });
  if (!auth.ctx) return fail(auth.status, auth.error);
  const ctx = auth.ctx;
  ctx.exec = exec;

  try {
    let m;
    if (method === "GET" && path === "boot") return json(await boot(ctx, url.searchParams));
    if (method === "GET" && path === "me") return json(await me(ctx));
    if (method === "GET" && path === "notes") return json(await listNotes(ctx));
    const gone = () => fail(404, "not_found", "這筆已經不在了");
    if (method === "GET" && path === "notes/recent") return json(await recentNotes(ctx));
    if (method === "POST" && path === "notes") return await bodyDedupe(ctx, await readBody(request), (b) => addNote(ctx, b), 201);
    if (method === "POST" && path === "notes/restore") return json(await restoreNote(ctx, await readBody(request)), 201);
    if ((m = path.match(/^notes\/(\d+)\/done$/)) && method === "POST") {
      const r = await doneNote(ctx, Number(m[1]));
      return r ? json(r) : gone();
    }
    if ((m = path.match(/^notes\/(\d+)$/)) && method === "PATCH") {
      const r = await editNote(ctx, Number(m[1]), await readBody(request));
      return r ? json(r) : gone();
    }
    if ((m = path.match(/^expenses\/(\d+)$/)) && method === "PATCH") {
      const r = await patchExpense(ctx, Number(m[1]), await readBody(request));
      return r ? json(r) : gone();
    }
    if (method === "POST" && path === "expenses/restore") return json(await restoreExpense(ctx), 201);
    if (method === "GET" && path === "report") return json(await monthReport(ctx, url.searchParams.get("month"), url.searchParams.get("hide")));
    if (method === "GET" && path === "photos") return json(await listPhotos(ctx, url.searchParams.get("month"), url.searchParams.get("hide")));
    if (method === "POST" && path === "photos") {
      // 上傳以 ?rid= 防重複（內容太大不比對，同代號就視為同一張）
      return await dedupe(ctx, url.searchParams.get("rid"), "photo", () => uploadPhoto(ctx, request, url), 201);
    }
    if ((m = path.match(/^photos\/(\d+)$/)) && (method === "PATCH" || method === "DELETE")) {
      const r = method === "PATCH" ? await patchPhoto(ctx, Number(m[1]), await readBody(request)) : await deletePhoto(ctx, Number(m[1]));
      return r ? json(r) : gone();
    }
    if ((m = path.match(/^expenses\/(\d+)$/)) && method === "DELETE") {
      const id = Number(m[1]);
      const exists = await ctx.env.DB.prepare("SELECT 1 FROM expenses WHERE id = ? AND chat_id = ?").bind(id, ctx.chatId).first();
      if (!exists) return gone();
      // ?undo=1＝撤銷剛記的那筆（歷史記「撤銷」）；其他＝刪除（10 分鐘內可用「復原」找回）
      if (url.searchParams.get("undo") === "1") { await expDelete({ id }, ctx, true); return json({ ok: true }); }
      return json(await deleteExpense(ctx, id));
    }
    if (method === "GET" && path === "expenses") return json(await listExpenses(ctx, url.searchParams.get("hide")));
    if (method === "POST" && path === "expenses") return await bodyDedupe(ctx, await readBody(request), (b) => createExpense(ctx, b), 201);
  } catch (e) {
    if (e instanceof BadRequest) return fail(400, "bad_request", e.message);
    console.error("app api 失敗:", path, e);
    await reportError({ env, exec }, "app", `${method} ${path}: ${e?.name}: ${e?.message}`);
    return fail(500, "server_error", "發生錯誤，請稍後再試");
  }
  return fail(404, "not_found");
}
