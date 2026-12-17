-- 故障摘要独立限频，客户端在退出时未收到确认可用原编号补交。
ALTER TABLE diagnostic_report ADD COLUMN share_failure_id UUID;
