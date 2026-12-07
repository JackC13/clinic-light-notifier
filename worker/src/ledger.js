// 花費紀錄、每天的照片：資料庫操作與回覆（沒有 AI，只用 reply）
//
//   wrangler.toml [vars]
//     PHOTO_RETENTION_DAYS        照片保留幾天（沒設＝永久保留）
//     INVITED_PHOTO_DAILY_LIMIT   受邀聊天室每天最多存幾張（預設 10；家人聊天室只受每天 30 張的限制）

import { textMsg, quickPostback, quickText, quickUri, quickDatetime, quickCamera, quickCameraRoll, getContent, imageMsg } from "./line.js";
import { dateOpts, parsePickedDate } from "./picker.js";
import { dayIn, dayStartIn, parseZone, zoneName, zoneNote } from "./tz.js";
import { formatWhen } from "./when.js";
import { memberName, logHistory } from "./history.js";
import { insertNumbered, refWhere } from "./seq.js";
import { appLink } from "./appauth.js";
import { EXPENSE_HELP, MAX_PHOTOS_PER_DAY, expCat, fmtMoney, fmtDay, taipeiDay, addDays } from "./expenses.js";

const PHOTO_TTL = 5 * 60_000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const RECENT_CAPTION_MS = 30 * 60_000;         // 「備註 xxx」（沒寫編號）只補在 30 分鐘內存的照片
const DEFAULT_INVITED_PHOTOS = 10;
const CAROUSEL_PAGE = 10;
const WEEK = "日一二三四五六";

const dayLabel = (day, { now, tz }) => {
  const dow = WEEK[new Date(`${day}T00:00:00Z`).getUTCDay()];
  const today = dayIn(now, tz);
  const rel = day === today ? "今天 " : day === addDays(today, -1) ? "昨天 " : "";
  return `${rel}${fmtDay(day, now)}（${dow}）`;
};

async function currencyOf(ctx) {
  if (ctx.currency === undefined) {
    const row = await ctx.env.DB.prepare("SELECT currency FROM chat_settings WHERE chat_id = ?").bind(ctx.chatId).first();
    ctx.currency = row?.currency || null;
  }
  return ctx.currency;
}

/** 同一份帳可能有好幾種幣別：依幣別分開加總（不換算、不相加），聊天室的幣別排最前面 */
export function totalsText(rows, cur) {
  const sums = new Map();
  for (const r of rows) sums.set(r.currency || cur || "", (sums.get(r.currency || cur || "") ?? 0) + r.total);
  const home = cur || "";
  const keys = [...sums.keys()].sort((a, b) => (a === home ? -1 : b === home ? 1 : a < b ? -1 : 1));
  return keys.map((k) => fmtMoney(sums.get(k), k || null)).join("｜");
}
const rowMoney = (r, cur) => fmtMoney(r.cents, r.currency || cur);

const userName = (ctx, userId) => (userId ? memberName(ctx.env, ctx.chatId, userId) : "（某人）");

// ───────────────────────── 花費 ─────────────────────────

/** 記一筆花費，回傳 { id（內部）, num（這個聊天室的編號）, line }（line 是「💰 已記 #12 …」） */
export async function addExpense(ctx, { cents, title, category, day, currency }) {
  const spentOn = day ?? dayIn(ctx.now, ctx.tz);
  const [cur, name] = await Promise.all([currencyOf(ctx), userName(ctx, ctx.userId)]);
  // 記下當時的幣別：之後改「幣別」不會改到以前的金額
  const own = currency || cur || null;
  const { id, num } = await insertNumbered(ctx.env.DB, "expenses", ctx.chatId, {
    user_id: ctx.userId || null, cents, title, category, spent_on: spentOn, created_at: ctx.now, currency: own,
  });
  const money = fmtMoney(cents, own);
  await logHistory(ctx, [{ kind: "expense", action: "add", ref_id: id, text: `${title} ${money}（${expCat(category).name}）` }]);
  return { id, num, line: `💰 已記 #${num} ${title} ${money}（${expCat(category).name}｜${name}｜${fmtDay(spentOn, ctx.now)}${zoneNote(ctx.tz)}）` };
}

