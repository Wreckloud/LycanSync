package com.lycansync.api.chat.dto;

import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import io.swagger.v3.oas.annotations.media.Schema;

import java.util.Arrays;
import java.util.List;
import java.util.UUID;

/**
 * 群聊新消息提醒所需的游标与计数。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
@JsonInclude(JsonInclude.Include.NON_NULL)
@Schema(description = "旧版返回增量，多端返回本人未读快照。游标只能原样回传")
public record ChatGroupActivityResponse(UUID groupId, long cursor,
                                        @Schema(description = "旧版消息增量") Long newMessages,
                                        @Schema(description = "当次入群标识") UUID membershipId,
                                        @Schema(description = "未读总数，游标未变时省略") Long unreadCount,
                                        @Schema(description = "最新一条未读的交付序号") Long lastUnreadSequence,
                                        @JsonIgnore String unreadIds) {
    @JsonProperty("unreadMessageIds")
    @Schema(description = "按交付先后排列的前 30 条未读消息 ID")
    public List<UUID> unreadMessageIds() {
        if (unreadCount == null) return null;
        return unreadIds == null ? List.of() : Arrays.stream(unreadIds.split(",")).map(UUID::fromString).toList();
    }
}
