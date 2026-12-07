// LINE 內建日期時間選擇器（datetimepicker action）的輔助：
// 送出的 initial / min / max 與回傳的 params 都是「沒有時區的字串」，
// 機器人一律當成台北時間（跟所有指令一致，不看手機時區）。

import { local } from "./when.js";

const p2 = (n) => String(n).padStart(2, "0");
const TZ = 8 * 3600_000;

/** epoch ms → "2026-12-08T08:00"（台北） */
export function pickerDatetime(ms) {
  const l = local(ms);
  return `${l.y}-${p2(l.mo)}-${p2(l.d)}T${p2(l.h)}:${p2(l.mi)}`;
}

/** epoch ms → "2026-12-08"（台北） */
export function pickerDate(ms) {
  return pickerDatetime(ms).slice(0, 10);
}

/** 下一個整點（現在剛好整點也往後一小時） */
export const nextFullHour = (now) => Math.floor(now / 3600_000) * 3600_000 + 3600_000;

/** 選時間的選項：初始值＝下一個整點，最早＝現在（分鐘） */
export function datetimeOpts(now) {
  return { mode: "datetime", initial: pickerDatetime(nextFullHour(now)), min: pickerDatetime(now) };
}

/** 選日期的選項：最晚＝今天，初始值＝今天 */
export function dateOpts(now) {
  const today = pickerDate(now);
  return { mode: "date", initial: today, max: today };
}

/** postback.params.datetime（"2026-12-08T08:00"，台北）→ epoch ms；格式不對或日期不存在回傳 null */
export function parsePickedDatetime(params) {
  const m = String(params?.datetime ?? "").match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || h > 23 || mi > 59) return null;
  return t.getTime() - TZ;
}

/** postback.params.date（"2026-12-08"）→ "2026-12-08"；格式不對或日期不存在回傳 null */
export function parsePickedDate(params) {
  const s = String(params?.date ?? "");
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [y, mo, d] = m.slice(1).map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? s : null;
}