export async function expAdd(cmd, ctx) {
  const { id, line } = await addExpense(ctx, cmd);
  return textMsg(line, [
    quickPostback("↩️ 撤銷", { a: "expundo", id }, "撤銷"),
    quickDatetime("📅 改日期", { a: "expday", id }, dateOpts(ctx.now, ctx.tz)),
    quickText("💰 本月花費", "花費"),
    quickText("📷 存單據", "照片"),
  ]);
}

/** 「📅 改日期」：用花費的內部 id（只改這個聊天室的）更新 spent_on；日期不能是未來 */
export async function expSetDay(d, params, ctx) {
  const row = await findExpense(ctx, { id: Number(d.id) });
  if (!row) return "這筆花費已經刪除了";
  const day = parsePickedDate(params);
  if (!day) return "❌ 沒有收到日期，請再選一次";
  if (day > dayIn(ctx.now, ctx.tz)) return "❌ 不能選未來的日期";
  return expEdit({ ref: { id: row.id }, day }, ctx);
}

/** ref：{ num }＝使用者打的編號；{ id }＝按鈕帶的內部 id */
async function findExpense(ctx, ref) {
  const [w, v] = refWhere(ref);
  return ctx.env.DB.prepare(`SELECT * FROM expenses WHERE ${w} AND chat_id = ?`).bind(v, ctx.chatId).first();
}

export async function expDelete(ref, ctx, undo = false) {
  const row = await findExpense(ctx, ref);
  if (!row) return undo ? "已經刪除了" : `找不到花費 #${ref.num}，輸入「花費」查看編號`;
  await ctx.env.DB.prepare("DELETE FROM expenses WHERE id = ? AND chat_id = ?").bind(row.id, ctx.chatId).run();
  const money = rowMoney(row, await currencyOf(ctx));
  await logHistory(ctx, [{ kind: "expense", action: undo ? "undo" : "delete", ref_id: row.id, text: `${row.title} ${money}` }]);
  return `${undo ? "↩️ 已撤銷" : "🗑 已刪除"}花費 #${row.num} ${row.title} ${money}`;
}

export async function expEdit(cmd, ctx) {
  const row = await findExpense(ctx, cmd.ref ?? { num: cmd.id });
  if (!row) return `找不到花費 #${cmd.id}，輸入「花費」查看編號`;
  const cur = await currencyOf(ctx);
  const cents = cmd.cents ?? row.cents;
  const title = cmd.title ?? row.title;
  const category = cmd.category ?? row.category;
  const spentOn = cmd.day ?? row.spent_on;
  const own = cmd.currency === undefined ? row.currency : cmd.currency || cur || null;
  await ctx.env.DB.prepare("UPDATE expenses SET cents = ?, title = ?, category = ?, spent_on = ?, currency = ? WHERE id = ? AND chat_id = ?")
    .bind(cents, title, category, spentOn, own, row.id, ctx.chatId).run();
  const show = (t, c, k, d, o) => `${t} ${fmtMoney(c, o || cur)}（${expCat(k).name}｜${fmtDay(d, ctx.now)}）`;
  const before = show(row.title, row.cents, row.category, row.spent_on, row.currency);
  const after = show(title, cents, category, spentOn, own);
  await logHistory(ctx, [{ kind: "expense", action: "edit", ref_id: row.id, text: `${before} → ${after}` }]);
  return textMsg(`✏️ 已修改 #${row.num}\n${before}\n→ ${after}`, [
    quickDatetime("📅 改日期", { a: "expday", id: row.id }, dateOpts(ctx.now, ctx.tz)),
    quickText("💰 本月花費", "花費"),
  ]);
}

