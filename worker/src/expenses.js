// 花費紀錄 + 每天的照片：指令解析、分類、金額格式（純函式，不用 AI）
//
//   花 85 午餐 / 花85午餐 / 午餐 85 / warehouse 32.5 / 花 80 尿布 牛奶 #小孩
//   昨天 午餐 85 / 12/5 加油 60
//   花費 / 花費 上個月 / 花費 本週 / 花費 餐飲 / 花費 12/7
//   刪除花費 12 / 改花費 12 90 / 幣別 AUD
//   照片 / 收據（存今天）/ 存照片 12/5 / 照片 12/7（看那天）/ 照片備註 2 xxx / 刪除照片 12/7 2
//
// 這裡只認「有明確記帳語氣」的句子；其他指令（完成 3、追蹤 25 王小明…）一律在 commands.js 先處理，
// 沒有動詞的「<詞> <金額>」只在最後才試，而且要求很保守。

import { parseWhen } from "./when.js";

const TZ = 8 * 3600_000;
export const MAX_CENTS = 99_999_999;           // 999,999.99
export const MAX_PHOTOS_PER_DAY = 30;

export const EXPENSE_CATEGORIES = [
  { key: "food", name: "餐飲", icon: "🍽" },
  { key: "transport", name: "交通", icon: "🚗" },
  { key: "daily", name: "日用", icon: "🧴" },
  { key: "medical", name: "醫療", icon: "💊" },
  { key: "kids", name: "小孩", icon: "🍼" },
  { key: "other", name: "其他", icon: "📦" },
];
export const expCat = (key) => EXPENSE_CATEGORIES.find((c) => c.key === key) ?? EXPENSE_CATEGORIES.at(-1);
const CAT_BY_NAME = Object.fromEntries(EXPENSE_CATEGORIES.map((c) => [c.name, c.key]));
const CAT_ALIAS = { 吃: "food", 飲食: "food", 餐費: "food", 吃的: "food", 車: "transport", 交通費: "transport", 生活: "daily", 日常: "daily",
  生活用品: "daily", 醫藥: "medical", 看病: "medical", 兒童: "kids", 孩子: "kids", 寶寶: "kids", 小朋友: "kids" };
const catKey = (name) => CAT_BY_NAME[name] ?? CAT_ALIAS[name] ?? null;

// 依關鍵字猜分類（順序有關：醫療、小孩的字比較專門，先比；ubereats 要在 uber 之前）
const KEYWORDS = [
  ["medical", /醫|診|藥|掛號|疫苗|牙|健保|檢查|復健|針灸|眼鏡|chemist|pharmacy|doctor|clinic|hospital|dentist/i],
  ["kids", /尿布|奶粉|奶瓶|奶嘴|副食品|玩具|童裝|嬰|幼|學費|補習|才藝|教材|繪本|小孩|孩子|寶寶|兒童|diaper|toy|kid/i],
  ["food", /早餐|午餐|晚餐|宵夜|消夜|早午餐|餐|飯|麵|粥|便當|咖啡|飲料|奶茶|手搖|茶|吃|喝|零食|水果|蛋糕|麵包|點心|火鍋|燒肉|壽司|披薩|漢堡|外送|麥當勞|肯德基|星巴克|foodpanda|ubereats|uber\s*eats|lunch|dinner|breakfast|coffee|cafe|pizza|restaurant|takeaway|牛奶|雞蛋|蔬菜|肉|海鮮/i],
  ["transport", /加油|油錢|停車|高鐵|台鐵|臺鐵|火車|捷運|公車|客運|計程車|小黃|過路費|etag|etoll|e-toll|eTag|機票|車票|船票|租車|油費|uber|didi|taxi|bus|train|fuel|petrol|parking|toll|機車|保養|驗車/i],
  ["daily", /衛生紙|面紙|洗衣|洗髮|洗面|沐浴|牙膏|牙刷|清潔|日用|家用|超市|全聯|家樂福|好市多|costco|woolworths|coles|aldi|warehouse|ikea|電池|垃圾袋|水電|電費|瓦斯|網路費|房租/i],
];

