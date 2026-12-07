-- 每個聊天室的時區（IANA 名稱，例 Australia/Sydney）；NULL = Asia/Taipei，舊聊天室行為不變
ALTER TABLE chat_settings ADD COLUMN timezone TEXT;
