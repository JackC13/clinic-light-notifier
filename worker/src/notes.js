// 記事的共用小工具（聊天指令與 /app 小程式共用）
import { NOTE_CATEGORIES } from "./commands.js";
import { dropImages } from "./storage.js";

export const MAX_NOTES_PER_CHAT = 100;
export const MAX_REMINDERS_PER_CHAT = 50;
export const MAX_REMIND_AHEAD = 400 * 86400_000;
export const catOf = (key) => NOTE_CATEGORIES.find((c) => c.key === key) ?? NOTE_CATEGORIES.at(-1);
export const noteLabel = (n) => `${catOf(n.category).icon} ${catOf(n.category).name}：${n.text}`;
export const noteHist = (action, rows) => rows.map((n) => ({ kind: "note", action, ref_id: n.id, text: noteLabel(n) }));

export async function deleteImages(env, rows) {
  await dropImages(env, rows.filter((r) => r.image_key).map((r) => r.image_key));
}

// ── 小程式「完成 → 放回」：整筆記事（含附圖、提醒）暫存 24 小時，過期才刪圖 ──
export const NOTE_UNDO_MS = 24 * 60 * 60_000;
export const noteUndoKey = (chatId, id) => `note-undo:${chatId}:${id}`;

/** 排程：清掉過期的復原資料和圖片（一次最多 10 筆，免得超過 subrequest 上限） */
export async function cleanupNoteUndo(env, now) {
  const { results } = await env.DB.prepare("SELECT key, value FROM kv WHERE key LIKE 'note-undo:%' AND updated_at < ? LIMIT 10")
    .bind(now - NOTE_UNDO_MS).all();
  for (const r of results) {
    await deleteImages(env, [JSON.parse(r.value).note]);
    await env.DB.prepare("DELETE FROM kv WHERE key = ?").bind(r.key).run();
  }
}