/** 猜分類；猜不到是「其他」 */
export function categorize(title) {
  for (const [key, re] of KEYWORDS) if (re.test(title)) return key;
  return "other";
}

// ── 金額 ──

/** "85" "32.5" "$1,200" "85元" → cents；不像金額回傳 null */
export function parseAmount(token) {
  const m = String(token).trim().match(/^(?:\$|nt\$?|a\$|au\$|us\$)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?:元|塊錢|塊|圓|dollars?|bucks|aud|twd|nt)?$/i);
  if (!m) return null;
  const whole = m[1].replace(/,/g, "");
  if (whole.length > 1 && whole.startsWith("0")) return null;
  const cents = parseInt(whole, 10) * 100 + (m[2] ? parseInt(m[2].padEnd(2, "0"), 10) : 0);
  return cents > 0 && cents <= MAX_CENTS ? cents : null;
}

const CURRENCY_NAMES = { 台幣: "TWD", 新台幣: "TWD", 臺幣: "TWD", 澳幣: "AUD", 澳元: "AUD", 美金: "USD", 美元: "USD", 日幣: "JPY", 日圓: "JPY", 人民幣: "CNY",
  歐元: "EUR", 英鎊: "GBP", 港幣: "HKD", 紐幣: "NZD", 新幣: "SGD", 韓元: "KRW", 韓幣: "KRW" };
const SYMBOL = { TWD: "NT$", AUD: "A$", USD: "US$", NZD: "NZ$", HKD: "HK$", SGD: "S$", JPY: "¥", CNY: "CN¥", EUR: "€", GBP: "£", KRW: "₩" };

/** 「AUD」「澳幣」→ "AUD"；不認得回傳 null */
export function parseCurrency(s) {
  const t = String(s ?? "").trim();
  if (CURRENCY_NAMES[t]) return CURRENCY_NAMES[t];
  return /^[A-Za-z]{3}$/.test(t) ? t.toUpperCase() : null;
}

/** 8500 → "$85"、3250 → "$32.5"、123456 → "$1,234.56"；設了幣別就用該幣別的符號 */
export function fmtMoney(cents, currency = null) {
  const whole = Math.trunc(cents / 100);
  const frac = cents % 100;
  const num = String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (frac ? `.${String(frac).padStart(2, "0").replace(/0$/, "")}` : "");
  if (!currency) return `$${num}`;
  return SYMBOL[currency] ? `${SYMBOL[currency]}${num}` : `${currency} ${num}`;
}

// ── 日期（台北時間）──

export const taipeiDay = (ms) => new Date(ms + TZ).toISOString().slice(0, 10);
const ymd = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
const validDay = (y, m, d) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

/** "12/7" → "12/7"；跟今年不同年的才加年份 */
export function fmtDay(day, now) {
  const [y, m, d] = day.split("-").map(Number);
  const thisYear = Number(taipeiDay(now).slice(0, 4));
  return `${y === thisYear ? "" : `${y}/`}${m}/${d}`;
}

const DAY_ALT = "今天|今日|昨天|昨日|前天|\\d{4}[/-]\\d{1,2}[/-]\\d{1,2}|\\d{1,2}/\\d{1,2}|\\d{1,2}月\\d{1,2}[日號号]?";
const DAY_RE = new RegExp(`^(${DAY_ALT})(?![\\d/])`);

