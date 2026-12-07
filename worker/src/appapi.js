// LINE 小程式（LIFF）的 API：/app/api/...
// 資料操作盡量重用聊天指令用的函式與規則（每個聊天室自己的編號、歷史紀錄、幣別），
// 只是回 JSON 而不是 LINE 訊息；而且不會推播任何東西到聊天室（推播會用掉每月額度）。
// 每個請求只看得到簽章 token 裡那個聊天室的資料。

import { authenticate } from "./appauth.js";
import { NOTE_CATEGORIES } from "./commands.js";
import { MAX_NOTES_PER_CHAT, catOf, noteLabel, noteHist, deleteImages } from "./notes.js";
import { insertNumbered } from "./seq.js";
import { logHistory, memberName } from "./history.js";
import { addExpense, expDelete, monthTotal } from "./ledger.js";
import { EXPENSE_CATEGORIES, MAX_CENTS, categorize, expCat, fmtMoney, taipeiDay, addDays } from "./expenses.js";
import { getChatName } from "./line.js";
import { reportError } from "./report.js";

const MAX_BODY = 10_000;
const MAX_NOTE_LEN = 30;       // 跟聊天指令一樣
const MAX_TITLE_LEN = 40;
const RECENT_EXPENSES = 20;
const MAX_BACKDATE_DAYS = 3650;

const CURRENCY_LABEL = { TWD: "台幣", AUD: "澳幣", USD: "美元", JPY: "日圓", EUR: "歐元", GBP: "英鎊", HKD: "港幣", NZD: "紐幣", SGD: "新幣", CNY: "人民幣", KRW: "韓元" };
const COMMON_CURRENCIES = ["TWD", "AUD", "USD", "JPY"];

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

function parseDate(v, now) {
  const today = taipeiDay(now);
  if (v == null || v === "") return today;
  const s = String(v);
  const t = Date.parse(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) bad("日期不對");
  if (s > today) bad("不能選未來的日期");
  if (s < addDays(today, -MAX_BACKDATE_DAYS)) bad("日期太久以前了");
  return s;
}

// ───────────────────────── 資料 ─────────────────────────

async function me(ctx) {
  const db = ctx.env.DB;
  const [name, setting, inv] = await Promise.all([
    memberName(ctx.env, ctx.chatId, ctx.userId),
    db.prepare("SELECT currency FROM chat_settings WHERE chat_id = ?").bind(ctx.chatId).first(),
    ctx.invited ? db.prepare("SELECT label FROM invited_chats WHERE chat_id = ?").bind(ctx.chatId).first() : null,
  ]);
  const chatName = inv?.label || (ctx.isDirect ? "我的聊天室" : (await getChatName(ctx.env, ctx.chatId)) || "聊天室");
  const home = setting?.currency || null;
  const codes = [...new Set([home, ...COMMON_CURRENCIES].filter(Boolean))];
  const currencies = [
    ...(home ? [] : [{ code: "", label: "預設 $" }]),
    ...codes.map((code) => ({ code, label: CURRENCY_LABEL[code] ?? code })),
  ];
  return {
    name, chatName, today: taipeiDay(ctx.now), now: ctx.now,
    defaultCurrency: home ?? "",
    currencies,
    noteCategories: NOTE_CATEGORIES,
    expenseCategories: EXPENSE_CATEGORIES,
    maxNotes: MAX_NOTES_PER_CHAT, maxNoteLen: MAX_NOTE_LEN, maxTitleLen: MAX_TITLE_LEN,
  };
}

async function listNotes(ctx) {
  const db = ctx.env.DB;
  const [{ results: rows }, { results: rems }] = await Promise.all([
    db.prepare("SELECT * FROM notes WHERE chat_id = ? ORDER BY id").bind(ctx.chatId).all(),
    db.prepare("SELECT due_at, note_ids FROM reminders WHERE chat_id = ? AND note_ids IS NOT NULL").bind(ctx.chatId).all(),
  ]);
  const due = new Map();
  for (const r of rems) for (const id of r.note_ids.split(",")) if (!due.has(+id) || due.get(+id) > r.due_at) due.set(+id, r.due_at);
  return {
    notes: rows.map((n) => ({ num: n.num, category: n.category, text: n.text, hasImage: Boolean(n.image_key), dueAt: due.get(n.id) ?? null })),
  };
}

const findNote = (ctx, num) =>
  ctx.env.DB.prepare("SELECT * FROM notes WHERE num = ? AND chat_id = ?").bind(num, ctx.chatId).first();

/** 新增（restore＝復原剛完成的那筆，歷史記成「撤銷」） */
async function addNote(ctx, body, restore = false) {
  const category = categoryKey(body.category ?? "other");
  const text = cleanText(body.text, MAX_NOTE_LEN) || bad("請輸入內容");
  const db = ctx.env.DB;
  const count = (await db.prepare("SELECT COUNT(*) AS n FROM notes WHERE chat_id = ?").bind(ctx.chatId).first()).n;
  if (count + 1 > MAX_NOTES_PER_CHAT) bad(`記事最多 ${MAX_NOTES_PER_CHAT} 筆，請先完成一些`);
  const { id, num } = await insertNumbered(db, "notes", ctx.chatId, { category, text, created_at: ctx.now });
  await logHistory(ctx, noteHist(restore ? "undo" : "add", [{ id, category, text }]));
  return { note: { num, category, text, hasImage: false, dueAt: null } };
}

