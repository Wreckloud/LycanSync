package com.lycansync.api.rtc.dto;

import io.swagger.v3.oas.annotations.media.Schema;

import java.util.List;
import java.util.Map;

/**
 * 仅存于当前 LiveKit 房间的分组快照，未分配的连接在默认组。
 *
 * @author Wreckloud
 * @since 2026-12-23
 */
public record VoiceGroupState(
        @Schema(description = "房间内递增的分组版本") long version,
        @Schema(description = "临时分组") List<Team> groups,
        @Schema(description = "本次入房身份对应的临时分组 ID") Map<String, Long> membership
) {
    public record Team(long id, String name, boolean restricted) { }
}
