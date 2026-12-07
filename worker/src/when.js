// 解析句首的日期 / 時間（聊天室的時區，沒設定＝台北）
//
//   今天 明天 後天 大後天 今晚 明早 明晚
//   週五 / 星期五 / 禮拜五 / 下週一
//   10/8  10-8  2026/10/8  10月8日  10月8號  8號
//   早上 上午 中午 下午 傍晚 晚上 凌晨 半夜
//   8點 8點半 8點15分 八點 20:30 3pm 3:30pm 8am
//   today tomorrow tonight (next) monday、in 10 minutes
//   30分鐘後 半小時後 2小時後 3天後
//
// 回傳 { at, rest, hasTime, label } 或 null（句首不是日期時間）

import { DEFAULT_TZ, toWall, fromWall } from "./tz.js";

const DAY = 86400_000;
const WEEK = "日一二三四五六";

const CN = { 零: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function num(s) {
  if (s == null || s === "") return null;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (s === "半") return 0.5;
  // 十、十二、二十、二十三
  const m = s.match(/^([一二兩三四五六七八九])?(十)?([一二三四五六七八九])?$/);
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  if (!m[2]) return CN[m[1] ?? m[3]];
  return (m[1] ? CN[m[1]] : 1) * 10 + (m[3] ? CN[m[3]] : 0);
}

// 以下 toEpoch / fields / dayStart 都在「牆上時間」裡運算（見 tz.js）
const toEpoch = (y, mo, d, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);
function fields(wall) {
  const t = new Date(wall);
  return { y: t.getUTCFullYear(), mo: t.getUTCMonth() + 1, d: t.getUTCDate(), dow: t.getUTCDay(), h: t.getUTCHours(), mi: t.getUTCMinutes() };
}
/** epoch ms → 當地的 {y, mo, d, dow, h, mi} */
export const local = (ms, tz = DEFAULT_TZ) => fields(toWall(ms, tz));
const dayStart = (wall) => Math.floor(wall / DAY) * DAY;

export function formatWhen(ms, now = Date.now(), tz = DEFAULT_TZ) {
  const wall = toWall(ms, tz);
  const l = fields(wall);
  const diff = Math.round((dayStart(wall) - dayStart(toWall(now, tz))) / DAY);
  const rel = diff === 0 ? "今天 " : diff === 1 ? "明天 " : diff === 2 ? "後天 " : "";
  const hm = `${String(l.h).padStart(2, "0")}:${String(l.mi).padStart(2, "0")}`;
  return `${rel}${l.mo}/${l.d}（${WEEK[l.dow]}）${hm}`;
}

const EN_DAY = { mon: "一", tue: "二", wed: "三", thu: "四", fri: "五", sat: "六", sun: "日" };
/** 句首的英文日期／時間說法換成中文寫法（後面的內容原樣保留） */
function fromEnglish(s) {
  return s
    .replace(/^in\s+(\d{1,3})\s*(?:minutes?|mins?)\b/i, "$1分鐘後")
    .replace(/^in\s+(\d{1,3})\s*(?:hours?|hrs?)\b/i, "$1小時後")
    .replace(/^in\s+(\d{1,3})\s*days?\b/i, "$1天後")
    .replace(/^tomorrow\b/i, "明天").replace(/^tonight\b/i, "今晚").replace(/^today\b/i, "今天")
    .replace(/^(next\s+|this\s+|on\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i,
      (_, pre = "", d) => `${/next/i.test(pre) ? "下" : ""}週${EN_DAY[d.slice(0, 3).toLowerCase()]}`)
    .replace(/^at\s+(?=\d)/i, "");
}

const N = "\\d{1,2}|[一二兩三四五六七八九十]{1,3}";
const RE = {
  rel: new RegExp(`^(\\d{1,3}|半|[一二兩三四五六七八九十]{1,3})\\s*(?:個)?\\s*(分鐘|分|小時|鐘頭|天)(?:之|以)?後`),
  word: /^(今天|今日|明天|明日|後天|大後天|今晚|明早|明晚)/,
  week: /^(下下|下個?|這個?|本)?\s*(?:週|周|星期|禮拜)([一二三四五六日天])/,
  ymd: /^(?:(\d{4})[/\-.])?(\d{1,2})[/\-.](\d{1,2})(?![\d/\-.])/,
  cnDate: new RegExp(`^(?:(${N})\\s*月\\s*)?(${N}|\\d{2})\\s*[日號号](?!子)`),
  period: /^(早上|早晨|上午|中午|下午|傍晚|晚上|凌晨|半夜)/,
  hm: /^(\d{1,2})\s*[:：]\s*(\d{2})/,
  ampm: /^(\d{1,2})(?:\s*[:：.]\s*(\d{2}))?\s*([ap])\.?m\.?(?![a-z])/i,
  monthEnd: /^(?:(下個?月|這個?月|本月)|月)底/,
  nextMonthDay: new RegExp(`^下個?月\\s*(${N}|\\d{2})\\s*[日號号](?!子)`),
  nextYear: new RegExp(`^明年\\s*(?:(\\d{1,2}|[一二三四五六七八九十]{1,3})\\s*月\\s*(\\d{1,2}|[一二三四五六七八九十]{1,3})\\s*[日號号]?|(\\d{1,2})[/\\-.](\\d{1,2}))`),
  weekend: /^(下個?|這個?|本)?\s*(?:週末|周末)/,
  cnTime: new RegExp(`^(${N})\\s*[點点時](?:\\s*(半|${N}|\\d{2})\\s*分?)?`),
};
const PERIOD_DEFAULT = { 早上: 8, 早晨: 8, 上午: 9, 中午: 12, 下午: 15, 傍晚: 18, 晚上: 20, 凌晨: 1, 半夜: 0 };

/**
 * @param {string} text
 * @param {number} now epoch ms
 * @param {number} defaultHour 只有日期時的提醒時間（預設 8 點）
 */
export function parseWhen(text, realNow = Date.now(), defaultHour = 8, defaultMinute = 0, tz = DEFAULT_TZ) {
  let s = fromEnglish(String(text ?? "").trim());
  const take = (m) => { s = s.slice(m[0].length).replace(/^[\s,，、]+/, ""); };
  const now = toWall(realNow, tz);     // 以下都用牆上時間算，回傳前換回 epoch
  const today = fields(now);

  // 相對時間：30分鐘後、2小時後、3天後
  let m = s.match(RE.rel);
  if (m) {
    const n = num(m[1]);
    if (!n) return null;
    take(m);
    if (m[2] === "天") {
      const at = dayStart(now) + n * DAY + (defaultHour * 60 + defaultMinute) * 60_000;
      return finish(fromWall(at, tz), false);
    }
    const mins = m[2].startsWith("分") ? n : n * 60;
    return finish(realNow + Math.round(mins * 60_000), true);
  }

  let date = null;      // 當天 00:00（牆上時間）
  let weekday = false;  // 「週五」：今天已過就算下週
  let period = null, hour = null, minute = 0;

  if ((m = s.match(RE.word))) {
    take(m);
    const w = m[1];
    const add = /^(今)/.test(w) ? 0 : /^大後/.test(w) ? 3 : /^後/.test(w) ? 2 : 1;
    date = dayStart(now) + add * DAY;
    if (w === "今晚" || w === "明晚") period = "晚上";
    if (w === "明早") period = "早上";
  } else if ((m = s.match(RE.monthEnd))) {
    // 月底：當月最後一天（下個月底＝下個月的最後一天）
    take(m);
    const off = m[1] && m[1].startsWith("下") ? 1 : 0;
    date = toEpoch(today.y, today.mo + off + 1, 1) - DAY;
  } else if ((m = s.match(RE.nextMonthDay))) {
    const d = num(m[1]);
    const nm = today.mo === 12 ? [today.y + 1, 1] : [today.y, today.mo + 1];
    if (!d || d > 31) return null;
    const ms = toEpoch(nm[0], nm[1], d);
    if (fields(ms).d !== d) return null;
    take(m);
    date = ms;
  } else if ((m = s.match(RE.nextYear))) {
    const mo = m[3] ? parseInt(m[3], 10) : num(m[1]);
    const d = m[4] ? parseInt(m[4], 10) : num(m[2]);
    if (!mo || !d || mo > 12 || d > 31) return null;
    const ms = toEpoch(today.y + 1, mo, d);
    if (fields(ms).d !== d) return null;
    take(m);
    date = ms;
  } else if ((m = s.match(RE.weekend))) {
    // 週末：這個（或下個）週六；今天已經是週六／週日就算今天
    take(m);
    const mon = (d) => (d + 6) % 7;
    const base = dayStart(now) - mon(today.dow) * DAY;
    const weeks = m[1] && m[1].startsWith("下") ? 1 : 0;
    date = base + (weeks * 7 + 5) * DAY;
    if (!weeks && today.dow === 0) date = dayStart(now);
  } else if ((m = s.match(RE.week))) {
    take(m);
    const target = m[2] === "天" ? 0 : WEEK.indexOf(m[2]);
    // 以週一為一週的開始
    const mon = (d) => (d + 6) % 7;
    const base = dayStart(now) - mon(today.dow) * DAY; // 本週一
    const prefix = m[1] ?? "";
    const weeks = prefix.startsWith("下下") ? 2 : prefix.startsWith("下") ? 1 : 0;
    date = base + (weeks * 7 + mon(target)) * DAY;
    weekday = !prefix;    // 沒寫「這 / 下」：已經過了就跳到下週
  } else if ((m = s.match(RE.ymd)) || (m = s.match(RE.cnDate))) {
    const y = m[1] && m[1].length === 4 ? parseInt(m[1], 10) : null;
    const isYmd = RE.ymd.test(m[0]);
    const mo = isYmd ? parseInt(m[2], 10) : m[1] ? num(m[1]) : today.mo;
    const d = isYmd ? parseInt(m[3], 10) : num(m[2]);
    if (!mo || !d || mo > 12 || d > 31) return null;
    take(m);
    let yy = y ?? today.y;
    let ms = toEpoch(yy, mo, d);
    if (fields(ms).d !== d) return null; // 2/30 之類
    if (!y && ms < dayStart(now)) {
      // 已經過了：只寫「8號」→ 下個月；寫了月份 → 明年
      if (isYmd || m[1]) ms = toEpoch(++yy, mo, d);
      else {
        const nm = today.mo === 12 ? [today.y + 1, 1] : [today.y, today.mo + 1];
        ms = toEpoch(nm[0], nm[1], d);
        if (fields(ms).d !== d) return null;
      }
    }
    date = ms;
  }

  s = s.replace(/^at\s+(?=\d)/i, "");
  if ((m = s.match(RE.period))) {
    period = m[1];
    take(m);
  }
  let half = null;      // am / pm
  if ((m = s.match(RE.ampm))) {
    hour = parseInt(m[1], 10);
    minute = m[2] ? parseInt(m[2], 10) : 0;
    if (hour < 1 || hour > 12) return null;
    half = m[3].toLowerCase();
    hour = (hour % 12) + (half === "p" ? 12 : 0);
    take(m);
  } else if ((m = s.match(RE.hm))) {
    hour = parseInt(m[1], 10);
    minute = parseInt(m[2], 10);
    take(m);
  } else if ((m = s.match(RE.cnTime))) {
    hour = num(m[1]);
    const mm = m[2] ? num(m[2]) : 0;
    minute = mm === 0.5 ? 30 : mm;
    take(m);
  }
  if (date === null && period === null && hour === null) return null;
  if (hour !== null && (hour > 24 || minute > 59)) return null;

  // 時段換算成 24 小時制
  const hasTime = hour !== null || period !== null;
  if (hour === null && period) hour = PERIOD_DEFAULT[period];
  else if (period && hour !== null && !half) {
    if (["下午", "傍晚", "晚上"].includes(period) && hour < 12) hour += 12;
    if (period === "中午" && hour < 6) hour += 12;
    if (period === "半夜" && hour === 12) hour = 0;
  }
  if (hour === 24) hour = 0;

  // 「8點」沒寫早晚：今天早上的 8 點已過、晚上的還沒到 → 當成晚上 8 點
  if (!period && !half && hour !== null && hour >= 1 && hour < 12 && (date === null || date === dayStart(now))) {
    const t = dayStart(now);
    if (t + (hour * 60 + minute) * 60_000 <= now && t + ((hour + 12) * 60 + minute) * 60_000 > now) {
      hour += 12;
      date = t;
    }
  }
  const h = hour ?? defaultHour;
  const mi = hour === null ? defaultMinute : minute;
  if (date === null) {
    // 只有時間：今天還沒到就是今天，否則明天
    date = dayStart(now);
    if (date + (h * 60 + mi) * 60_000 <= now) date += DAY;
  }
  let at = date + (h * 60 + mi) * 60_000;
  if (weekday && at <= now) at += 7 * DAY;
  return finish(fromWall(at, tz), hasTime);

  function finish(at, hasTime) {
    s = s.replace(/^(?:的時候|時|的)\s*/, "");
    return { at, rest: s, hasTime, label: formatWhen(at, realNow, tz) };
  }
}