export async function currencyCmd(cmd, ctx) {
  const db = ctx.env.DB;
  if (cmd.code === undefined) {
    const cur = await currencyOf(ctx);
    return cur ? `💱 這個聊天室的幣別：${cur}（金額顯示成 ${fmtMoney(12345, cur)}）\n換幣別：幣別 TWD　/　清除：幣別 清除`
      : "💱 還沒設定幣別，金額只顯示 $（不換算）。\n設定：幣別 AUD　/　幣別 TWD";
  }
  // 舊資料沒存幣別的（以前＝跟著聊天室）：換幣別前先固定成原本的幣別
  const old = await currencyOf(ctx);
  if (old && old !== cmd.code) {
    await db.prepare("UPDATE expenses SET currency = ? WHERE chat_id = ? AND currency IS NULL").bind(old, ctx.chatId).run();
  }
  await db.prepare("INSERT INTO chat_settings (chat_id, currency) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET currency = excluded.currency")
    .bind(ctx.chatId, cmd.code || null).run();
  ctx.currency = cmd.code || null;
  const kept = old ? `以前記的維持 ${old}` : "以前沒標幣別的金額會一起顯示成這個幣別";
  return cmd.code ? `💱 幣別設為 ${cmd.code}，之後顯示成 ${fmtMoney(12345, cmd.code)}（只影響新記的帳；${old === cmd.code ? "幣別沒有變" : kept}）`
    : `💱 已清除幣別，之後新記的金額只顯示 $${old ? `（以前記的維持 ${old}）` : ""}`;
}

/** 「時區」「時區 雪梨」：提醒、日期、小程式都用這個時區 */
export async function timezoneCmd({ input }, ctx) {
  const nowText = (tz) => formatWhen(ctx.now, ctx.now, tz).replace(/^今天 /, "");
  const usage = "換時區：時區 雪梨／時區 Australia/Sydney／時區 台北";
  if (!input) return `🕒 這個聊天室的時區：${zoneName(ctx.tz)}（現在 ${nowText(ctx.tz)}）\n${usage}`;
  const tz = parseZone(input);
  if (!tz) return `❌ 看不懂時區「${input.slice(0, 30)}」\n${usage}`;
  try {
    await ctx.env.DB.prepare("INSERT INTO chat_settings (chat_id, timezone) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET timezone = excluded.timezone")
      .bind(ctx.chatId, tz).run();
  } catch (e) {
    console.error("時區儲存失敗:", e);
    return "❌ 沒有存成功（管理者需要先跑資料庫更新 0016_chat_timezone）";
  }
  return `🕒 時區設為 ${zoneName(tz)}，現在是 ${nowText(tz)}\n之後的提醒和日期都用這個時區。已經設好的提醒在原本的時刻響，輸入「提醒列表」看當地時間。`;
}

export const expHelp = () => textMsg(EXPENSE_HELP, [quickText("💰 本月花費", "花費"), quickText("📷 存單據", "照片"), quickText("☰ 選單", "選單")]);

/** 這個月的總額（選單上的小標籤）；還沒跑 migration 時回傳 null */
export async function monthTotal(ctx) {
  const today = dayIn(ctx.now, ctx.tz);
  try {
    const { results } = await ctx.env.DB.prepare("SELECT currency, SUM(cents) AS total, COUNT(*) AS n FROM expenses WHERE chat_id = ? AND spent_on BETWEEN ? AND ? GROUP BY currency")
      .bind(ctx.chatId, `${today.slice(0, 7)}-01`, `${today.slice(0, 7)}-31`).all();
    return { text: totalsText(results, await currencyOf(ctx)), n: results.reduce((a, r) => a + r.n, 0) };
  } catch {
    return null;
  }
}

const MAX_LINES = 8;

