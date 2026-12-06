-- 花費可以單獨標幣別（跟聊天室的幣別不同時才存，例如台灣聊天室的澳幣花費）；NULL = 用聊天室的幣別
ALTER TABLE expenses ADD COLUMN currency TEXT;
