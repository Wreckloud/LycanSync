ALTER TABLE chat_file_delivery
    ADD COLUMN image_width INTEGER,
    ADD COLUMN image_height INTEGER,
    ADD CONSTRAINT chat_delivery_image_size CHECK (
        (image_width IS NULL AND image_height IS NULL)
        OR (image_width IS NOT NULL AND image_height IS NOT NULL AND image_width > 0 AND image_height > 0)
    );
