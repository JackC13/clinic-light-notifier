// 記事的共用小工具（聊天指令與 /app 小程式共用）
import { NOTE_CATEGORIES } from "./commands.js";

export const MAX_NOTES_PER_CHAT = 100;
export const catOf = (key) => NOTE_CATEGORIES.find((c) => c.key === key) ?? NOTE_CATEGORIES.at(-1);
export const noteLabel = (n) => `${catOf(n.category).icon} ${catOf(n.category).name}：${n.text}`;
export const noteHist = (action, rows) => rows.map((n) => ({ kind: "note", action, ref_id: n.id, text: noteLabel(n) }));

export async function deleteImages(env, rows) {
  if (!env.IMAGES) return;
  await Promise.allSettled(rows.filter((r) => r.image_key).flatMap((r) =>
    [env.IMAGES.delete(`img:${r.image_key}`), env.IMAGES.delete(`img:${r.image_key}_p`)]));
}
