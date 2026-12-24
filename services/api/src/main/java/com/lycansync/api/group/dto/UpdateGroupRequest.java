package com.lycansync.api.group.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.Size;

/**
 * 编辑群组资料时只提交发生变化的字段。
 *
 * @author Wreckloud
 * @since 2026-12-24
 */
@Schema(description = "群组资料变更，未传或为 null 的字段保持原值")
public record UpdateGroupRequest(
        @Size(max = 32)
        @Schema(description = "群组名称，不能清空") String name,
        @Size(max = 200)
        @Schema(description = "群组描述，空字符串清空") String description,
        @Schema(description = "裁剪后的 PNG/JPEG data URL，空字符串移除头像") String avatar
) {
}
