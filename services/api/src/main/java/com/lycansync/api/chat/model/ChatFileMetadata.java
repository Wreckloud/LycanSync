package com.lycansync.api.chat.model;

import org.apache.ibatis.annotations.AutomapConstructor;

import java.util.UUID;

/**
 * 群聊文件下载所需的元数据。
 *
 * @author Wreckloud
 * @since 2026-09-29
 */
public record ChatFileMetadata(UUID id, String fileName, long byteSize, UUID storageId) {
    @AutomapConstructor
    public ChatFileMetadata { }

    public ChatFileMetadata(UUID id, String fileName, long byteSize) {
        this(id, fileName, byteSize, id);
    }
}
