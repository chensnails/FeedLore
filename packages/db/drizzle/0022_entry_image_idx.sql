-- Telegram 封面图地址到期后，图片代理会按旧地址反查条目换新地址（lib/telegramImage.ts）。
-- 490k 条目上每张过期封面都做一次全表扫描扛不住一屏几十张并发回源，给非空 image 建部分索引。
CREATE INDEX IF NOT EXISTS "entries_image_idx" ON "entries" USING btree ("image") WHERE "image" IS NOT NULL AND "image" <> '';
