-- 每張照片在 KV 佔多少 bytes（原圖＋預覽圖），用來擋住免費的 1GB 上限
-- 不放在 kv 表：排程每分鐘會用 LIKE 掃那張表，照片多了會吃掉 D1 每天的讀取額度
CREATE TABLE IF NOT EXISTS image_sizes (
  image_key  TEXT PRIMARY KEY,
  bytes      INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