export async function expQuery(cmd, ctx) {
  const db = ctx.env.DB;
  const cur = await currencyOf(ctx);
  const where = ["chat_id = ?", "spent_on BETWEEN ? AND ?"];
  const args = [ctx.chatId, cmd.from, cmd.to];
  if (cmd.category) { where.push("category = ?"); args.push(cmd.category); }
  const W = where.join(" AND ");
  const catName = cmd.category ? expCat(cmd.category) : null;
  const head = `${catName ? `${catName.icon} ${catName.name} ` : ""}${cmd.label}${zoneNote(ctx.tz)}`;

  const [sumRows, byCatRows, byUserRows, recent, photos] = await Promise.all([
    db.prepare(`SELECT currency, SUM(cents) AS total, COUNT(*) AS n FROM expenses WHERE ${W} GROUP BY currency`).bind(...args).all(),
    db.prepare(`SELECT category, currency, SUM(cents) AS total, COUNT(*) AS n FROM expenses WHERE ${W} GROUP BY category, currency`).bind(...args).all(),
    db.prepare(`SELECT user_id, currency, SUM(cents) AS total FROM expenses WHERE ${W} GROUP BY user_id, currency`).bind(...args).all(),
    db.prepare(`SELECT * FROM expenses WHERE ${W} ORDER BY spent_on DESC, id DESC LIMIT ?`).bind(...args, cmd.day ? 30 : MAX_LINES).all(),
    db.prepare("SELECT day, COUNT(*) AS n FROM day_photos WHERE chat_id = ? AND day BETWEEN ? AND ? GROUP BY day").bind(ctx.chatId, cmd.from, cmd.to).all(),
  ]);
  // 依幣別分開加總（不換算、不相加）；分類、人的順序用原始數字大小排（只是排序）
  const sum = { n: sumRows.results.reduce((a, r) => a + r.n, 0) };
  const group = (rows, key) => {
    const g = new Map();
    for (const r of rows) {
      const e = g.get(r[key]) ?? { [key]: r[key], rows: [], n: 0, raw: 0 };
      e.rows.push(r); e.n += r.n ?? 0; e.raw += r.total;
      g.set(r[key], e);
    }
    return [...g.values()].sort((a, b) => b.raw - a.raw);
  };
  const byCat = { results: group(byCatRows.results, "category") };
  const byUser = { results: group(byUserRows.results, "user_id") };
  const photoByDay = new Map(photos.results.map((p) => [p.day, p.n]));
  const photoTotal = [...photoByDay.values()].reduce((a, b) => a + b, 0);

  const reportLink = await appLink(ctx.env, ctx.chatId, "report", ctx.now);
  const quick = cmd.day
    ? [quickText("📷 看這天的照片", `照片 ${cmd.day === dayIn(ctx.now, ctx.tz) ? "今天" : fmtDay(cmd.day, ctx.now)}`), quickText("💰 本月花費", "花費")]
    : [quickText("上個月", "花費 上個月"), quickText("本週", "花費 本週"), quickText("📷 單據", "照片"), quickText("花費說明", "花費 說明")];

  if (reportLink) quick.unshift(quickUri("📊 看月報", reportLink));

  if (!sum.n) {
    const lines = [`💰 ${head}還沒有花費紀錄。`];
    if (photoTotal) lines.push(`📷 這段期間有 ${photoTotal} 張照片`);
    lines.push("記一筆：花 85 午餐");
    return textMsg(lines.join("\n"), quick);
  }

  const names = new Map();
  const users = new Set([...byUser.results.map((u) => u.user_id), ...recent.results.map((r) => r.user_id)]);
  await Promise.all([...users].map(async (u) => names.set(u, await userName(ctx, u))));

  const lines = [`💰 ${head}花費 ${totalsText(sumRows.results, cur)}（${sum.n} 筆）`];
  if (!cmd.category && byCat.results.length > 1) {
    lines.push("", ...byCat.results.map((c) => `${expCat(c.category).icon} ${expCat(c.category).name} ${totalsText(c.rows, cur)}（${c.n}）`));
  }
  if (byUser.results.length > 1 || (byUser.results.length === 1 && !cmd.day)) {
    lines.push("", `👤 ${byUser.results.map((u) => `${names.get(u.user_id)} ${totalsText(u.rows, cur)}`).join("｜")}`);
  }
  lines.push("", cmd.day ? "📋 當天明細" : `🕘 最近 ${recent.results.length} 筆`);
  for (const r of recent.results) {
    const photo = photoByDay.get(r.spent_on) ? `📷${photoByDay.get(r.spent_on)}` : "";
    lines.push(`#${r.num} ${cmd.day ? "" : `${fmtDay(r.spent_on, ctx.now)}${photo} `}${r.title} ${rowMoney(r, cur)}｜${names.get(r.user_id)}`);
  }
  if (!cmd.day && sum.n > recent.results.length) lines.push(`…還有 ${sum.n - recent.results.length} 筆`);
  if (cmd.day) {
    lines.push("", photoByDay.get(cmd.day) ? `📷 這天有 ${photoByDay.get(cmd.day)} 張照片／單據` : "📷 這天沒有照片");
  } else if (photoTotal) {
    const days = [...photoByDay].sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, 8).map(([d, n]) => `${fmtDay(d, ctx.now)}（${n}）`);
    lines.push("", `📷 有照片的日子：${days.join("、")}`);
  }
  lines.push("", "改：改花費 編號 金額　/　刪：刪除花費 編號");
  return textMsg(lines.join("\n"), quick);
}

