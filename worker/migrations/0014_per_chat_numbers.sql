-- 每個聊天室自己的顯示編號 num：記事、花費、提醒、追蹤各自從 1 開始
-- （id 還是全域的 AUTOINCREMENT，只用在內部與按鈕；使用者看到、輸入的都是 num）
-- 舊資料依 id 順序在每個聊天室內補號；新資料由程式用 MAX(num)+1 寫入，撞到唯一索引就重試
ALTER TABLE notes ADD COLUMN num INTEGER;
UPDATE notes SET num = (SELECT COUNT(*) FROM notes n2 WHERE n2.chat_id = notes.chat_id AND n2.id <= notes.id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_notes_num ON notes (chat_id, num);

ALTER TABLE expenses ADD COLUMN num INTEGER;
UPDATE expenses SET num = (SELECT COUNT(*) FROM expenses n2 WHERE n2.chat_id = expenses.chat_id AND n2.id <= expenses.id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_expenses_num ON expenses (chat_id, num);

ALTER TABLE reminders ADD COLUMN num INTEGER;
UPDATE reminders SET num = (SELECT COUNT(*) FROM reminders n2 WHERE n2.chat_id = reminders.chat_id AND n2.id <= reminders.id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reminders_num ON reminders (chat_id, num);

ALTER TABLE trackings ADD COLUMN num INTEGER;
UPDATE trackings SET num = (SELECT COUNT(*) FROM trackings n2 WHERE n2.chat_id = trackings.chat_id AND n2.id <= trackings.id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_trackings_num ON trackings (chat_id, num);