/** 完成＝跟聊天室的「完成 3」一樣，把記事刪掉（附圖一起刪），歷史記「完成」 */
async function doneNote(ctx, num) {
  const note = await findNote(ctx, num);
  if (!note) return null;
  await deleteImages(ctx.env, [note]);
  await ctx.env.DB.prepare("DELETE FROM notes WHERE id = ? AND chat_id = ?").bind(note.id, ctx.chatId).run();
  await logHistory(ctx, noteHist("done", [note]));
  return { ok: true, note: { category: note.category, text: note.text } };
}

async function editNote(ctx, num, body) {
  const note = await findNote(ctx, num);
  if (!note) return null;
  const category = body.category == null ? note.category : categoryKey(body.category);
  const text = body.text == null ? note.text : cleanText(body.text, MAX_NOTE_LEN) || bad("請輸入內容");
  if (category !== note.category || text !== note.text) {
    await ctx.env.DB.prepare("UPDATE notes SET category = ?, text = ? WHERE id = ? AND chat_id = ?").bind(category, text, note.id, ctx.chatId).run();
    await logHistory(ctx, [{ kind: "note", action: "edit", ref_id: note.id, text: `${noteLabel(note)} → ${noteLabel({ category, text })}` }]);
  }
  return { note: { num: note.num, category, text, hasImage: Boolean(note.image_key), dueAt: null } };
}

const expenseView = (r, home, names, now) => {
  const currency = r.currency || home || "";
  return {
    num: r.num, title: r.title, category: r.category, cents: r.cents, currency,
    money: fmtMoney(r.cents, currency || null), date: r.spent_on, who: names.get(r.user_id) ?? "（某人）",
    today: r.spent_on === taipeiDay(now),
  };
};

async function listExpenses(ctx) {
  const db = ctx.env.DB;
  const [{ results }, setting, month] = await Promise.all([
    db.prepare("SELECT * FROM expenses WHERE chat_id = ? ORDER BY spent_on DESC, id DESC LIMIT ?").bind(ctx.chatId, RECENT_EXPENSES).all(),
    db.prepare("SELECT currency FROM chat_settings WHERE chat_id = ?").bind(ctx.chatId).first(),
    monthTotal(ctx),
  ]);
  const names = new Map();
  await Promise.all([...new Set(results.map((r) => r.user_id).filter(Boolean))].map(async (u) => names.set(u, await memberName(ctx.env, ctx.chatId, u))));
  const home = setting?.currency || null;
  return { expenses: results.map((r) => expenseView(r, home, names, ctx.now)), month: month?.n ? month.text : null, monthCount: month?.n ?? 0 };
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
  const day = parseDate(body.date, ctx.now);
  const r = await addExpense(ctx, { cents, title, category: category ?? categorize(title), day, currency: currencyIn });
  return { num: r.num, line: r.line };
}

// ───────────────────────── 路由 ─────────────────────────

export async function handleAppApi(request, env, exec) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/app\/api\/?/, "");
  const method = request.method;

  const auth = await authenticate(request, env).catch((e) => {
    console.error("app auth:", e);
    return { status: 500, error: "server_error" };
  });
  if (!auth.ctx) return fail(auth.status, auth.error);
  const ctx = auth.ctx;
  ctx.exec = exec;

  try {
    let m;
    if (method === "GET" && path === "me") return json(await me(ctx));
    if (method === "GET" && path === "notes") return json(await listNotes(ctx));
    if (method === "POST" && path === "notes") return json(await addNote(ctx, await readBody(request)), 201);
    if (method === "POST" && path === "notes/restore") return json(await addNote(ctx, await readBody(request), true), 201);
    if ((m = path.match(/^notes\/(\d+)\/done$/)) && method === "POST") {
      const r = await doneNote(ctx, Number(m[1]));
      return r ? json(r) : fail(404, "not_found", "這筆記事已經完成或刪除了");
    }
    if ((m = path.match(/^notes\/(\d+)$/)) && method === "PATCH") {
      const r = await editNote(ctx, Number(m[1]), await readBody(request));
      return r ? json(r) : fail(404, "not_found", "這筆記事已經完成或刪除了");
    }
    if ((m = path.match(/^expenses\/(\d+)$/)) && method === "DELETE") {
      const num = Number(m[1]);
      const exists = await ctx.env.DB.prepare("SELECT 1 FROM expenses WHERE num = ? AND chat_id = ?").bind(num, ctx.chatId).first();
      if (!exists) return fail(404, "not_found", "這筆花費已經刪除了");
      await expDelete({ num }, ctx, url.searchParams.get("undo") === "1");
      return json({ ok: true });
    }
    if (method === "GET" && path === "expenses") return json(await listExpenses(ctx));
    if (method === "POST" && path === "expenses") return json(await createExpense(ctx, await readBody(request)), 201);
  } catch (e) {
    if (e instanceof BadRequest) return fail(400, "bad_request", e.message);
    console.error("app api 失敗:", path, e);
    await reportError({ env, exec }, "app", `${method} ${path}: ${e?.name}: ${e?.message}`);
    return fail(500, "server_error", "發生錯誤，請稍後再試");
  }
  return fail(404, "not_found");
}