/** 一個日期說法 → YYYY-MM-DD（M/D 比今天晚就當成去年）；不是日期回傳 null */
export function parseDay(token, now) {
  const t = String(token).trim();
  const today = taipeiDay(now);
  if (/^(?:今天|今日)$/.test(t)) return today;
  if (/^(?:昨天|昨日)$/.test(t)) return addDays(today, -1);
  if (t === "前天") return addDays(today, -2);
  let m = t.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (m) return validDay(+m[1], +m[2], +m[3]) ? ymd(m[1], m[2], m[3]) : null;
  m = t.match(/^(\d{1,2})[/](\d{1,2})$/) ?? t.match(/^(\d{1,2})月(\d{1,2})[日號号]?$/);
  if (!m) return null;
  const year = Number(today.slice(0, 4));
  if (!validDay(year, +m[1], +m[2])) return null;
  const day = ymd(year, m[1], m[2]);
  return day > today ? ymd(year - 1, m[1], m[2]) : day;
}

/** 句首的日期：回傳 { day, rest }；沒有就 { day: null, rest: text } */
function takeDay(text, now) {
  const m = text.match(DAY_RE);
  const day = m ? parseDay(m[1], now) : null;
  return day ? { day, rest: text.slice(m[0].length).trim() } : { day: null, rest: text };
}

// ── 指令解析 ──

const Q = /[?？]|嗎|什麼|甚麼|啥|哪|多少|幾/;
const FUTURE = /明天|明日|後天|大後天|下週|下周|下個|下禮拜|下星期|週[一二三四五六日天]|周[一二三四五六日天]|星期|禮拜|等一下|待會|晚點|之後|以後|提醒/;
const UNIT_START = /^(?:個|小時|天|分鐘|分|秒|週|周|年|月|次|點|歲|號|人|位|張|件|隻|台|輛|倍|成|折|%)/;
const UNIT_END = /(?:號|點|樓|人|位|個|次|天|歲|年|月|日|分|秒|%|度|號碼|桌|席|組|週|周|倍|折|成)$/;
const TITLE_BAD = /[我你他她了嗎吧呢]|大家|https?:\/\//;
const EN_CHAT = /^(?:ok|okay|hi|hello|yes|no|lol|haha|thx|thanks|no\.?|nt|gg|wow|vs|top|page|room|level|day|week|item)$/i;
// 這些是別的指令的開頭字（整個字相同才算），或口氣像記事 / 聊天的開頭
const COMMAND_HEADS = new Set(["追蹤", "追踪", "track", "新增", "燈號", "查燈號", "看燈號", "查", "列表", "清單", "list", "取消", "cancel", "停止",
  "完成", "勾", "done", "刪除", "刪掉", "刪", "移除", "delete", "del", "改", "修改", "編輯", "更改", "附圖", "加圖", "看圖", "圖", "備註", "註記",
  "診斷", "debug", "說明", "help", "指令", "用法", "選單", "menu", "功能", "主選單", "目錄", "記", "記一下", "note", "記事", "筆記", "notes",
  "提醒", "歷史", "歷史紀錄", "紀錄", "記錄", "授權列表", "移除授權", "照片", "相片", "收據", "單據", "花費", "花", "幣別", "存照片", "看照片",
  "加入", "邀請碼", "小弟", "辦事小弟", "小幫手", "ai", "買", "帶", "做", "出國", "其他"]);
const NOTE_TONE = /^(?:買|帶|記得|別忘|不要忘|要記得|幫|順便|第|#)/;

const cleanTitle = (s) => s.replace(/\s+/g, " ").trim().slice(0, 30);

/** 拿掉 #分類，回傳 { title, category }（沒指定時依關鍵字猜） */
function titleAndCategory(raw) {
  let forced = null;
  const title = cleanTitle(raw.replace(/#\s*([^\s#]+)/g, (all, tag) => {
    const k = catKey(tag);
    if (!k) return all;
    forced = k;
    return " ";
  }));
  return { title, category: forced ?? categorize(title) };
}

function titleOk(title) {
  return title.length >= 1 && !Q.test(title) && !TITLE_BAD.test(title) && !UNIT_START.test(title) && !FUTURE.test(title);
}

const MONEY_TAIL = "(?:元|塊錢|塊|圓)?";

