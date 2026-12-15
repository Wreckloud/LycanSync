package com.lycansync.api.rtc.service;

import com.lycansync.api.rtc.mapper.SharedVoiceTimeMapper;
import livekit.LivekitModels.ParticipantInfo;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.dao.DataAccessException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * 只结算经过语音服务器确认的区间，失联空档不延续计时。
 *
 * @author Wreckloud
 * @since 2026-11-02
 */
@Service
@RequiredArgsConstructor
@Slf4j
public class SharedVoiceTimeService {
    private final SharedVoiceTimeMapper mapper;

    public record ConnectedMember(String participantSid, UUID userId) { }

    public long findOwnSeconds(UUID userId) {
        return mapper.findOwnSeconds(userId);
    }

    static boolean mediaAllowed(ParticipantInfo participant) {
        // 旧协议的入房事件可能不含权限；按次身份必须已获准收听。
        return !participant.getPermission().getHidden()
                && (!participant.getIdentity().contains(":") || participant.getPermission().getCanSubscribe());
    }

    public void activated(String roomSid, ParticipantInfo participant, UUID userId, Instant at) {
        // 入房事件先到时仍是隐藏成员；授权先到时则等实际连通事件或定时核对。
        if (participant.getState() != ParticipantInfo.State.ACTIVE || !mediaAllowed(participant)) return;
        try {
            mapper.join(participant.getSid(), roomSid, userId, at);
        } catch (DataAccessException exception) {
            log.warn("语音已连接，计时起点写入失败，等待下一次核对：{}", exception.getClass().getSimpleName());
        }
    }

    @Transactional
    public void joined(String roomSid, String participantSid, UUID userId, Instant at) {
        mapper.join(participantSid, roomSid, userId, at);
    }

    @Transactional
    public void left(String roomSid, String participantSid, UUID authorizedUser, Instant at) {
        // 离房通知可能先于授权回执。仅已开放媒体的连接补一条零时长结束记录，迟到的开始事件不能重开。
        if (authorizedUser != null) mapper.join(participantSid, roomSid, authorizedUser, at);
        mapper.leave(participantSid, roomSid, at);
    }

    @Transactional
    public void roomFinished(String roomSid, Instant at) {
        mapper.finishRoom(roomSid, at);
    }

    @Transactional
    public void confirmRoom(String roomSid, List<ConnectedMember> members, Instant at) {
        for (ConnectedMember member : members) {
            mapper.join(member.participantSid(), roomSid, member.userId(), at);
            mapper.confirm(member.participantSid(), at);
        }
        mapper.pauseMissingParticipants(roomSid, members.stream().map(ConnectedMember::participantSid).toList(), at);
    }

    @Transactional
    public void confirmRooms(List<String> roomSids, Instant at) {
        mapper.pauseMissingRooms(roomSids, at);
    }
}