// ───────────────────────── 每天的照片 ─────────────────────────

export const invitedPhotoLimit = (env) => {
  const n = parseInt(env.INVITED_PHOTO_DAILY_LIMIT, 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_INVITED_PHOTOS;
};

const countDay = async (ctx, day) =>
  (await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM day_photos WHERE chat_id = ? AND day = ?").bind(ctx.chatId, day).first()).n;

/** 今天（台北時間）這個聊天室已經存了幾張 */
async function savedToday(ctx) {
  const start = dayStartIn(dayIn(ctx.now, ctx.tz), ctx.tz);
  return (await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM day_photos WHERE chat_id = ? AND created_at >= ?").bind(ctx.chatId, start).first()).n;
}

const imgUrl = (ctx, key, preview = false) => `${ctx.origin}/img/${key}${preview ? "_p" : ""}`;

/**
 * 把照片記到某一天（圖片已經寫進 KV）：編號與每天 30 張上限在同一個 SQL 裡判斷，撞到編號就重試；
 * 受邀聊天室再檢查今天的總額度。失敗時 KV 裡的圖會一併刪掉。
 * 回傳 { id, seq } | { full: true }（那天滿了）| { daily: true }（受邀聊天室今天額度用完）
 */
export async function insertPhotoRow(ctx, day, key, caption = null) {
  const db = ctx.env.DB;
  let id = null;
  for (let i = 0; i < 6 && id === null; i++) {
    try {
      const r = await db.prepare(
        `INSERT INTO day_photos (chat_id, day, seq, image_key, caption, user_id, created_at)
         SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ? FROM day_photos WHERE chat_id = ? AND day = ? HAVING COUNT(*) < ?`,
      ).bind(ctx.chatId, day, key, caption, ctx.userId, ctx.now, ctx.chatId, day, MAX_PHOTOS_PER_DAY).run();
      if (!r.meta.changes) break;
      id = r.meta.last_row_id;
    } catch (e) {
      if (!/UNIQUE/i.test(String(e.message)) || i === 5) {
        await deleteKeys(ctx.env, [key]);
        throw e;
      }
    }
  }
  if (id === null) {
    await deleteKeys(ctx.env, [key]);
    return { full: true };
  }
  // 受邀聊天室一次傳很多張時，前面的檢查會一起通過：照編號排序，超過今天額度的退掉
  if (ctx.invited) {
    const start = dayStartIn(dayIn(ctx.now, ctx.tz), ctx.tz);
    const rank = (await db.prepare("SELECT COUNT(*) AS n FROM day_photos WHERE chat_id = ? AND created_at >= ? AND id <= ?").bind(ctx.chatId, start, id).first()).n;
    if (rank > invitedPhotoLimit(ctx.env)) {
      await db.prepare("DELETE FROM day_photos WHERE id = ?").bind(id).run();
      await deleteKeys(ctx.env, [key]);
      return { daily: true };
    }
  }
  const row = await db.prepare("SELECT seq FROM day_photos WHERE id = ?").bind(id).first();
  return { id, seq: row.seq };
}

/** 這個聊天室今天（台北時間）還能存幾張？家人聊天室不限（回傳 null） */
export async function invitedPhotosLeft(ctx) {
  return ctx.invited ? Math.max(0, invitedPhotoLimit(ctx.env) - (await savedToday(ctx))) : null;
}

export const countDayPhotos = countDay;

export async function dayPhotoAsk(cmd, ctx) {
  if (!ctx.env.IMAGES) return "❌ 照片功能尚未設定（wrangler.toml 缺少 IMAGES 的 KV 設定）";
  if (!ctx.userId) return "❌ 抓不到你的 LINE 帳號，無法存照片";
  const day = cmd.day ?? dayIn(ctx.now, ctx.tz);
  const n = await countDay(ctx, day);
  if (n >= MAX_PHOTOS_PER_DAY) return `📷 ${dayLabel(day, ctx)} 已經 ${n} 張了（每天最多 ${MAX_PHOTOS_PER_DAY} 張）。要存到別天：存照片 12/5`;
  const db = ctx.env.DB;
  await db.batch([
    db.prepare("INSERT OR REPLACE INTO pending_day_photo (chat_id, user_id, day, expires_at) VALUES (?, ?, ?, ?)").bind(ctx.chatId, ctx.userId, day, ctx.now + PHOTO_TTL),
    db.prepare("DELETE FROM pending_photo WHERE chat_id = ? AND user_id = ?").bind(ctx.chatId, ctx.userId),   // 附圖給記事的等待取消
  ]);
  return textMsg([
    `📷 接下來 5 分鐘，你傳的照片都會存到 ${dayLabel(day, ctx)}`,
    `（目前 ${n} 張，每天最多 ${MAX_PHOTOS_PER_DAY} 張）`,
    "價目牌、帳單、截圖都可以；一次傳好幾張也行，別人傳的不會收。",
    "存好後可以：照片備註 超市收據",
  ].join("\n"), [quickCamera(), quickCameraRoll(), quickDatetime("📅 存到別天", { a: "dpday" }, dateOpts(ctx.now, ctx.tz))]);
}

/** 「📅 存到別天」選好日期：改成存到那一天（日期不能是未來） */
export function dayPhotoPicked(params, ctx) {
  const day = parsePickedDate(params);
  if (!day) return "❌ 沒有收到日期，請再選一次";
  if (day > dayIn(ctx.now, ctx.tz)) return "❌ 不能選未來的日期";
  return dayPhotoAsk({ day }, ctx);
}

/**
 * 照片事件：這個人正在「存照片」的時段內就存起來。
 * 沒有在等照片時回傳 undefined（交給原本的流程：附圖給記事、小弟看圖）。
 */
export async function dayPhotoOnImage(cmd, ctx) {
  const db = ctx.env.DB;
  if (!ctx.userId) return undefined;
  const p = await db.prepare("SELECT * FROM pending_day_photo WHERE chat_id = ? AND user_id = ?").bind(ctx.chatId, ctx.userId).first();
  if (!p || p.expires_at < ctx.now) return undefined;
  if (!ctx.env.IMAGES) return "❌ 照片功能尚未設定（wrangler.toml 缺少 IMAGES 的 KV 設定）";

  const label = dayLabel(p.day, ctx);
  const full = `📷 ${label} 已經 ${MAX_PHOTOS_PER_DAY} 張了（每天最多 ${MAX_PHOTOS_PER_DAY} 張）。要存到別天：存照片 12/5`;
  if ((await countDay(ctx, p.day)) >= MAX_PHOTOS_PER_DAY) return full;
  if (ctx.invited && (await savedToday(ctx)) >= invitedPhotoLimit(ctx.env)) {
    return `📷 這個聊天室今天最多存 ${invitedPhotoLimit(ctx.env)} 張照片（保護免費額度），明天再存吧`;
  }

  const orig = await getContent(ctx.env, cmd.messageId);
  if (orig.body.byteLength > MAX_IMAGE_BYTES) return "❌ 圖片太大（上限 10MB）";
  let prev = orig;
  try {
    prev = await getContent(ctx.env, cmd.messageId, true);
  } catch {
    // 沒有預覽圖就用原圖
  }
  const key = crypto.randomUUID().replace(/-/g, "");
  await ctx.env.IMAGES.put(`img:${key}`, orig.body, { metadata: { type: orig.type } });
  await ctx.env.IMAGES.put(`img:${key}_p`, prev.body, { metadata: { type: prev.type } });

  const ins = await insertPhotoRow(ctx, p.day, key);
  if (ins.full) return full;
  if (ins.daily) return `📷 這個聊天室今天最多存 ${invitedPhotoLimit(ctx.env)} 張照片（保護免費額度），明天再存吧`;
  // 「小弟 幫我看這張」也能看到這張
  await db.prepare("INSERT OR REPLACE INTO last_media (chat_id, user_id, message_id, created_at) VALUES (?, ?, ?, ?)")
    .bind(ctx.chatId, ctx.userId, cmd.messageId, ctx.now).run().catch(() => {});
  return textMsg(`📷 已存到 ${label} 第 ${ins.seq} 張`, [
    quickText("🖼 看這天", `照片 ${fmtDay(p.day, ctx.now)}`),
    quickText("💰 花費", "花費"),
  ]);
}

export async function deleteKeys(env, keys) {
  if (!env.IMAGES) return;
  await Promise.allSettled(keys.flatMap((k) => [env.IMAGES.delete(`img:${k}`), env.IMAGES.delete(`img:${k}_p`)]));
}

export async function findPhoto(ctx, day, n) {
  return ctx.env.DB.prepare("SELECT * FROM day_photos WHERE chat_id = ? AND day = ? AND seq = ?").bind(ctx.chatId, day, n).first();
}

export async function dayPhotoCaption(cmd, ctx) {
  const db = ctx.env.DB;
  let row;
  if (cmd.n != null) {
    row = await findPhoto(ctx, cmd.day, cmd.n);
    if (!row) return `${dayLabel(cmd.day, ctx)} 沒有第 ${cmd.n} 張照片，輸入「照片 ${fmtDay(cmd.day, ctx.now)}」查看`;
  } else {
    row = ctx.userId ? await db.prepare("SELECT * FROM day_photos WHERE chat_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1").bind(ctx.chatId, ctx.userId).first() : null;
    if (cmd.orUsage && (!row || ctx.now - row.created_at > RECENT_CAPTION_MS)) {
      return "❓ 格式：備註 3 帶健保卡和報告（不寫內容＝清除備註）\n\n輸入「說明」看完整用法";
    }
    if (!row) return "你還沒有存過照片。先說「照片」再傳照片吧";
  }
  await db.prepare("UPDATE day_photos SET caption = ? WHERE id = ?").bind(cmd.text, row.id).run();
  return textMsg(`📝 已備註 ${dayLabel(row.day, ctx)} 第 ${row.seq} 張：${cmd.text}`, [
    quickText("🖼 看這天", `照片 ${fmtDay(row.day, ctx.now)}`),
  ]);
}

/** 刪一張照片（圖片、資料列、歷史紀錄）；聊天指令與小程式共用 */
export async function removePhoto(ctx, row) {
  await deleteKeys(ctx.env, [row.image_key]);
  await ctx.env.DB.prepare("DELETE FROM day_photos WHERE id = ? AND chat_id = ?").bind(row.id, ctx.chatId).run();
  await logHistory(ctx, [{ kind: "photo", action: "delete", ref_id: row.id, text: `${dayLabel(row.day, ctx)} 第 ${row.seq} 張${row.caption ? `（${row.caption}）` : ""}` }]);
  return `🗑 已刪除 ${dayLabel(row.day, ctx)} 第 ${row.seq} 張照片`;
}

export async function dayPhotoDelete(cmd, ctx) {
  const row = await findPhoto(ctx, cmd.day, cmd.n);
  if (!row) return `${dayLabel(cmd.day, ctx)} 沒有第 ${cmd.n} 張照片`;
  return removePhoto(ctx, row);
}

function photoMessages(ctx, row) {
  return [
    `🖼 ${dayLabel(row.day, ctx)} 第 ${row.seq} 張${row.caption ? `：${row.caption}` : ""}`,
    imageMsg(imgUrl(ctx, row.image_key), imgUrl(ctx, row.image_key, true)),
  ];
}

export async function dayPhotoShow(cmd, ctx) {
  const row = await findPhoto(ctx, cmd.day, cmd.n);
  return row ? photoMessages(ctx, row) : `${dayLabel(cmd.day, ctx)} 沒有第 ${cmd.n} 張照片`;
}

/** 輪播上「看圖」按鈕 */
export async function dayPhotoById(id, ctx) {
  const row = await ctx.env.DB.prepare("SELECT * FROM day_photos WHERE id = ? AND chat_id = ?").bind(id, ctx.chatId).first();
  return row ? photoMessages(ctx, row) : "這張照片已經刪除了";
}

/** 「照片 12/7」：那天的照片（輪播）、花費與總額 */
export async function dayPhotoList(cmd, ctx) {
  const db = ctx.env.DB;
  const cur = await currencyOf(ctx);
  const label = dayLabel(cmd.day, ctx);
  const [photos, spent] = await Promise.all([
    db.prepare("SELECT * FROM day_photos WHERE chat_id = ? AND day = ? ORDER BY seq").bind(ctx.chatId, cmd.day).all(),
    db.prepare("SELECT * FROM expenses WHERE chat_id = ? AND spent_on = ? ORDER BY id").bind(ctx.chatId, cmd.day).all(),
  ]);
  const rows = photos.results;
  const add = quickText("📷 加照片到這天", `存照片 ${fmtDay(cmd.day, ctx.now)}`);
  if (!rows.length && !spent.results.length) {
    return textMsg(`📷 ${label} 沒有照片，也沒有花費紀錄。`, [add]);
  }

  const total = totalsText(spent.results.map((r) => ({ currency: r.currency, total: r.cents })), cur);
  const lines = [`📷 ${label}`, rows.length ? `照片／單據 ${rows.length} 張` : "這天沒有照片"];
  for (const r of rows) lines.push(`  #${r.seq}${r.caption ? ` ${r.caption}` : ""}`);
  if (spent.results.length) {
    const names = new Map();
    await Promise.all([...new Set(spent.results.map((r) => r.user_id))].map(async (u) => names.set(u, await userName(ctx, u))));
    lines.push("", `💰 這天花費 ${total}（${spent.results.length} 筆）`);
    for (const r of spent.results.slice(0, 15)) lines.push(`  #${r.num} ${r.title} ${rowMoney(r, cur)}｜${names.get(r.user_id)}`);
    if (spent.results.length > 15) lines.push(`  …還有 ${spent.results.length - 15} 筆`);
  } else {
    lines.push("", "💰 這天沒有花費紀錄");
  }
  lines.push("", "刪照片：刪除照片 12/7 2　/　備註：照片備註 12/7 2 內容");

  const pages = Math.max(1, Math.ceil(rows.length / CAROUSEL_PAGE));
  const page = Math.min(Math.max(cmd.page ?? 1, 1), pages);
  const slice = rows.slice((page - 1) * CAROUSEL_PAGE, page * CAROUSEL_PAGE);
  const quick = [add];
  if (page < pages) quick.unshift(quickText(`➡️ 下一頁（${page + 1}/${pages}）`, `照片 ${fmtDay(cmd.day, ctx.now)} 第${page + 1}頁`));
  if (pages > 1) lines.splice(1, 0, `（第 ${page}/${pages} 頁）`);
  const msgs = [textMsg(lines.join("\n"), quick)];
  if (slice.length) {
    msgs.push({
      type: "flex",
      altText: `📷 ${label} 的照片（${rows.length} 張）`,
      contents: {
        type: "carousel",
        contents: slice.map((r) => ({
          type: "bubble", size: "kilo",
          hero: { type: "image", url: imgUrl(ctx, r.image_key, true), size: "full", aspectRatio: "3:4", aspectMode: "fit", backgroundColor: "#F2F5F7" },
          body: {
            type: "box", layout: "vertical", spacing: "xs", paddingAll: "md",
            contents: [
              { type: "text", text: `#${r.seq}`, weight: "bold", size: "sm" },
              { type: "text", text: r.caption || "（沒有備註）", size: "xs", wrap: true, color: r.caption ? "#12324A" : "#888888" },
            ],
          },
          footer: {
            type: "box", layout: "vertical", paddingAll: "sm",
            contents: [{ type: "button", style: "secondary", height: "sm",
              action: { type: "postback", label: "看圖", data: JSON.stringify({ a: "dphoto", id: r.id }), displayText: `看圖 ${fmtDay(r.day, ctx.now)} #${r.seq}` } }],
          },
        })),
      },
    });
  }
  return msgs;
}

/** 每小時：超過保留天數的照片（PHOTO_RETENTION_DAYS 沒設就永久保留）。每次最多處理 8 張，免得超過 subrequest 上限 */
export async function cleanupPhotos(env, now) {
  const days = parseInt(env.PHOTO_RETENTION_DAYS, 10);
  if (!Number.isFinite(days) || days <= 0) return 0;
  const cutoff = addDays(taipeiDay(now), -days);
  const { results } = await env.DB.prepare("SELECT id, image_key FROM day_photos WHERE day < ? ORDER BY day LIMIT 8").bind(cutoff).all();
  if (!results.length) return 0;
  await deleteKeys(env, results.map((r) => r.image_key));
  await env.DB.prepare(`DELETE FROM day_photos WHERE id IN (${results.map(() => "?").join(",")})`).bind(...results.map((r) => r.id)).run();
  return results.length;
}
