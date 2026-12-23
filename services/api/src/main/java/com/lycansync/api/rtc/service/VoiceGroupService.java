package com.lycansync.api.rtc.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.group.service.GroupService;
import com.lycansync.api.rtc.dto.VoiceGroupRequest;
import com.lycansync.api.rtc.dto.VoiceGroupState;
import com.lycansync.api.rtc.dto.VoiceGroupState.Team;
import com.lycansync.api.rtc.exception.RtcServiceUnavailableException;
import io.livekit.server.RoomServiceClient;
import livekit.LivekitModels.ParticipantInfo;
import livekit.LivekitModels.Room;
import lombok.RequiredArgsConstructor;
import org.springframework.context.annotation.Profile;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import retrofit2.Call;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.UUID;
import java.util.stream.Collectors;

/**
 * 群内临时语音分组，复用群行锁串行更新房间元数据。
 *
 * @author Wreckloud
 * @since 2026-12-23
 */
@Service
@Profile({"rtc-local", "rtc-server"})
@RequiredArgsConstructor
public class VoiceGroupService {
    private final GroupMapper groups;
    private final GroupService groupService;
    private final VoiceSessionService sessions;
    private final RoomServiceClient rooms;
    private final ObjectMapper json;

    @Transactional
    public VoiceGroupState change(AuthenticatedUser user, VoiceGroupRequest request) {
        groups.lockOwner(request.groupId());
        UUID key = groupService.lockMemberRoomKey(request.groupId(), user);
        String room = GroupRtcRooms.roomName(key);
        var participants = execute(rooms.listParticipants(room));
        var actor = participants.stream().filter(person -> person.getSid().equals(request.participantSid())
                && person.getState() == ParticipantInfo.State.ACTIVE && SharedVoiceTimeService.mediaAllowed(person)
                && user.id().equals(GroupRtcRooms.userId(person.getIdentity())))
                .findFirst().orElseThrow(() -> conflict("语音连接已变化，请重新加入。"));
        if (sessions.enabled() && (!sessions.current(user).currentDevice()
                || !sessions.authorized(user.id(), key, actor.getIdentity()))) {
            throw conflict("请在当前通话设备操作。");
        }
        var current = read(room);
        var active = participants.stream().map(ParticipantInfo::getIdentity).toList();
        current.membership().keySet().retainAll(active);
        current.groups().removeIf(team -> !current.membership().containsValue(team.id()));
        return publish(room, apply(current, actor.getIdentity(), request));
    }

    static VoiceGroupState apply(VoiceGroupState state, String identity, VoiceGroupRequest request) {
        var teams = state.groups();
        var members = state.membership();
        long id = request.teamId();
        if (id != 0 && teams.stream().noneMatch(team -> team.id() == id)) throw conflict("分组已解散。");
        boolean own = id != 0 && members.getOrDefault(identity, 0L) == id;
        switch (request.action()) {
            case JOIN -> {
                if (id == 0) members.remove(identity);
                else members.put(identity, id);
            }
            case CREATE, EDIT -> {
                boolean create = request.action() == VoiceGroupRequest.Action.CREATE;
                if (create ? id != 0 : !own) throw conflict("请先加入要修改的分组。");
                String name = request.name() == null ? "" : request.name().strip();
                if (name.chars().anyMatch(Character::isISOControl) || request.restricted() == null) {
                    throw conflict("请检查分组名称和可见范围。");
                }
                var taken = teams.stream().filter(team -> team.id() != id).map(Team::name).collect(Collectors.toSet());
                if (name.isEmpty()) {
                    int number = 2;
                    do {
                        name = (number < 10 ? "分组" : "组") + number;
                        number++;
                    } while (taken.contains(name));
                }
                if (name.equals("分组1") || taken.contains(name)) {
                    throw conflict("已经有同名分组。");
                }
                Team next = new Team(create ? state.version() + 1 : id, name, request.restricted());
                if (create) {
                    teams.add(next);
                    members.put(identity, next.id());
                } else teams.replaceAll(team -> team.id() == id ? next : team);
            }
            case DISBAND -> {
                if (!own) throw conflict("只有组内成员可以解散分组。");
                members.values().removeIf(value -> value == id);
            }
        }
        return advance(state);
    }

    // 迟到的离房事件不能删除再次连接的成员或新房间里的同名分组。
    @Transactional
    public void left(UUID roomKey, String room, String roomSid, String identity) {
        if (groups.lockVoiceGroups(roomKey) == null) return;
        var active = execute(rooms.listRooms(List.of(room))).stream()
                .filter(item -> item.getSid().equals(roomSid)).findFirst();
        if (active.isEmpty()) return;
        var state = decode(active.get());
        if (!state.membership().containsKey(identity)) return;
        if (execute(rooms.listParticipants(room)).stream().anyMatch(person -> identity.equals(person.getIdentity()))) return;
        state.membership().remove(identity);
        publish(room, advance(state));
    }

    private static VoiceGroupState advance(VoiceGroupState state) {
        state.groups().removeIf(team -> !state.membership().containsValue(team.id()));
        return new VoiceGroupState(state.version() + 1, state.groups(), state.membership());
    }

    private VoiceGroupState read(String room) {
        return decode(execute(rooms.listRooms(List.of(room))).stream().findFirst()
                .orElseThrow(() -> conflict("语音房间已结束。")));
    }

    private VoiceGroupState decode(Room room) {
        if (room.getMetadata().isBlank()) return new VoiceGroupState(0, new ArrayList<>(), new HashMap<>());
        try {
            return json.readValue(room.getMetadata(), VoiceGroupState.class);
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("无法读取语音分组", exception);
        }
    }

    private VoiceGroupState publish(String room, VoiceGroupState state) {
        try {
            execute(rooms.updateRoomMetadata(room, json.writeValueAsString(state)));
            return state;
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("无法保存语音分组", exception);
        }
    }

    private static <T> T execute(Call<T> call) {
        try {
            var response = call.execute();
            if (response.isSuccessful() && response.body() != null) return response.body();
            throw new RtcServiceUnavailableException("语音分组同步失败，HTTP " + response.code());
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("语音分组同步失败", exception);
        }
    }

    private static AuthException conflict(String message) {
        return new AuthException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST, message);
    }
}
