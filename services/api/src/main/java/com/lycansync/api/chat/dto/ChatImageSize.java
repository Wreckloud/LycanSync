package com.lycansync.api.chat.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.Positive;

/**
 * 上传期间供聊天列表预留空间的图片尺寸。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Schema(description = "待上传图片的像素尺寸，上传完成后以服务端读取的实际尺寸为准")
public record ChatImageSize(
        @Schema(description = "图片宽度") @Positive int width,
        @Schema(description = "图片高度") @Positive int height) {
}
