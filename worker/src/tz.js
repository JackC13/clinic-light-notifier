// 每個聊天室自己的時區（「時區 雪梨」），沒設定＝台北。
// 做法：把時間換成「當地牆上時間」（用 UTC 欄位讀出來就是當地的年月日時分）再運算，最後換回 epoch。
// 日光節約由 Intl 處理（Workers 內建，不用外部資料）。

export const DEFAULT_TZ = "Asia/Taipei";
const HOUR = 3600_000;

const ZONES = [
  ["Asia/Taipei", "台北", "臺北", "台灣", "臺灣", "taipei", "taiwan"],
  ["Australia/Sydney", "雪梨", "悉尼", "坎培拉", "sydney"],
  ["Australia/Melbourne", "墨爾本", "melbourne"],
  ["Australia/Brisbane", "布里斯本", "黃金海岸", "brisbane"],
  ["Australia/Adelaide", "阿德雷德", "adelaide"],
  ["Australia/Perth", "伯斯", "perth"],
  ["Pacific/Auckland", "奧克蘭", "紐西蘭", "auckland"],
  ["Asia/Tokyo", "東京", "日本", "tokyo"],
  ["Asia/Seoul", "首爾", "韓國", "seoul"],
  ["Asia/Hong_Kong", "香港", "hong kong"],
  ["Asia/Singapore", "新加坡", "singapore"],
  ["Asia/Shanghai", "上海", "北京", "shanghai"],
  ["Asia/Bangkok", "曼谷", "泰國", "bangkok"],
  ["Europe/London", "倫敦", "英國", "london"],
  ["Europe/Paris", "巴黎", "paris"],
  ["Europe/Berlin", "柏林", "berlin"],
  ["America/New_York", "紐約", "new york"],
  ["America/Chicago", "芝加哥", "chicago"],
  ["America/Los_Angeles", "洛杉磯", "舊金山", "西雅圖", "los angeles"],
  ["America/Vancouver", "溫哥華", "vancouver"],
  ["America/Toronto", "多倫多", "toronto"],
];

const formats = new Map();
function formatter(tz) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    formats.set(tz, f);
  }
  return f;
}

/** 這個時刻當地比 UTC 快多少毫秒 */
export function offsetMs(ms, tz = DEFAULT_TZ) {
  if (tz === DEFAULT_TZ) return 8 * HOUR;     // 台灣沒有日光節約
  const p = {};
  for (const x of formatter(tz).formatToParts(new Date(ms))) p[x.type] = +x.value;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** epoch ms → 牆上時間（用 getUTC* 讀就是當地時間） */
export const toWall = (ms, tz = DEFAULT_TZ) => ms + offsetMs(ms, tz);
/** 牆上時間 → epoch ms（日光節約切換時不存在／重複的那一小時取其中一個） */
export function fromWall(wall, tz = DEFAULT_TZ) {
  return wall - offsetMs(wall - offsetMs(wall, tz), tz);
}
/** 當地的日期 "YYYY-MM-DD" */
export const dayIn = (ms, tz = DEFAULT_TZ) => new Date(toWall(ms, tz)).toISOString().slice(0, 10);
/** 當地某天 00:00 的 epoch ms */
export const dayStartIn = (day, tz = DEFAULT_TZ) => fromWall(Date.parse(`${day}T00:00:00Z`), tz);
/**
 * 給「只需要知道今天幾號」的解析器（花費、照片，內部以台北計算）：
 * 回傳一個台北日期時間等於該時區現在日期時間的時刻
 */
export const asTaipeiNow = (ms, tz = DEFAULT_TZ) => toWall(ms, tz) - 8 * HOUR;

export const zoneName = (tz = DEFAULT_TZ) => ZONES.find((z) => z[0] === tz)?.[1] ?? tz;
/** 回覆裡的時區標示；台北不標 */
export const zoneNote = (tz = DEFAULT_TZ) => (tz === DEFAULT_TZ ? "" : `（${zoneName(tz)}時間）`);

/** 「雪梨」「Australia/Sydney」→ IANA 名稱；認不得回傳 null */
export function parseZone(input) {
  const s = String(input ?? "").trim().replace(/時間$/, "");
  const lower = s.toLowerCase();
  const known = ZONES.find(([id, ...names]) => id.toLowerCase() === lower || names.includes(lower));
  if (known) return known[0];
  if (!/^[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2}$/.test(s)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: s }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** 聊天室設定那一列（沒設定過是 {}）；讀不到回傳 null */
export async function chatSettings(env, chatId) {
  try {
    return (await env.DB.prepare("SELECT * FROM chat_settings WHERE chat_id = ?").bind(chatId).first()) ?? {};
  } catch (e) {
    console.error("時區讀取失敗:", e);
    return null;
  }
}

/** 聊天室的時區設定；沒設定、或還沒跑 migration 時是台北 */
export async function chatTimezone(env, chatId) {
  return (await chatSettings(env, chatId))?.timezone || DEFAULT_TZ;
}