/** 「85 午餐」「85午餐」→ { cents, title }；「午餐 85」「午餐85」→ 同上；都不是回傳 null */
function amountAndTitle(rest) {
  let m = rest.match(new RegExp(`^\\$?\\s*(\\d[\\d,]*(?:\\.\\d+)?)\\s*${MONEY_TAIL}\\s*(.*)$`));
  if (m) {
    const cents = parseAmount(m[1]);
    return cents ? { cents, title: m[2] } : null;
  }
  m = rest.match(new RegExp(`^(.*?[^\\d\\s$,.])\\s*\\$?\\s*(\\d[\\d,]*(?:\\.\\d+)?)\\s*${MONEY_TAIL}$`));
  if (m) {
    const cents = parseAmount(m[2]);
    return cents ? { cents, title: m[1] } : null;
  }
  return null;
}

/** 「花 85 午餐」「花85午餐」「花 午餐 85」（日期已經拿掉） */
function parseSpend(rest) {
  const m = rest.match(/^花(?:了|費|用)?(?=[\s$\d])\s*(.*)$/);
  if (!m) return null;
  const at = amountAndTitle(m[1]);
  if (!at) return null;
  const { title, category } = titleAndCategory(at.title);
  if (title && !titleOk(title)) return null;
  return { cents: at.cents, title: title || "支出", category: title ? category : "other" };
}

/** 句子看起來像在記花費（不管有沒有解析成功）：用來擋掉 AI 判斷，不要把金額送出去 */
export function looksLikeExpense(raw) {
  const text = String(raw ?? "").replace(/　/g, " ").trim();
  if (/^(?:(?:今天|昨天|前天|\d{1,2}\/\d{1,2})\s*)?花(?:了|費|用)?\s*\$?\d/.test(text)) return true;
  return parseExpense(text, Date.now()) !== null;
}

