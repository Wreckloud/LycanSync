package com.lycansync.api.rtc.mapper;

import com.lycansync.api.rtc.dto.RtcRoomOccupancyResponse;
import com.lycansync.api.rtc.model.VoiceSession;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * 账号语音归属和登录会话的数据库核对。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Mapper
public interface VoiceSessionMapper {
    void initialize(@Param("userId") UUID userId);
    VoiceSession lock(@Param("userId") UUID userId);
    VoiceSession find(@Param("userId") UUID userId);
    String diagnosticOwnerId(@Param("groupId") UUID groupId);
    List<VoiceSession> lockRoom(@Param("roomKey") UUID roomKey);
    List<RtcRoomOccupancyResponse> countActive(@Param("roomSids") List<String> roomSids);
    String sessionId(@Param("userId") UUID userId, @Param("hash") String hash, @Param("now") Instant now);
    boolean valid(@Param("call") VoiceSession call, @Param("now") Instant now);
    String deviceName(@Param("sessionId") UUID sessionId);
    void reserve(@Param("userId") UUID userId, @Param("sessionId") UUID sessionId, @Param("groupId") UUID groupId,
                 @Param("roomKey") UUID roomKey, @Param("operationId") UUID operationId, @Param("now") Instant now);
    int stop(@Param("call") VoiceSession call, @Param("now") Instant now);
    int close(@Param("call") VoiceSession call, @Param("now") Instant now);
    int admit(@Param("call") VoiceSession call);
    int grant(@Param("call") VoiceSession call, @Param("participantSid") String participantSid, @Param("now") Instant now);
    int activate(@Param("call") VoiceSession call, @Param("roomSid") String roomSid, @Param("now") Instant now);
    int cancelGrant(@Param("call") VoiceSession call);
    void missingRooms(@Param("rooms") List<String> rooms, @Param("at") Instant at);
    void missingMembers(@Param("roomSid") String roomSid, @Param("members") List<String> members, @Param("at") Instant at);
    void left(@Param("roomSid") String roomSid, @Param("participantSid") String participantSid, @Param("at") Instant at);
    List<VoiceSession> expired(@Param("now") Instant now, @Param("before") Instant before,
                               @Param("after") UUID after, @Param("limit") int limit);
}
