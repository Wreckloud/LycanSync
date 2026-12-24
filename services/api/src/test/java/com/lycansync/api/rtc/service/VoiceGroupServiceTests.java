package com.lycansync.api.rtc.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.group.service.GroupService;
import com.lycansync.api.rtc.dto.VoiceGroupRequest;
import com.lycansync.api.rtc.dto.VoiceGroupState;
import io.livekit.server.RoomServiceClient;
import livekit.LivekitModels.ParticipantInfo;
import livekit.LivekitModels.Room;
import org.junit.jupiter.api.Test;
import retrofit2.Call;
import retrofit2.Response;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.UUID;

import static com.lycansync.api.rtc.dto.VoiceGroupRequest.Action.*;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

/**
 * 校验房间临时分组的归属与生命周期。
 *
 * @author Wreckloud
 * @since 2026-12-23
 */
class VoiceGroupServiceTests {
    private VoiceGroupState state = new VoiceGroupState(0, new ArrayList<>(), new HashMap<>());

    private void change(String who, VoiceGroupRequest.Action action, long team, String name) {
        state = VoiceGroupService.apply(state, who, new VoiceGroupRequest(
                UUID.randomUUID(), "PA_" + who, action, team, name, true));
    }

    @Test
    void blankNamesUseTheFirstAvailableNumber() {
        assertThatThrownBy(() -> change("a", CREATE, 0, "分组1")).isInstanceOf(AuthException.class);
        change("a", CREATE, 0, "分组3");
        change("b", CREATE, 0, "  ");
        change("c", CREATE, 0, null);
        assertThat(state.groups()).extracting(VoiceGroupState.Team::name).containsExactly("分组3", "分组2", "分组4");
        change("b", JOIN, 0, null);
        change("c", EDIT, 3, "");
        assertThat(state.groups()).extracting(VoiceGroupState.Team::name).containsExactly("分组3", "分组2");
    }

    @Test
    void autoNamesStayShortForTenGroups() {
        for (int i = 1; i <= 9; i++) change("p" + i, CREATE, 0, null);
        assertThat(state.groups().get(8).name()).isEqualTo("组10");
    }

    @Test
    void membersManageTheirOwnTeamAndDisbandTogether() throws Exception {
        change("a", CREATE, 0, "怪猎");
        var json = new ObjectMapper();
        state = json.readValue(json.writeValueAsBytes(state), VoiceGroupState.class);
        assertThatThrownBy(() -> change("b", DISBAND, 1, null)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> change("b", CREATE, 0, "怪猎 ")).isInstanceOf(AuthException.class);
        change("b", JOIN, 1, null);
        change("b", EDIT, 1, "打牌");
        assertThat(state.groups()).containsExactly(new VoiceGroupState.Team(1, "打牌", true));
        change("b", DISBAND, 1, null);
        assertThat(state.groups()).isEmpty();
        assertThat(state.membership()).isEmpty();
        assertThat(state.version()).isEqualTo(4);
    }

    @Test
    @SuppressWarnings("unchecked")
    void verifiesLiveConnectionAndIgnoresStaleLeaveEvents() throws Exception {
        var groups = mock(GroupMapper.class);
        var access = mock(GroupService.class);
        var rooms = mock(RoomServiceClient.class);
        var json = new ObjectMapper();
        var service = new VoiceGroupService(groups, access, mock(VoiceSessionService.class), rooms, json);
        var user = new AuthenticatedUser(UUID.randomUUID(), "A", false);
        UUID key = UUID.randomUUID(), groupId = UUID.randomUUID();
        String name = GroupRtcRooms.roomName(key), identity = "user-" + user.id();
        when(access.lockMemberRoomKey(groupId, user)).thenReturn(key);
        when(groups.lockVoiceGroups(key)).thenReturn(groupId.toString());
        Call<List<ParticipantInfo>> people = mock(Call.class);
        Call<List<Room>> list = mock(Call.class);
        Call<Room> publish = mock(Call.class);
        when(rooms.listParticipants(name)).thenReturn(people);
        when(rooms.listRooms(List.of(name))).thenReturn(list);
        when(rooms.updateRoomMetadata(eq(name), anyString())).thenReturn(publish);
        var participant = ParticipantInfo.newBuilder().setIdentity(identity).setSid("PA_new")
                .setState(ParticipantInfo.State.ACTIVE).build();
        var room = Room.newBuilder().setSid("RM_now").setName(name).build();
        when(people.execute()).thenReturn(Response.success(List.of(participant)));
        when(list.execute()).thenReturn(Response.success(List.of(room)));
        when(publish.execute()).thenReturn(Response.success(room));

        assertThatThrownBy(() -> service.change(user, new VoiceGroupRequest(groupId, "PA_old", CREATE, 0L, "A", true)))
                .isInstanceOf(AuthException.class);
        verifyNoInteractions(publish);
        var created = service.change(user, new VoiceGroupRequest(groupId, "PA_new", CREATE, 0L, "A", true));
        assertThat(created.membership()).containsOnly(entry(identity, 1L));
        var updated = room.toBuilder().setMetadata(json.writeValueAsString(created)).build();
        when(list.execute()).thenReturn(Response.success(List.of(updated)));
        service.left(key, name, "RM_old", identity);
        service.left(key, name, "RM_now", identity);
        verify(publish).execute();
        when(people.execute()).thenReturn(Response.success(List.of()));
        service.left(key, name, "RM_now", identity);
        verify(rooms).updateRoomMetadata(name, json.writeValueAsString(
                new VoiceGroupState(2L, List.of(), new HashMap<>())));
        verify(publish, times(2)).execute();
    }

    @Test
    void movingRemovesEmptyTeamAndDoesNotReuseItsId() {
        change("a", CREATE, 0, "一");
        change("b", CREATE, 0, "二");
        change("a", JOIN, 2, null);
        assertThat(state.groups()).hasSize(1);
        change("a", JOIN, 0, null);
        assertThat(state.membership()).containsOnly(entry("b", 2L));
        change("b", JOIN, 0, null);
        change("a", CREATE, 0, "一");
        assertThat(state.groups().get(0).id()).isGreaterThan(2);
        assertThatThrownBy(() -> change("b", JOIN, 1, null)).isInstanceOf(AuthException.class);
    }
}
