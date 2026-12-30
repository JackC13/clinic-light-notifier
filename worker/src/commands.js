// 解析群組裡的文字指令（純函式）
//
//   追蹤 25 王小明            用醫師名找今天的門診（可加院區、時段：追蹤 25 兒童 下午 王小明）
//   追蹤                      用按鈕選 院區 → 時段 → 診
//   追蹤 25 <燈號頁網址>       直接用網址
//   燈號 王小明               只查目前燈號，不追蹤
//   列表 / 取消 3 / 取消 全部 / 說明
//   25                        選好診之後，回覆自己的號碼
//   出國的都可以完成了          口語整類完成（先出確認卡）
//
// 不是指令的訊息回傳 null（群組閒聊不理會）

import { DEFAULT_TZ, asTaipeiNow } from "./tz.js";
import { hospitalByAlias, ampmByAlias } from "./ntuh.js";
import { parseWhen } from "./when.js";
import { parseLedger, parseExpense } from "./expenses.js";

const URL_RE = /https?:\/\/[^\s<>"'，。]+/i;
const NUM_RE = /^(\d{1,4})號?$/;

/** 把「25 兒童 下午 王小明」拆成號碼、院區、時段、醫師名 */
function parseTerms(tokens) {
  let number = null, hosp = null, ampm = null;
  const rest = [];
  for (const t of tokens) {
    const n = t.match(NUM_RE);
    if (n && number === null) number = parseInt(n[1], 10);
    else if (!hosp && hospitalByAlias(t)) hosp = hospitalByAlias(t);
    else if (!ampm && ampmByAlias(t)) ampm = ampmByAlias(t);
    else rest.push(t);
  }
  const doctor = rest.join("").replace(/醫師$|醫生$/, "") || null;
  return { number, hosp, ampm, doctor };
}

/** 注音代字（ㄉ＝的、ㄧ＝一）換回國字，免得「要買ㄉ都買好了」被記成要買的東西 */
export const fixZhuyin = (raw) => String(raw ?? "").replace(/(?<=[\u4e00-\u9fff])ㄉ/g, "的").replace(/ㄧ(?=[\u4e00-\u9fff])/g, "一");

export function parseCommand(raw, now = Date.now(), tz = DEFAULT_TZ) {
  const text = fixZhuyin(raw).replace(/　/g, " ").trim();
  let [head = "", ...tokens] = text.split(/\s+/);
  // 手機常不打空格：「完成100」「取消3」「附圖3」「備註3帶健保卡」
  const glue = head.match(/^(完成|勾|done|取消|cancel|停止|附圖|加圖|看圖|備註|註記)(#?\d[\d,、，#]*)(.*)$/i);
  if (glue) tokens = [glue[2], ...(glue[3] ? [glue[3]] : []), ...tokens], head = glue[1];
  const key = head.toLowerCase();

  // AI 小幫手：「AI 明天要帶什麼」「問AI …」「小幫手 …」「小弟 …」「辦事小弟 …」「欸小弟 …」
  if (/^(?:誒|欸|ㄟ|诶|嘿|喂|嗨|哈囉|hi|hey|那個|問)?[\s,，~～]*\s*(?:ai|小幫手|辦事小弟|小弟)[!！~～?？]*$/i.test(text)) return { cmd: "ai", text: "" };
  const ai = text.match(/^(?:誒|欸|ㄟ|诶|嘿|喂|嗨|哈囉|hi|hey|那個|問)?[\s,，~～]*\s*(?:ai|AI|Ai|小幫手|辦事小弟|小弟(?!弟))(?:[\s:：,，、!！~～]+|(?=[^\x00-\x7F]))([\s\S]+)$/i);
  // 「小弟 出國的都完成了」：規則就能處理，不用花 AI（called = 有叫小弟，群組語音照樣回）
  if (ai) {
    const done = parseBulkDone(ai[1]);
    return done ? { ...done, called: true } : { cmd: "ai", text: ai[1].trim() };
  }

  // 歷史紀錄：「歷史」「歷史 記事」「追蹤紀錄」「歷史 牛奶」
  const hk = text.match(/^(?:(記事|追蹤|看診)\s*(?:歷史|紀錄|記錄)|(?:歷史|歷史紀錄|紀錄|記錄)\s*(記事|追蹤|看診)?)$/);
  if (hk) {
    const k = hk[1] ?? hk[2];
    return { cmd: "history", kind: k === "記事" ? "note" : k ? "track" : null };
  }
  const hq = text.match(/^歷史\s+(.{1,20})$/);
  if (hq) return { cmd: "history", keyword: hq[1].trim() };

  const num = text.match(NUM_RE);
  if (num) return { cmd: "number", number: parseInt(num[1], 10) };

  // 花費、照片（有明確關鍵字的；沒有動詞的「午餐 85」放在最後才試）
  const today = asTaipeiNow(now, tz);   // 花費、照片只需要知道「今天幾號」
  const zone = text.match(/^(?:時區|timezone)(?:\s+(.+))?$/i);
  if (zone) return { cmd: "timezone", input: zone[1]?.trim() ?? "" };
  const ledger = parseLedger(text, today) ?? parseExpense(text, today, false);
  if (ledger) return ledger;

  if (["追蹤", "追踪", "track", "新增"].includes(key)) {
    const body = tokens.join(" ");
    const url = body.match(URL_RE)?.[0];
    if (url) {
      const rest = body.replace(URL_RE, " ").split(/\s+/).filter(Boolean);
      const { number } = parseTerms(rest);
      const label = rest.filter((t) => !NUM_RE.test(t)).join(" ").slice(0, 30) || null;
      return { cmd: "addUrl", url, number, label };
    }
    const terms = parseTerms(tokens);
    if (terms.number !== null && terms.number <= 0) return { cmd: "usage", reason: "號碼必須大於 0" };
    return terms.doctor ? { cmd: "add", ...terms } : { cmd: "guide", ...terms };
  }

  if (["燈號", "查燈號", "看燈號", "查"].includes(key)) {
    const terms = parseTerms(tokens);
    if (!terms.doctor) return { cmd: "usage", reason: "格式：燈號 醫師名（例：燈號 王小明）" };
    return { cmd: "lookup", hosp: terms.hosp, ampm: terms.ampm, doctor: terms.doctor };
  }

  if (["列表", "清單", "list"].includes(key) && tokens.length === 0) return { cmd: "list" };

  // ── 回報問題給管理者（不送 AI）──
  if (/^回報\s*列表$/.test(text)) return { cmd: "reportList" };
  const rp = text.match(/^回報\s+([\s\S]+)$/);
  if (rp) return { cmd: "report", text: rp[1].trim() };
  if (text === "回報") return { cmd: "usage", reason: "要回報什麼問題？例：回報 提醒沒有響" };

  // ── 公告（管理者專用；是不是管理者由 index.js 判斷，不是的話當作一般文字）──
  if (/^公告(?:\s|$)/.test(text)) return { cmd: "announce", text: text.replace(/^公告\s*/, "") };

  // ── Android 桌面小工具的網址（管理者專用；跟公告一樣由 index.js 判斷）──
  const wg = text.match(/^小工具(?:\s*(撤銷)?\s*#?(\d{1,4}))?$/);
  if (wg) return wg[2] ? { cmd: "widget", action: wg[1] ? "revoke" : "create", n: parseInt(wg[2], 10) } : { cmd: "widget", action: "list" };

  // ── 授權管理（只有 ALLOWED_CHAT_IDS 的聊天室能用） ──
  if (text === "授權列表") return { cmd: "authList" };
  const ar = text.match(/^移除授權\s*#?(\d+)$/);
  if (ar) return { cmd: "authRemove", id: parseInt(ar[1], 10) };

  // ── 提醒 ──
  if (/^(?:提醒|看提醒|提醒列表|提醒清單|列出提醒)$/.test(text)) return { cmd: "remindList" };
  const rc = text.match(/^(?:取消|刪除)\s*提醒\s*#?(\d+)$/);
  if (rc) return { cmd: "remindCancel", id: parseInt(rc[1], 10) };

  // 刪除 30 / 刪除 3 5 7（記事；編號不是記事時改取消追蹤）
  const del = text.match(/^(?:刪除|刪掉|刪|移除|delete|del)\s*((?:#?\d+[\s,、，]*)+)$/i);
  if (del) return { cmd: "delete", ids: [...new Set(del[1].match(/\d+/g).map(Number))].slice(0, 20) };
  if (/^(?:刪除|刪掉|刪|移除|delete|del)(?:\s|$)/i.test(text)) {
    return { cmd: "usage", reason: "格式：刪除 30（可一次多筆：刪除 3 5 7）\n清空記事：記事 清空　/　取消全部追蹤：取消 全部" };
  }

  if (["取消", "cancel", "停止"].includes(key)) {
    const arg = tokens.join("").replace(/^#/, "");
    if (["全部", "all"].includes(arg.toLowerCase())) return { cmd: "cancel", all: true };
    if (/^\d+$/.test(arg)) return { cmd: "cancel", id: parseInt(arg, 10) };
    return { cmd: "usage", reason: "格式：取消 編號（例：取消 3）或 取消 全部" };
  }

  if (["說明", "help", "指令", "用法"].includes(key) && tokens.length === 0) return { cmd: "help" };
  if (["選單", "menu", "功能", "主選單", "目錄"].includes(key) && tokens.length === 0) return { cmd: "menu" };
  if (["公告卡", "置頂卡"].includes(key) && tokens.length === 0) return { cmd: "pinCard" };
  if (["小程式", "小程序", "app", "liff"].includes(key) && tokens.length === 0) return { cmd: "app" };

  // 整類完成要放在「記事 …」查詢前面（「記事全部完成了」）
  const bulk = parseBulkDone(text);
  if (bulk) return bulk;

  // ── 記事本 ──
  // 手機上常不打空格：「記買尿布」「記帶 健保卡」
  const glued = head.match(/^記(買|帶|做|出國)(.*)$/);
  if (glued) return parseCommand(`記 ${glued[1]} ${[glued[2], ...tokens].join(" ")}`, now, tz);
  if (["記", "記一下", "note"].includes(key)) {
    if (!tokens.length) return { cmd: "notes" };
    let category = NOTE_ALIASES[tokens[0]] ?? null;
    const rest = (category ? tokens.slice(1) : tokens).join(" ");
    category ??= "other";
    const items = rest.split(/[、，,；;]+/).map((x) => x.trim()).filter(Boolean).map((x) => x.slice(0, 60));
    if (!items.length) return { cmd: "usage", reason: "格式：記 買 尿布、牛奶（分類：買 / 帶 / 做，可省略）" };
    return { cmd: "noteAdd", category, items };
  }
  // 「記事」「記事 買」「記事買什麼」「記事 出國」
  const nq = text.match(/^(?:記事|筆記|notes)\s*(.*)$/i);
  if (nq) {
    const rest = nq[1].trim();
    if (!rest) return { cmd: "notes" };
    if (/^本?\s*(?:說明|用法|教學|help|怎麼用)$/i.test(rest)) return { cmd: "noteHelp" };
    const [first, second] = rest.split(/\s+/);
    if (["清空", "清除"].includes(first)) {
      const cat = second ? NOTE_ALIASES[second] : null;
      if (second && !cat) return { cmd: "usage", reason: "格式：記事 清空 [買 / 帶 / 做 / 出國 / 其他]" };
      return { cmd: "noteClear", category: cat };
    }
    const cat = noteCategoryOf(rest);
    return cat ? { cmd: "notes", category: cat } : null;
  }
  // 單獨問「買什麼」「要帶什麼」「出國要帶什麼」→ 列出該分類
  // 「我有要買什麼」「我們還要帶什麼？」「有什麼要買嗎」也算
  const q = text.replace(/\s+/g, "").replace(/(?:嗎|呢|啊|勒|咧)?[?？!！。~～]*$/, "");
  const ask = q.match(/^(?:我們?|大家|我家)?(?:還|還有)?(?:有)?(?:要|需要|得)?(出國(?:要)?帶|出國(?:要)?買|買|帶)(?:的)?(?:什麼|甚麼|啥|東西|哪些)(?:東西)?$/)
    ?? q.match(/^(?:我們?|大家)?(?:還)?有(?:什麼|甚麼|啥|哪些)(?:東西)?(?:要|需要|得)?(出國(?:要)?帶|出國(?:要)?買|買|帶)(?:的)?$/);
  if (ask) return { cmd: "notes", category: /出國/.test(ask[1]) ? "trip" : ask[1] === "買" ? "buy" : "bring" };
  if (["完成", "勾", "done"].includes(key)) {
    const ids = (tokens.join(" ").match(/\d+/g)?.map(Number) ?? []).slice(0, 20);
    if (!ids.length) return { cmd: "usage", reason: "格式：完成 3（可一次多筆：完成 3 5 7）" };
    return { cmd: "noteDone", ids };
  }
  // 改 3 大保鮮盒 / 改 3 買 牛奶 / 改 3 出國 / 3 改成 大保鮮盒
  const ed = text.match(/^(?:改|修改|編輯|更改)\s*#?(\d+)\s*(?:改成|改為|成|為|[:：])?\s*(.*)$/) ?? text.match(/^#?(\d+)\s*(?:改成|改為)\s*(.*)$/);
  if (ed) {
    const id = parseInt(ed[1], 10);
    const parts = ed[2].trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return { cmd: "usage", reason: `格式：改 ${id} 新內容（也可以換分類：改 ${id} 買 牛奶、改 ${id} 出國）` };
    const cat = NOTE_ALIASES[parts[0]] ?? null;
    const rest = (cat ? parts.slice(1) : parts).join(" ").slice(0, 60);
    return { cmd: "noteEdit", id, category: cat, text: rest || null };
  }
  if (/^(?:改|修改|編輯|更改)$/.test(text)) return { cmd: "usage", reason: "格式：改 編號 新內容（例：改 3 大保鮮盒）" };

  if (["附圖", "加圖"].includes(key)) {
    const id = tokens.join("").match(/\d+/)?.[0];
    return id ? { cmd: "photoAsk", id: parseInt(id, 10) } : { cmd: "usage", reason: "格式：附圖 3（再傳一張照片）" };
  }
  if (["看圖", "圖"].includes(key)) {
    const id = tokens.join("").match(/\d+/)?.[0];
    return id ? { cmd: "photoShow", id: parseInt(id, 10) } : { cmd: "usage", reason: "格式：看圖 3" };
  }
  if (["備註", "註記"].includes(key)) {
    const m = tokens.join(" ").match(/^#?(\d+)\s*(.*)$/);
    // 「備註 超市收據」：剛存完照片時，補在最後那張（沒有照片就當格式錯誤）
    if (!m && tokens.length) return { cmd: "dayPhotoCaption", day: null, n: null, text: tokens.join(" ").slice(0, 60), orUsage: true };
    if (!m) return { cmd: "usage", reason: "格式：備註 3 帶健保卡和報告（不寫內容＝清除備註）" };
    return { cmd: "label", id: parseInt(m[1], 10), text: m[2].trim().slice(0, 60) || null };
  }

  if (/^(?:推播)?額度$/.test(text)) return { cmd: "quota" };
  if (["診斷", "debug"].includes(key)) {
    const terms = parseTerms(tokens);
    return { cmd: "diagnose", hosp: terms.hosp, ampm: terms.ampm };
  }

  return parseRemind(text, now, tz) ?? noteWithDate(text, now, tz) ?? parseNaturalNote(text) ?? parseExpense(text, today);
}

// ── 提醒：「提醒 明天 8點 帶傘」「明天晚上提醒我繳費」「30分鐘後提醒 關火」 ──
const REMIND_HEAD = /^提醒(?:我|我們|大家|一下)?\s*/;

// 重複提醒還不支援：要明說，不能沉默或只記成一次
const RECUR = /每(?:天|日|週|周|星期|禮拜|個月|月|年|隔)|天天|每逢/;
// 開頭就是日期／時間的說法（但解析不出來）：要明說看不懂，不能回問或記成記事。
// 只看開頭：「打給周阿姨」「週會資料」「帶 月底報表」裡的字不是提醒時間
const DATE_HEAD = new RegExp("^(?:" + [
  "昨天|昨日|前天|大?後天|明天|今天|今晚|明早|明晚|早上|上午|中午|下午|晚上|傍晚|凌晨|半夜",
  "月底|下個?月|(?:這個?|本)月|明年|去年",
  "(?:下下?個?|這個?|本)\\s*(?:週|周|星期|禮拜)", "(?:上)?(?:週|周|星期|禮拜)[一二三四五六日天末]",
  "\\d{1,2}\\s*[:：點点]", "[一二兩三四五六七八九十]{1,3}\\s*[點点](?!心)",
  "\\d{1,2}\\s*[/.-]\\s*\\d{1,2}", "\\d+\\s*[號号日]",
  "(?:\\d+|[半一二兩三四五六七八九十]+)\\s*個?(?:分鐘|小時|天)\\s*(?:以|之)?後",
].join("|") + ")");
// 句子中間提到日期／時間：不要悄悄降級成記事，回問要什麼時候提醒
const DATE_INSIDE = /昨天|前天|後天|明天|今天|今晚|明早|明晚|早上|上午|中午|下午|晚上|傍晚|凌晨|半夜|月底|下個?月|週末|周末|(?:週|周|星期|禮拜)[一二三四五六日天]|\d\s*[:：點点]|[一二兩三四五六七八九十]\s*[點点](?!心)|\d{1,2}\/\d{1,2}/;
const PAST_WORD = /^(昨天|昨日|前天|大前天)/;

// 「remind me tomorrow 8am bins」
const EN_REMIND = /^(?:please\s+|pls\s+)?remind\s+(?:me|us)\b\s*(?:to\s+)?(.*)$/i;
const EN_TIMEISH = /\b(?:today|tonight|tomorrow|next|on\s+\w+day|in\s+\d|at\s+\d|noon|midnight|morning|evening|week|month)\b|\d\s*[ap]\.?m\b|\d{1,2}:\d{2}|\d{1,2}\/\d{1,2}/i;
const EN_HELP = "看不懂提醒時間，沒有設提醒。/ I couldn't read the time, so no reminder was set.\n例 e.g. remind me tomorrow 8am bins／提醒 明天 8點 倒垃圾";
// 「X 提醒我 Y」的 X 像時間、卻解析不出來：要明說，不能沒反應
const TIMEISH_PREFIX = /[ap]\.?m|後|點|[:：]\d|\d{1,2}\/\d{1,2}|明天|今天|今晚|早上|上午|中午|下午|晚上|週|周|禮拜|星期|月|號/i;

function englishRemind(rest, now, tz) {
  const body = rest.trim();
  if (QUESTION.test(body)) return null;
  if (!body) return { cmd: "usage", reason: EN_HELP };
  const w = parseWhen(body, now, 8, 0, tz);
  if (w) {
    const what = w.rest.replace(/^to\s+/i, "").trim();
    return what ? { cmd: "remind", at: w.at, hasTime: w.hasTime, text: what.slice(0, 60) } : { cmd: "usage", reason: EN_HELP };
  }
  return EN_TIMEISH.test(body) ? { cmd: "usage", reason: EN_HELP } : { cmd: "remindAsk", text: body.slice(0, 60) };
}

function parseRemind(text, now, tz) {
  const en = text.match(EN_REMIND);
  if (en) return englishRemind(en[1], now, tz);
  let s = text;
  const explicit = REMIND_HEAD.test(s);
  if (/提醒/.test(text) && RECUR.test(text) && !QUESTION.test(text)) {
    return { cmd: "usage", reason: "還不支援每天、每週這種重複提醒。\n請一次設一個：提醒 明天 8點 吃藥（時間到會推播一次）" };
  }
  if (explicit) s = s.replace(REMIND_HEAD, "");
  const w = parseWhen(s, now, 8, 0, tz);
  const unreadable = () => {
    const m = text.match(/^(.{1,16}?)提醒(?:我們?|大家)(.*)$/);
    return m && TIMEISH_PREFIX.test(m[1]) && !/[他她你]/.test(m[1]) && !/了/.test(m[2]) && !QUESTION.test(text)
      ? { cmd: "usage", reason: "看不懂提醒的日期或時間，沒有設提醒。\n例：提醒 明天 8點 帶傘／10分鐘後提醒我關火" }
      : null;
  };
  if (!w) {
    if (!explicit) return unreadable();
    if (!s) return null;
    if (PAST_WORD.test(s)) return { cmd: "usage", reason: `「${s.match(PAST_WORD)[1]}」已經過了，沒有設提醒。請寫今天以後的日期，例：提醒 明天 8點 ${s.replace(PAST_WORD, "").trim() || "帶傘"}` };
    if (DATE_HEAD.test(s.replace(/^(?:我們?|大家)\s*/, "")) && !QUESTION.test(s)) {
      return { cmd: "usage", reason: "看不懂提醒的日期或時間，沒有設提醒。\n日期、時間請寫在最前面，例：提醒 明天 8點 帶傘／提醒 12/31 繳費／提醒 月底 繳房租" };
    }
    // 「提醒 5」：只有數字不是要記的事，多半是想看／取消提醒
    if (/^[\d\s#,、，]+$/.test(s)) return { cmd: "usage", reason: "要提醒什麼呢？例：提醒 明天 8點 帶傘（看提醒：提醒列表；取消：取消提醒 3）" };
    // 「提醒大家記得帶口罩」（提醒後面沒有空格、語氣是記事）→ 一般記事；「提醒 帶傘」（有空格）→ 一定是提醒
    if (!/^提醒(?:\s|我)/.test(text) && !DATE_INSIDE.test(s) && parseNaturalNote(text)) return null;
    // 有內容、沒有時間：回問「要什麼時候提醒？」（快速回覆 + 時間選擇器）
    const what = s.replace(/[\s。!！~～]+$/, "").trim();
    return what && !QUESTION.test(what) ? { cmd: "remindAsk", text: what.slice(0, 60) } : { cmd: "usage", reason: "格式：提醒 明天 8點 帶傘（日期、時間寫在前面）" };
  }
  let rest = w.rest;
  if (!explicit) {
    const p = rest.match(REMIND_HEAD);
    if (!p) return unreadable();         // 「明天帶月餅」→ 交給帶日期的記事
    rest = rest.slice(p[0].length);
  }
  rest = rest.replace(REMIND_HEAD, "").replace(/[\s。!！~～]+$/, "").trim();
  if (!rest) return { cmd: "usage", reason: "要提醒什麼呢？例：提醒 明天 8點 帶傘" };
  if (QUESTION.test(rest)) return null;
  return { cmd: "remind", at: w.at, hasTime: w.hasTime, text: rest.slice(0, 60) };
}

// ── 帶日期的記事：「明天帶月餅」「10/8 學校要帶濕紙巾」「記得週五買牛奶」→ 記事 + 當天提醒 ──
function noteWithDate(text, now, tz) {
  const pre = text.match(new RegExp(`^${REMIND}`))?.[0] ?? "";
  const w = parseWhen(text.slice(pre.length), now, 8, 0, tz);
  if (!w || !w.rest) return null;
  const note = parseNaturalNote(pre + w.rest);
  if (!note) return null;
  return { ...note, remindAt: w.at, remindHasTime: w.hasTime };
}

// ── 口語記事：「記得帶大保鮮盒」「別忘了買牛奶、尿布」「記得繳停車費」 ──
// 只認句首的固定說法；問句一律不理，避免把群組閒聊誤記下來。

const REMIND = "(?:(?:記得|別忘了|別忘記|不要忘了|不要忘記|要記得|提醒(?:大家|一下)?)\\s*)+";
export const QUESTION = /[?？]|嗎|什麼|甚麼|啥|哪|幾個|多少|要不要|是不是/;
const TRAILING = /[\s!！。～~…]*(?:喔|哦|唷|呦|啊|呀|啦|欸|耶|嘿|喲|囉|哈)*[\s!！。～~…]*$/;
const MEASURE = /^(?:一(?:個|些|點|下|包|盒|瓶|袋|條|罐|份|顆|張|件|雙|支|本|片|串|箱|組|台|套)|個|些)(?=.)/;
// 沒有「記得」開頭時，出現這些字多半是在聊天，不是要記事
const CHATTY = /去|來|回|到|給|跟|一起|了|過|很|太|在|吧|貴|便宜|好吃|可以|不|沒|想|會|他|她|你|我/;
// 數量說法，判斷是不是閒聊時先拿掉（「很多愛」的「很」不算閒聊）
const QTY = /^(?:很多|好多|超多|一堆|多一點|多點|一點點?|一些|幾(?:個|包|盒|瓶|條|罐|份|顆|張|件|雙|支|本|片))/;
// 「淘寶買木耳粉撲」「去全聯買牛奶」：店家 / 地方 + 買
// 中文店名最多 6 個字；英文店名 1～2 個單字（warehouse、Chemist Warehouse）
const STORE = /^(?:去|到|在|上)?\s*([A-Za-z][A-Za-z0-9.'’&-]*(?:\s+[A-Za-z][A-Za-z0-9.'’&-]*)?|[^\s，,、]{1,6}?)\s*(?:上|去)?\s*(?=買\s*\S)/;
// 「we買牛奶」「I 買」是在聊天，英文代名詞不是店名
const EN_PRONOUN = /(?:^|\s)(?:i|we|he|she|they|you)(?:['’][a-z]*)?(?=\s|$)/i;
// 「一次買8隻」「總共買5個」「每次買2包」：次數、頻率、總量的說法不是店名
const NOT_STORE = /剛|已|昨|有|沒|也|都|還|再|又|才|就|先|會|想|不|了|我|你|他|她|大家|要|得|記|次|共|一口氣|一直|常|通常|平常|一起|同時|整個|全部|這麼|那麼|這樣|那樣/;
// 只有數量（「8隻」「三個」）沒有說買什麼：是在聊數量，不是要記的東西
const ONLY_QTY = /^(?:[0-9０-９]+|[一二兩三四五六七八九十百]+)\s*(?:個|隻|包|盒|瓶|袋|條|罐|份|顆|張|件|雙|支|本|片|串|箱|組|台|套|件|次|碗|杯|塊|斤|公斤)$/;

// 長度：英文 / 數字整個字算 1，空白不算（「Puriluna 夢境沐浴露 系列」= 8）
const wordLength = (t) => t.replace(/[A-Za-z0-9][A-Za-z0-9.'+&-]*/g, "A").replace(/\s+/g, "").length;

// 括號補充說明（全形、半形混用也算）
const PAREN = /\s*[（(][^）)]*[）)]?/g;

// 「lego要比價」：某樣東西 + 要 + 待辦動詞
const TODO_VERBS = "比價|比較|退貨|退款|退|換貨|換|送修|修理|修|保養|驗車|洗|繳費|繳|付款|轉帳|寄|收|還|歸還|預約|掛號|訂位|訂|報名|領|取貨|拿|查|問|整理|清|丟|回覆|回電|聯絡|簽名|簽|填|印|列印|充電|加油|續約|取消|退訂|備份|更新|充值|儲值|加值";
const TODO_RE = new RegExp(`^(?:([^\\s，,、]{1,12}?)\\s*)?(?:要|(?<!記)得|需要|該)\\s*((?:${TODO_VERBS}).{0,20})$`);
// 「哥的奶瓶記得帶」「耳機記得充電」「出國 耳機記得充電」「哥的奶瓶要記得」：東西在前、記得在中間
const MID_REMIND = new RegExp(`^(?:(出國)\\s*)?([^\\s，,、；;][^，,、；;\\n]{0,19}?)\\s*(?:也|還)?(?:要)?\\s*(?:記得|別忘了|別忘記|不要忘了|不要忘記)\\s*(?:要\\s*)?(帶|買|${TODO_VERBS})?$`);
// 「學校要帶…」「明天得買…」：句首的場合
const CONTEXT = /^([^\s]{1,6}?)\s*(?:要|需要|(?<![記曉懂覺])得)\s*(?=帶|買)/;
const PRONOUN = /我|你|他|她|大家/;
// 「誰要買」「老師說要帶」「這個要買」：場合是空的，不是真的場合
const EMPTY_SUBJECT = /^(?:誰|什麼|甚麼|這個|那個|這|那|有人|.*說|.*講)$/;
// 「濕紙巾去學校」「健保卡到醫院」：句尾的地點
const PLACE = /^(.+?)\s*(?:去|到)\s*(\S{1,8})$/;
// 「月餅跟餅乾」
const JOIN = /(?<=\S)(?<![溫柔調暖平祥緩總附])\s*(?:跟|和|還有|以及|與|及)\s*(?=\S)/;
// 帶「人」去某處是在聊天：「帶小孩去公園」「帶他去看醫生」
const PEOPLE = /^(?:小孩|孩子|小朋友|兒子|女兒|寶寶|弟弟|妹妹|哥哥|姐姐|姊姊|老婆|老公|媽媽?|爸爸?|阿公|阿嬤|奶奶|爺爺|外婆|外公|狗狗?|貓咪?|他|她|你|我|大家)們?$/;

/**
 * 口語記事：
 *   「記得帶大保鮮盒」「別忘了買牛奶、尿布」「記得繳停車費」
 *   「帶保鮮盒、買麵、買晚餐」（每段各自的動詞；沒寫動詞的沿用前一段：「買麵、晚餐」）
 *   「帶月餅跟餅乾」「帶一包濕紙巾去學校」「學校要帶一包濕紙巾」→ 濕紙巾（學校）
 *   可以分行寫多句。問句、閒聊不觸發。
 */
export function parseNaturalNote(raw) {
  const text = String(raw ?? "").replace(/　/g, " ").trim();
  if (!text || text.length > 120 || QUESTION.test(text)) return null;

  let body = text;
  let reminded = false;
  const r = body.match(new RegExp(`^${REMIND}`));
  if (r) {
    reminded = true;
    body = body.slice(r[0].length).replace(/^要\s*/, "");
  }

  if (!reminded) {
    const mid = body.replace(TRAILING, "").match(MID_REMIND);
    if (mid) return midRemindNote(mid);
  }

  // 「lego要比價」「冷氣要送修」「(明天)要繳費」→ ✅ 做
  const todo = body.replace(TRAILING, "").match(TODO_RE);
  if (todo && !/[、，,；;\n]/.test(body)) {
    const [, subject = "", rest] = todo;
    if (PRONOUN.test(subject) || CHATTY.test(rest.slice(1))) return null;
    return { cmd: "noteAdd", entries: [{ category: "todo", text: (subject ? `${subject}要${rest}` : rest).slice(0, 30) }], natural: true };
  }

  const segs = body.split(/[、，,；;\n]+/).map((x) => x.replace(TRAILING, "").trim()).filter(Boolean);
  if (!segs.length) return null;

  const entries = [];
  let category = null;
  let prefix = "";                  // 「出國買…」記成出國分類的「買…」
  let lastTags = [];                // 沒寫動詞的段落沿用前一段的場合：「去全聯買牛奶、衛生紙」
  for (let seg of segs) {
    let sure = reminded;            // 這一段有明確的記事語氣
    const tags = [];
    const lead = seg.match(/^(?:要|順便|幫忙|幫我|麻煩)\s*(?=帶|買)/);
    if (lead) {
      sure = true;
      seg = seg.slice(lead[0].length);
    }
    const trip = seg.match(/^出國\s*(?:要|需要|得)?\s*(帶|買)\s*(.+)$/);
    if (trip) {
      sure = true;
      category = "trip";
      prefix = trip[1] === "買" ? "買" : "";
      seg = trip[2];
    } else if (!lead) {
      const c = seg.match(CONTEXT);
      const st = c ? null : seg.match(STORE);
      if (c) {
        if (PRONOUN.test(c[1])) return null;   // 「我要買午餐」是在聊天
        if (EMPTY_SUBJECT.test(c[1]) && !reminded) return null;   // 「誰要買」「老師說要帶」：沒有說到東西
        sure = true;
        tags.push(c[1]);
        seg = seg.slice(c[0].length);
      } else if (st && /^(?:去|到|在|上|來|回)$/.test(st[1]) && !sure) {
        return null;                         // 「去買菜」只是說自己要去，沒有店名也沒有要記的東西
      } else if (st && !NOT_STORE.test(st[1]) && !EN_PRONOUN.test(st[1]) && !/^(?:帶|買)/.test(seg)) {
        tags.push(st[1]);
        seg = seg.slice(st[0].length);
      }
    }

    const v = trip ? null : seg.match(/^(帶|買)\s*(.+)$/);
    if (v) {
      category = v[1] === "帶" ? "bring" : "buy";
      prefix = "";
      seg = v[2];
      const abroad = seg.match(/^(.+?)\s*出國$/);   // 「帶護照出國」
      if (abroad) {
        sure = true;
        category = "trip";
        prefix = v[1] === "買" ? "買" : "";
        seg = abroad[1];
      }
    } else if (trip) {
      // 已處理
    } else if (category) {
      if (!tags.length) tags.push(...lastTags);   // 沒寫動詞：沿用前一段的分類與場合
    } else if (!category) {
      if (!sure) return null;  // 第一段沒有「帶 / 買」又沒有「記得」：不是記事
      category = "todo";       // 「記得繳停車費」
    }

    if (category !== "todo") {
      const p = seg.match(PLACE);
      if (p) {
        seg = p[1];
        if (!tags.includes(p[2])) tags.push(p[2]);
      }
    }
    lastTags = tags;
    if (/^(?:的|了|到|過|完)/.test(seg)) return null;   // 「全聯買的」「買了」是在聊天
    const items = category === "todo" || /[（(]/.test(seg) ? [seg] : seg.split(JOIN);
    for (let item of items) {
      item = item.replace(MEASURE, "").trim();
      if (!item) return null;
      // 括號裡的補充說明、「新的」不算在判斷內：「新的Elomet（異膚的類固醇藥膏）」
      const core = item.replace(PAREN, "").replace(QTY, "").replace(/^(?:新的|新|舊的|備用的?)/, "");
      if (!core) return null;
      // 只剩動詞或空殼詞（「買」「帶」「這個」「東西」）：沒有說要記什麼
      if (/^(?:買|帶)$/.test(core) || (VAGUE.test(core) && !reminded)) return null;
      if (ONLY_QTY.test(core)) return null;
      if (category !== "todo" && PEOPLE.test(core)) return null;
      if (!sure && (wordLength(core) > 14 || CHATTY.test(core))) return null;
      const t = (prefix + (tags.length ? `${item}（${tags.join("、")}）` : item)).slice(0, 30);
      if (!entries.some((e) => e.category === category && e.text === t)) entries.push({ category, text: t });
    }
  }
  return { cmd: "noteAdd", entries, natural: true };
}

// 「昨天記得帶」「東西記得帶」：記得前面不是東西
const VAGUE = /^(?:今天|明天|後天|昨天|前天|今晚|明早|早上|晚上|下午|中午|等一下|等等|待會兒?|剛剛|剛才|之前|以前|上次|下次|每次|平常|東西|這個|那個|這些|那些|這|那|都|也|還|有|要)$/;

function midRemindNote([, abroad, rawItem, verb]) {
  const item = rawItem.replace(MEASURE, "").trim();
  const core = item.replace(PAREN, "").replace(QTY, "").replace(/^(?:新的|新|舊的|備用的?)/, "");
  // 「我記得…」「他要記得」「你記得喔」是在聊天
  if (!core || VAGUE.test(core) || PRONOUN.test(core) || PEOPLE.test(core) || CHATTY.test(core) || wordLength(core) > 14) return null;
  let category, text;
  if (verb === "帶" || verb === "買") {
    category = abroad ? "trip" : verb === "帶" ? "bring" : "buy";
    text = abroad && verb === "買" ? `買${item}` : item;
  } else if (verb) {
    category = abroad ? "trip" : "todo";
    text = `${item}${verb}`;
  } else {
    category = abroad ? "trip" : "other";
    text = item;
  }
  return { cmd: "noteAdd", entries: [{ category, text: text.slice(0, 30) }], natural: true };
}

// ── 口語整類完成：「出國的都可以完成了」「要買的都買了」「全部都完成了」 ──
// 整句都要符合「哪一類 + 都 + 做好了」；問句、「…了沒」、前後多講別的事都不算。
// 這裡只認出意思，真正刪除前會先出確認卡。
const NOUN = "(?:東西|事情|事項|項目|記事|清單)";
const BULK_SUBJECTS = [
  ["trip", `出國(?:要)?(?<sub>帶|買)?(?:的${NOUN}?|${NOUN})`],
  ["buy", `(?:(?:要)?買的${NOUN}?|採買(?:的)?${NOUN}?)`],
  ["bring", `(?:要)?帶的${NOUN}?`],
  ["todo", `(?:(?:要)?做的${NOUN}?|待辦(?:的)?${NOUN}?)`],
  ["other", `其他(?:的${NOUN}?|${NOUN})`],
];
// 「可以…了」只接完成 / 刪掉：「都可以買了」是在說能去買了
const BULK_DONE = "(?:(?:可以|能)?(?:算)?(?:完成|刪掉|刪除|清掉|清空|打勾|勾掉)了?"
  + "|(?:已經)?(?:算)?(?:(?:做|買|帶|辦|弄|處理|收|準備|搞)(?:完|好|到|齊)了?|(?:做|買|帶|辦)了|完成了?|好了|搞定了?|ok了))";
const BULK_LEAD = "^(?:好了?|那|欸|ok)?(?:(?:可以|請|麻煩)?(?:幫我)?把)?(?:記事(?:本)?(?:裡面?)?的?)?";
const BULK_RES = BULK_SUBJECTS.map(([category, subject]) =>
  [category, new RegExp(`${BULK_LEAD}${subject}(?:全部|全)?都?(?:已經)?${BULK_DONE}$`, "i")]);
// 全部分類：只說「全部都好了」可能是在講別的（飯菜好了），沒提到「記事」就要有「完成」這類明確的字
const BULK_ALL = [
  new RegExp(`^(?:好了?|那|欸|ok)?(?:(?:全部|所有)(?:的)?記事(?:本)?|記事(?:本)?(?:裡面?)?(?:的)?(?:全部|全|所有)?(?:的${NOUN})?)(?:全部|全)?都?(?:已經)?${BULK_DONE}$`, "i"),
  /^(?:好了?|那|欸|ok)?(?:全部|所有(?:的)?(?:東西|事情|事項|項目)?)(?:全部|全)?都?(?:已經)?(?:可以|能)?(?:算)?(?:完成|打勾|勾掉)了?$/i,
];

/** 回傳 { cmd: "noteBulkDone", category, sub? }；category = null 代表全部 */
export function parseBulkDone(raw) {
  const text = String(raw ?? "").replace(/　/g, " ").trim();
  if (!text || text.length > 30 || QUESTION.test(text)) return null;
  const t = text.replace(TRAILING, "").replace(/[\s，,]+/g, "");
  if (BULK_ALL.some((re) => re.test(t))) return { cmd: "noteBulkDone", category: null };
  for (const [category, re] of BULK_RES) {
    const m = t.match(re);
    if (!m) continue;
    const sub = m.groups?.sub;
    return { cmd: "noteBulkDone", category, ...(sub ? { sub: sub === "買" ? "buy" : "bring" } : {}) };
  }
  return null;
}

/** 「買」「買什麼」「要買的東西」「出國帶什麼」「待辦」→ 分類 key */
function noteCategoryOf(raw) {
  let t = raw.replace(/[?？\s]/g, "").replace(/^要/, "").replace(/(?:什麼|甚麼|啥|東西|哪些|清單|列表|的)+$/, "").replace(/^要/, "");
  if (/^出國/.test(t)) return "trip";
  return NOTE_ALIASES[t] ?? null;
}

export const NOTE_CATEGORIES = [
  { key: "buy", name: "買", icon: "🛒" },
  { key: "bring", name: "帶", icon: "🎒" },
  { key: "todo", name: "做", icon: "✅" },
  { key: "trip", name: "出國", icon: "✈️" },
  { key: "other", name: "其他", icon: "📌" },
];
const NOTE_ALIASES = {
  買: "buy", 購買: "buy", 要買: "buy",
  帶: "bring", 攜帶: "bring", 要帶: "bring",
  做: "todo", 要做: "todo", 待辦: "todo", 辦: "todo", 要幹麻: "todo", 要幹嘛: "todo",
  出國: "trip", 出國帶: "trip", 出國要帶: "trip",
  出國買: "trip", 出國要買: "trip", 旅行: "trip",
  其他: "other",
};

export const NOTE_HELP = [
  "📝 記事本用法（群組共用）",
  "分類：🛒 買｜🎒 帶｜✅ 做｜✈️ 出國｜📌 其他",
  "",
  "【新增】直接打字就好",
  "▶ 帶保鮮盒、買麵、買晚餐",
  "  一句可以混著寫，沒寫動詞的沿用前一個",
  "▶ 帶月餅跟餅乾　（跟、和 連接多項）",
  "▶ 學校要帶濕紙巾／帶濕紙巾去學校",
  "  → 濕紙巾（學校）",
  "▶ 記得帶健保卡／別忘了買牛奶",
  "▶ 記得繳停車費　→ ✅ 做",
  "▶ 出國帶護照、轉接頭／帶護照出國　→ ✈️ 出國",
  "▶ 記 買 尿布、牛奶　（指定分類的寫法）",
  "▶ 記 問醫生疫苗時間　（沒寫分類 → 📌 其他）",
  "可以分行一次記好幾句；記錯按「撤銷」。",
  "",
  "【查看】",
  "▶ 記事　（全部）",
  "▶ 記事 買／買什麼／要帶什麼／出國帶什麼／記事 做",
  "  只看某一類",
  "",
  "【日期提醒】前面加日期就會到時提醒",
  "▶ 明天帶月餅　/　10/8 學校要帶濕紙巾",
  "▶ 週五晚上8點 買牛奶　（沒寫時間＝當天早上 8 點）",
  "▶ 提醒列表　/　取消提醒 3",
  "",
  "【修改】",
  "▶ 改 3 大保鮮盒　/　3 改成 大保鮮盒",
  "▶ 改 3 買 牛奶　（換分類＋內容）　/　改 3 出國（只換分類）",
  "",
  "【歷史紀錄】",
  "▶ 歷史 記事　/　歷史 牛奶　（誰在幾點記的、誰完成的）",
  "",
  "【完成、清空】",
  "▶ 完成 3　/　完成 3 5 7　/　刪除 3（一樣會刪掉）",
  "▶ 記事 清空 買　/　記事 清空（全部）",
  "▶ 出國的都可以完成了／要買的都買了／全部都完成了",
  "  整類完成：先列出項目，按「確定」才刪（5 分鐘內有效）",
  "",
  "【照片】",
  "▶ 記下後按「📷 附圖」，再拍照或選相簿",
  "▶ 附圖 3　/　看圖 3",
  "",
  "看診快輪到時，通知會附上「🎒 帶」的東西。",
  "問句和聊天（帶小孩去公園、買了晚餐）不會被記下來。",
].join("\n");

export const AI_HELP = "🤖 辦事小弟：開頭叫「小弟」「辦事小弟」「小幫手」或「AI」，或 @機器人 就能問（例：小弟 明天要帶什麼？）";

export const HELP = [
  "📋 看診燈號提醒（臺大醫院）",
  "輸入「選單」可以用按鈕操作",
  "輸入「小程式」在 LINE 裡打開記事、記帳、花費月報、相簿",
  "輸入「公告卡」拿一張可以設為群組公告的小程式入口",
  "",
  "▶ 追蹤 25 王小明",
  "  用醫師名找今天的門診，開始追蹤 25 號",
  "  可指定院區、時段：追蹤 25 兒童 下午 王小明",
  "▶ 追蹤",
  "  用按鈕選 院區 → 時段 → 診，再輸入號碼",
  "▶ 燈號 王小明",
  "  只查目前燈號，不追蹤",
  "▶ 列表",
  "▶ 取消 3　/　取消 全部",
  "▶ 備註 3 帶健保卡和報告",
  "  把備註加在追蹤 #3，通知會一起顯示",
  "",
  "📝 記事本",
  "▶ 記 買 尿布、牛奶　/　記 帶 健保卡　/　記 做 繳費",
  "  口語也行：帶保鮮盒、買麵、買晚餐／學校要帶濕紙巾",
  "▶ 出國帶 護照、轉接頭　（✈️ 出國分類）",
  "▶ 記事　（列出全部）",
  "▶ 記事 買　/　買什麼　/　要帶什麼　/　出國帶什麼",
  "  只看某一類",
  "▶ 完成 3　/　刪除 3　/　記事 清空 買",
  "▶ 改 3 大保鮮盒　（修改記事）",
  "▶ 附圖 3（再傳照片）／看圖 3",
  "▶ 記事 說明　（記事本完整用法）",
  "▶ 歷史　/　歷史 記事　/　歷史 追蹤　/　歷史 牛奶",
  "  誰在什麼時候記了、完成了什麼",
  "",
  "💰 花費（不用 AI）",
  "▶ 花 85 午餐　/　午餐 85　/　昨天 午餐 85",
  "▶ 記帳 woolworths 牛奶、吐司 539台幣　/　剛剛花了 120 停車",
  "▶ 花費　/　花費 上個月　/　花費 12/7",
  "▶ 照片　（5 分鐘內傳的照片／單據存到今天）／照片 12/7（看那天）",
  "▶ 花費 說明　（完整用法）",
  "",
  "⏰ 提醒",
  "▶ 提醒 明天 8點 帶傘　/　提醒 月底 繳房租　/　提醒 週末 洗車",
  "▶ 提醒 帶傘　（沒寫時間 → 跳出按鈕／時間選擇器讓你選）",
  "▶ 30分鐘後提醒 關火　/　週五晚上提醒我倒垃圾",
  "▶ 明天帶月餅　（記事＋當天早上 8 點提醒）",
  "▶ 提醒列表　/　取消提醒 3　（下方「⏰ 改時間」可用選擇器改）",
  "",
  "🤖 辦事小弟（AI）",
  "▶ 小弟 明天要帶什麼？　/　@機器人 幫我記週五買牛奶",
  "  開頭叫「小弟」「辦事小弟」「小幫手」「AI」都可以",
  "▶ 先傳照片，再說「小弟 幫我看這張」（或引用照片回覆）",
  "  通知單、藥袋、帳單會幫你整理，要的話直接記下來",
  "▶ 傳語音「小弟 明天要帶水壺」也聽得懂",
  "",
  "🕒 住國外：時區 雪梨（提醒、日期都用當地時間，沒設＝台北）",
  "",
  "📮 有問題或建議",
  "▶ 回報 提醒沒有響　（直接轉給 Jack，每天最多 5 則）",
  "",
  "剩 10、5、2 號與到號時通知，到號後自動移除。",
].join("\n");
