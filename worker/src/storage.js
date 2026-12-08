// 照片（KV：IMAGES）的容量控管。免費方案只有 1GB，寫進去之前先在 D1 記下大小，超過安全上限就不收。
// 所有照片的寫入和刪除都要走這裡（記事附圖、聊天室的照片、小程式上傳）。
//     PHOTO_STORAGE_LIMIT_MB   上限（預設 900，最多 950）
import { sendReport } from "./report.js";

const MB = 1024 * 1024;
const DEFAULT_LIMIT_MB = 900;
const MAX_LIMIT_MB = 950;             // 留空間給同時上傳、和量不到的零星檔案
const WARN_RATIO = 0.85;
const UNMEASURED_BYTES = 3 * MB;      // 這個功能上線前存的照片：量到之前先高估
const MEASURE_PER_RUN = 4;            // 排程一次量幾張（每張讀 2 個 key；免費方案的 CPU 時間很短）
const RESCAN_MS = 86400_000;          // 量完之後一天看一次就好（KV 每天只有 1000 次列清單）

export const STORAGE_FULL = "照片空間快滿了，暫時不能再存照片。請先刪掉一些舊照片，或跟管理者說一聲。";
export const STORAGE_ERROR = "照片沒有存成功，請稍後再試（如果一直這樣，請跟管理者說）。";

export function storageLimit(env) {
  const n = parseInt(env.PHOTO_STORAGE_LIMIT_MB, 10);
  return (Number.isFinite(n) && n >= 0 ? Math.min(n, MAX_LIMIT_MB) : DEFAULT_LIMIT_MB) * MB;
}

/** 目前用掉多少（含還沒量到的舊照片的估計值） */
export async function storedBytes(env) {
  const r = await env.DB.prepare(
    `SELECT (SELECT COALESCE(SUM(bytes), 0) FROM image_sizes) AS known,
       (SELECT COUNT(*) FROM (SELECT image_key AS k FROM day_photos UNION SELECT image_key FROM notes WHERE image_key IS NOT NULL)
          WHERE k NOT IN (SELECT image_key FROM image_sizes)) AS unknown`,
  ).first();
  return r.known + r.unknown * UNMEASURED_BYTES;
}

/** 通知管理者。推播會用 LINE 每月額度，所以同一種警告隔 quietDays 天才再報 */
async function alert(ctx, kind, quietDays, message) {
  const { env, now } = ctx;
  const job = async () => {
    const key = `storage_alert:${kind}`;
    const seen = await env.DB.prepare("SELECT updated_at FROM kv WHERE key = ?").bind(key).first();
    if (seen && now - seen.updated_at < quietDays * 86400_000) return;
    await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES (?, '1', ?)").bind(key, now).run();
    await sendReport(env, "storage", message, { now });
  };
  const p = job().catch((e) => console.error("容量警告失敗:", e?.message));
  if (ctx.exec?.waitUntil) ctx.exec.waitUntil(p); else await p;
}

/**
 * 存一張照片（原圖＋預覽圖）。orig / prev：{ body: ArrayBuffer, type }
 * 回傳 null＝存好了，否則是要給使用者看的中文訊息（什麼都沒有留下）。
 */
export async function saveImage(ctx, key, orig, prev) {
  const { env, now } = ctx;
  const bytes = orig.body.byteLength + prev.body.byteLength;
  const limit = storageLimit(env);
  let used;
  try {
    // 先登記再算總量：兩個人同時上傳也不會一起擠過上限
    await env.DB.prepare("INSERT OR REPLACE INTO image_sizes (image_key, bytes, created_at) VALUES (?, ?, ?)").bind(key, bytes, now).run();
    used = await storedBytes(env);
  } catch (e) {
    console.error("照片容量檢查失敗（migration 0017 跑了嗎？）:", e);
    await alert(ctx, "check", 1, "照片容量檢查失敗，暫停收照片（確認 migration 0017 已執行）");
    return STORAGE_ERROR;
  }
  if (used > limit) {
    await env.DB.prepare("DELETE FROM image_sizes WHERE image_key = ?").bind(key).run();
    await alert(ctx, "full", 1, `照片空間已達上限 ${Math.round(limit / MB)} MB，已停止收新照片。請刪舊照片或設定 PHOTO_RETENTION_DAYS`);
    return STORAGE_FULL;
  }
  try {
    await env.IMAGES.put(`img:${key}`, orig.body, { metadata: { type: orig.type } });
    await env.IMAGES.put(`img:${key}_p`, prev.body, { metadata: { type: prev.type } });
  } catch (e) {
    console.error("照片寫入失敗:", e);
    await dropImages(env, [key]);
    await alert(ctx, "put", 1, "照片寫入 KV 失敗（可能超過每天 1000 次寫入的免費額度）");
    return STORAGE_ERROR;
  }
  if (used > limit * WARN_RATIO) await alert(ctx, "warn", 7, `照片空間快滿了（超過上限 ${Math.round(limit / MB)} MB 的 85%）`);
  return null;
}

/** 刪照片；KV 刪成功才把大小紀錄拿掉（刪失敗的繼續算在內）。紀錄一次刪完：免費方案一次請求的 D1 查詢有限 */
export async function dropImages(env, keys) {
  if (!env.IMAGES || !keys.length) return;
  const results = await Promise.allSettled(keys.map((k) => Promise.all([env.IMAGES.delete(`img:${k}`), env.IMAGES.delete(`img:${k}_p`)])));
  const gone = keys.filter((_, i) => results[i].status === "fulfilled");
  await env.DB.prepare("DELETE FROM image_sizes WHERE image_key IN (SELECT value FROM json_each(?))").bind(JSON.stringify(gone)).run()
    .catch((e) => console.error("照片大小紀錄刪除失敗:", e));
}

/** 排程：把 KV 裡還沒有大小紀錄的舊照片量一量（一次幾張） */
export async function measureImages(env, now) {
  if (!env.IMAGES?.list) return 0;
  const done = await env.DB.prepare("SELECT updated_at FROM kv WHERE key = 'imgscan_done'").first();
  if (done && now - done.updated_at < RESCAN_MS) return 0;
  const { results } = await env.DB.prepare("SELECT image_key FROM image_sizes").all();
  const known = new Set(results.map((r) => r.image_key));
  const todo = new Set();
  let cursor;
  do {
    const page = await env.IMAGES.list({ prefix: "img:", cursor });
    for (const { name } of page.keys) {
      const k = name.slice(4).replace(/_p$/, "");
      if (!known.has(k) && todo.size < MEASURE_PER_RUN) todo.add(k);
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor && todo.size < MEASURE_PER_RUN);
  if (!todo.size) await env.DB.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES ('imgscan_done', '1', ?)").bind(now).run();

  const rows = [];
  for (const k of todo) {
    let bytes = 0;
    for (const name of [`img:${k}`, `img:${k}_p`]) {
      const { value } = await env.IMAGES.getWithMetadata(name, { type: "arrayBuffer" });
      bytes += value?.byteLength ?? 0;
    }
    if (bytes) rows.push(env.DB.prepare("INSERT OR IGNORE INTO image_sizes (image_key, bytes, created_at) VALUES (?, ?, ?)").bind(k, bytes, now));
  }
  if (rows.length) await env.DB.batch(rows);
  return rows.length;
}
