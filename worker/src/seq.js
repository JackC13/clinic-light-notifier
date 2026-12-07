// 每個聊天室自己的顯示編號（num）：記事、花費、提醒、追蹤各自從 1 開始
// id 是全域的 AUTOINCREMENT（內部與按鈕用）；使用者看到、輸入的都是 num

const TABLES = new Set(["notes", "expenses", "reminders", "trackings"]);

/**
 * 新增一列並配上這個聊天室的下一個編號（MAX(num)+1，寫在同一個 INSERT 裡）。
 * 同時有好幾個事件撞到同一個編號時，唯一索引會擋下來，這裡重試。
 * @param {Record<string, unknown>} values 欄位 → 值（不含 chat_id、num）
 * @returns {{ id: number, num: number }}
 */
export async function insertNumbered(db, table, chatId, values) {
  if (!TABLES.has(table)) throw new Error(`insertNumbered: ${table}`);
  const cols = Object.keys(values);
  const sql = `INSERT INTO ${table} (chat_id, num, ${cols.join(", ")})
     SELECT ?, COALESCE(MAX(num), 0) + 1, ${cols.map(() => "?").join(", ")} FROM ${table} WHERE chat_id = ?`;
  for (let i = 0; ; i++) {
    try {
      const r = await db.prepare(sql).bind(chatId, ...cols.map((c) => values[c]), chatId).run();
      const id = r.meta.last_row_id;
      const row = await db.prepare(`SELECT num FROM ${table} WHERE id = ?`).bind(id).first();
      return { id, num: row.num };
    } catch (e) {
      if (!/UNIQUE/i.test(String(e.message)) || i >= 7) throw e;
    }
  }
}

/** 使用者輸入的編號 → 查詢條件；內部（按鈕）給的是 { id } */
export const refWhere = (ref) => (ref.id != null ? ["id = ?", ref.id] : ["num = ?", ref.num]);