/** 沒有動詞的「午餐 85」「warehouse 32.5」「昨天 午餐 85」：很保守，最後才試 */
function parseBare(text, now) {
  const { day, rest } = takeDay(text, now);
  const tokens = rest.split(/\s+/);
  if (tokens.length < 2 || tokens.length > 3 || rest.length > 30) return null;
  const cents = parseAmount(tokens.at(-1));
  if (!cents) return null;
  // 沒有 $ 或「元」的純數字也要像金額：不接受 0 開頭
  const titleTokens = tokens.slice(0, -1);
  const title = titleTokens.join(" ");
  const head = titleTokens[0].replace(/[#\d,、]+$/, "").toLowerCase();
  if (COMMAND_HEADS.has(head) || NOTE_TONE.test(title) || EN_CHAT.test(titleTokens[0]) || UNIT_END.test(title)) return null;
  if (/\d/.test(title.replace(/#\S+/g, "")) || /[,，、；;。！!]/.test(title)) return null;
  if (!titleOk(title) || (parseWhen(title, now) && !day)) return null;
  const t = titleAndCategory(title);
  return t.title ? { cmd: "expAdd", cents, title: t.title, category: t.category, day } : null;
}

/** 新增一筆花費（花 85 午餐 / 午餐 85）；不是回傳 null */
export function parseExpense(raw, now = Date.now(), bare = true) {
  const text = String(raw ?? "").replace(/　/g, " ").trim();
  if (!text || text.length > 60) return null;
  const { day, rest } = takeDay(text, now);
  const spend = rest.startsWith("花") ? parseSpend(rest) : null;
  if (spend) return { cmd: "expAdd", ...spend, day };
  return bare ? parseBare(text, now) : null;
}

// 查詢用的期間說法
function range(day, now) {
  return { from: day, to: day, label: `${fmtDay(day, now)} 當天`, day };
}
function monthRange(y, m) {
  const from = ymd(y, m, 1);
  return { from, to: ymd(y, m, new Date(Date.UTC(y, m, 0)).getUTCDate()), label: `${y}年${m}月` };
}
function weekRange(today, offset) {
  const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;      // 週一 = 0
  const from = addDays(today, -dow + offset * 7);
  return { from, to: addDays(from, 6), label: offset ? "上週" : "本週" };
}

function periodOf(s, now) {
  const today = taipeiDay(now);
  const [y, m] = today.split("-").map(Number);
  if (/^(?:本月|這個月|這月|當月|本月份)$/.test(s)) return { ...monthRange(y, m), label: `${m}月` };
  if (/^(?:上個月|上月|上個月份|上上個月)$/.test(s)) {
    const back = s === "上上個月" ? 2 : 1;
    const t = new Date(Date.UTC(y, m - 1 - back, 1));
    return { ...monthRange(t.getUTCFullYear(), t.getUTCMonth() + 1), label: `${t.getUTCMonth() + 1}月` };
  }
  if (/^(?:本週|這週|本周|這周|今週|這禮拜|本禮拜)$/.test(s)) return weekRange(today, 0);
  if (/^(?:上週|上周|上禮拜|上星期)$/.test(s)) return weekRange(today, -1);
  const mm = s.match(/^(\d{1,2})月(?:份)?$/);
  if (mm && +mm[1] >= 1 && +mm[1] <= 12) {
    const year = +mm[1] > m ? y - 1 : y;
    return { ...monthRange(year, +mm[1]), label: `${+mm[1]}月` };
  }
  const day = parseDay(s, now);
  return day ? range(day, now) : null;
}

const PERIOD_WORD = "本月份|本月|這個月|這月|當月|上上個月|上個月份|上個月|上月|本週|這週|本周|這周|今週|這禮拜|本禮拜|上週|上周|上禮拜|上星期|\\d{1,2}月份|\\d{1,2}月(?!\\d)";
const QUERY_PART = new RegExp(`^(${PERIOD_WORD}|${DAY_ALT})`);

/** 「花費 上個月 餐飲」→ { from, to, label, category }；有多餘的字就回傳 null */
function parseQuery(rest, now) {
  let s = rest.trim();
  let period = null, category = null;
  while (s) {
    const m = s.match(QUERY_PART);
    if (m && !period) {
      period = periodOf(m[1], now);
      if (!period) return null;
      s = s.slice(m[0].length).trim();
      continue;
    }
    const c = Object.keys({ ...CAT_BY_NAME, ...CAT_ALIAS }).sort((a, b) => b.length - a.length).find((n) => s.startsWith(n));
    if (!c || category) return null;
    category = catKey(c);
    s = s.slice(c.length).trim();
  }
  const base = period ?? periodOf("本月", now);
  return { cmd: "expQuery", ...base, category };
}

/** 一個日期 + 可選的頁碼：「12/7」「今天」「12/7 第2頁」 */
function dayAndPage(s, now) {
  const m = s.trim().match(/^(\S+?)(?:\s*第?\s*(\d+)\s*頁)?$/);
  const day = m && parseDay(m[1], now);
  return day ? { day, page: m[2] ? parseInt(m[2], 10) : 1 } : null;
}

/** 「12/7 2」「2」「今天 2」→ { day, n }；沒寫日期是今天 */
function dayAndNumber(s, now) {
  const t = s.trim().replace(/^#/, "");
  let m = t.match(/^(\S+)\s+#?(\d+)$/);
  if (m) {
    const day = parseDay(m[1], now);
    return day ? { day, n: parseInt(m[2], 10) } : null;
  }
  m = t.match(/^(\d+)$/);
  return m ? { day: taipeiDay(now), n: parseInt(m[1], 10) } : null;
}

const PHOTO_WORD = "(?:照片|相片|收據|單據)";

/**
 * 花費與照片的指令（有明確關鍵字的）。不是回傳 null。
 * 注意：「照片 12/7」是「看」那天的照片；要存到別天用「存照片 12/5」。
 */
export function parseLedger(raw, now = Date.now()) {
  const text = String(raw ?? "").replace(/　/g, " ").trim();
  if (!text) return null;

  // 幣別
  let m = text.match(/^幣別(?:\s*(.*))?$/);
  if (m) {
    const arg = (m[1] ?? "").trim();
    if (!arg) return { cmd: "currency" };
    if (/^(?:清除|預設|重設|不要|無|\$)$/.test(arg)) return { cmd: "currency", code: "" };
    const code = parseCurrency(arg);
    return code ? { cmd: "currency", code } : { cmd: "usage", reason: "格式：幣別 AUD（或 TWD、USD…）；幣別 清除＝只顯示 $" };
  }

  // 說明
  if (/^(?:花費|記帳|帳)\s*(?:說明|用法|教學|help|怎麼用)$/i.test(text)) return { cmd: "expHelp" };

  // 刪除 / 修改 花費
  m = text.match(/^(?:刪除|刪掉|刪|移除)\s*花費\s*#?(\d+)$/);
  if (m) return { cmd: "expDelete", id: parseInt(m[1], 10) };
  m = text.match(/^(?:改|修改|更改|編輯)\s*花費\s*#?(\d+)\s*(.*)$/);
  if (m) {
    const parts = m[2].trim().split(/\s+/).filter(Boolean);
    let cents = null, title = null;
    for (const p of parts) {
      const c = parseAmount(p);
      if (c && cents === null) cents = c;
      else title = title ? `${title} ${p}` : p;
    }
    if (cents === null && !title) return { cmd: "usage", reason: `格式：改花費 ${m[1]} 90（改金額）　/　改花費 ${m[1]} 午餐（改名稱）` };
    const t = title ? titleAndCategory(title) : null;
    return { cmd: "expEdit", id: parseInt(m[1], 10), cents, title: t?.title ?? null, category: t ? t.category : null };
  }

  // 照片：刪除 / 備註 / 存 / 看
  m = text.match(new RegExp(`^(?:刪除|刪掉|刪|移除)\\s*${PHOTO_WORD}\\s*(.*)$`));
  if (m) {
    const t = dayAndNumber(m[1], now);
    return t ? { cmd: "dayPhotoDelete", ...t } : { cmd: "usage", reason: "格式：刪除照片 12/7 2（那天的第 2 張；今天的可以只寫編號）" };
  }
  m = text.match(/^(?:照片|相片|收據|單據)\s*(?:備註|說明|註記)\s*(.*)$/);
  if (m) {
    const arg = m[1].trim();
    if (/^#?\d{1,2}$/.test(arg)) return { cmd: "usage", reason: `格式：照片備註 ${arg.replace("#", "")} 超市收據（今天的第 ${arg.replace("#", "")} 張）` };
    // 「2 xxx」「12/7 2 xxx」「xxx」
    const p = arg.match(/^(?:(\S+)\s+)?#?(\d{1,2})\s+(\S[\s\S]*)$/);
    const day = p?.[1] ? parseDay(p[1], now) : null;
    if (p && (!p[1] || day)) return { cmd: "dayPhotoCaption", day: day ?? taipeiDay(now), n: parseInt(p[2], 10), text: p[3].trim().slice(0, 60) };
    return arg ? { cmd: "dayPhotoCaption", day: null, n: null, text: arg.slice(0, 60) }
      : { cmd: "usage", reason: "格式：照片備註 超市收據（備註最後存的那張）　/　照片備註 2 超市收據（今天的第 2 張）" };
  }
  m = text.match(new RegExp(`^(?:存|補|補存|加)\\s*${PHOTO_WORD}\\s*(.*)$|^${PHOTO_WORD}\\s*(?:存|補存|補|加)\\s*(.*)$`));
  if (m) {
    const arg = (m[1] ?? m[2] ?? "").trim();
    if (!arg) return { cmd: "dayPhotoAsk", day: null };
    const day = parseDay(arg, now);
    return day ? { cmd: "dayPhotoAsk", day } : { cmd: "usage", reason: "格式：存照片 12/5（接下來 5 分鐘傳的照片存到 12/5）" };
  }
  m = text.match(new RegExp(`^看\\s*${PHOTO_WORD}\\s*(.+)$`));
  if (m) {
    const t = dayAndNumber(m[1], now);
    if (t) return { cmd: "dayPhotoShow", ...t };
    const d = dayAndPage(m[1], now);
    return d ? { cmd: "dayPhotoList", ...d } : null;
  }
  m = text.match(new RegExp(`^${PHOTO_WORD}(?:\\s+(.+))?$`));
  if (m) {
    if (!m[1]) return { cmd: "dayPhotoAsk", day: null };
    const t = dayAndNumber(m[1], now);
    if (t) return { cmd: "dayPhotoShow", ...t };
    const d = dayAndPage(m[1], now);
    return d ? { cmd: "dayPhotoList", ...d } : null;
  }

  // 花費查詢（「花費 85 午餐」其實是新增）
  m = text.match(/^花費\s*(.*)$/);
  if (m) {
    const q = parseQuery(m[1], now);
    if (q) return q;
    return parseExpense(`花 ${m[1]}`, now, false);
  }
  return null;
}

/**
 * 完成 3 $45 / 完成 3 45元 / 完成 3 花45：確定第二個是金額才回傳 { id, cents }。
 * 純數字的「完成 3 45」跟「完成 3 5（兩筆記事）」長一樣，留給執行時看編號存不存在再決定。
 */
export function parseDoneWithAmount(tokens) {
  if (tokens.length !== 2 || !/^#?\d+$/.test(tokens[0])) return null;
  if (!/[$元塊圓.]/.test(tokens[1]) && !tokens[1].startsWith("花")) return null;
  const cents = parseAmount(tokens[1].replace(/^花/, ""));
  return cents ? { id: parseInt(tokens[0].replace("#", ""), 10), cents } : null;
}

export const EXPENSE_HELP = [
  "💰 花費紀錄（群組共用一本帳）",
  "",
  "【記帳】直接打字",
  "▶ 花 85 午餐　/　花85午餐　/　午餐 85",
  "▶ warehouse 32.5　/　加油 60（可以有小數）",
  "▶ 花 80 尿布 牛奶　（名稱可以有空格）",
  "▶ 昨天 午餐 85　/　12/5 加油 60　（補記日期）",
  "▶ 花 85 午餐 #小孩　（指定分類）",
  "分類自動猜：🍽 餐飲｜🚗 交通｜🧴 日用｜💊 醫療｜🍼 小孩｜📦 其他",
  "記錯按「撤銷」，或：刪除花費 12　/　改花費 12 90",
  "",
  "【買東西順便記】",
  "▶ 完成 3 $45　（記事 #3 買好了，花了 45）",
  "  完成 3 45 也行：第二個數字不是記事編號時當成金額",
  "",
  "【查詢】",
  "▶ 花費　（這個月：總額、分類、每個人、最近幾筆）",
  "▶ 花費 上個月　/　花費 本週　/　花費 11月",
  "▶ 花費 餐飲　/　花費 上個月 交通",
  "▶ 花費 12/7　（那天的花費＋照片張數）",
  "",
  "【幣別】",
  "▶ 幣別 AUD　/　幣別 TWD　（預設只顯示 $，不換算）",
  "",
  "【每天的照片／單據】（不是只有收據：價目牌、帳單、截圖都可以）",
  "▶ 照片（或 收據）　→ 5 分鐘內你傳的照片都存到「今天」",
  "▶ 存照片 12/5　→ 存到 12/5",
  "▶ 照片 今天　/　照片 12/7　→ 看那天的照片、花費與總額",
  "▶ 照片備註 超市收據　（備註最後存的那張）／照片備註 2 超市收據",
  "▶ 刪除照片 12/7 2",
  `每天每個聊天室最多 ${MAX_PHOTOS_PER_DAY} 張。`,
].join("\n");
