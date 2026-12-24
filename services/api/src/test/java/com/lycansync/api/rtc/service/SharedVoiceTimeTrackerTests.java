package com.lycansync.api.rtc.service;

import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.group.service.ServerUsageService;
import livekit.LivekitModels.TrackInfo;
import livekit.LivekitModels.TrackSource;
import io.livekit.server.RoomServiceClient;
import livekit.LivekitModels.ParticipantInfo;
import livekit.LivekitModels.ParticipantPermission;
import livekit.LivekitModels.Room;
import okhttp3.ResponseBody;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import retrofit2.Call;
import retrofit2.Response;

import java.io.IOException;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.UUID;

import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * 核对仅确认真实成员，外部失败不伪造无人或增加时长。
 *
 * @author Wreckloud
 * @since 2026-11-02
 */
class SharedVoiceTimeTrackerTests {
    private final RoomServiceClient rooms = mock(RoomServiceClient.class);
    private final GroupMapper groups = mock(GroupMapper.class);
    private final SharedVoiceTimeService time = mock(SharedVoiceTimeService.class);
    private final Instant now = Instant.parse("2026-11-02T00:00:30Z");
    private final ServerUsageService usage = mock(ServerUsageService.class);
    private final SharedVoiceTimeTracker tracker = new SharedVoiceTimeTracker(rooms, groups, time,
            Clock.fixed(now, ZoneOffset.UTC), mock(VoiceSessionService.class), usage);

    @Test
    @SuppressWarnings("unchecked")
    void confirmsOnlyActiveAuthorizedMembersAndKnownGroupRooms() throws IOException {
        UUID key = UUID.randomUUID();
        UUID group = UUID.randomUUID();
        UUID user = UUID.randomUUID();
        String name = GroupRtcRooms.roomName(key);
        Call<List<Room>> roomCall = mock(Call.class);
        Call<List<ParticipantInfo>> memberCall = mock(Call.class);
        when(rooms.listRooms()).thenReturn(roomCall);
        when(roomCall.execute()).thenReturn(Response.success(List.of(Room.newBuilder().setName(name).setSid("RM_test").build())));
        when(groups.findRtcRoomKeys()).thenReturn(List.of(key.toString()));
        when(groups.lockRtcGroup(key)).thenReturn(group.toString());
        when(groups.memberExists(group, user)).thenReturn(true);
        when(rooms.listParticipants(name)).thenReturn(memberCall);
        when(memberCall.execute()).thenReturn(Response.success(List.of(
                ParticipantInfo.newBuilder().setSid("PA_valid").setIdentity("user-" + user).setState(ParticipantInfo.State.ACTIVE)
                        .addTracks(TrackInfo.newBuilder().setSource(TrackSource.SCREEN_SHARE))
                        .addTracks(TrackInfo.newBuilder().setSource(TrackSource.SCREEN_SHARE_AUDIO)).build(),
                ParticipantInfo.newBuilder().setSid("PA_pending").setIdentity("user-" + user + ":" + UUID.randomUUID())
                        .setState(ParticipantInfo.State.ACTIVE).build(),
                ParticipantInfo.newBuilder().setSid("PA_hidden").setIdentity("user-" + user + ":" + UUID.randomUUID())
                        .setPermission(ParticipantPermission.newBuilder().setCanSubscribe(true).setHidden(true))
                        .setState(ParticipantInfo.State.ACTIVE).build(),
                ParticipantInfo.newBuilder().setSid("PA_invalid").setIdentity("test-agent").setState(ParticipantInfo.State.ACTIVE).build(),
                ParticipantInfo.newBuilder().setSid("PA_joining").setIdentity("user-" + user).setState(ParticipantInfo.State.JOINING).build())));
        tracker.confirmConnectedMembers();
        verify(usage).sample(1, 1);
        verify(time).confirmRooms(List.of("RM_test"), now);
        verify(time).confirmRoom("RM_test", List.of(new SharedVoiceTimeService.ConnectedMember("PA_valid", user)), now);
    }

    @Test
    @SuppressWarnings("unchecked")
    void failedLookupDoesNotFreezeAsEmptyAndNextSuccessfulLookupCanRecover() throws IOException {
        Call<List<Room>> call = mock(Call.class);
        when(rooms.listRooms()).thenReturn(call);
        when(call.execute()).thenThrow(new IOException("test only"))
                .thenReturn(Response.success(List.of()));
        tracker.confirmConnectedMembers();
        verifyNoInteractions(time);
        tracker.confirmConnectedMembers();
        verify(time).confirmRooms(List.of(), now);
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    @SuppressWarnings("unchecked")
    void failedRoomKeepsItsLastConfirmationAndOtherRoomsContinue(boolean ioFailure) throws IOException {
        UUID first = UUID.randomUUID();
        UUID second = UUID.randomUUID();
        UUID user = UUID.randomUUID();
        String firstName = GroupRtcRooms.roomName(first);
        String secondName = GroupRtcRooms.roomName(second);
        Call<List<Room>> roomCall = mock(Call.class);
        Call<List<ParticipantInfo>> firstMembers = mock(Call.class);
        Call<List<ParticipantInfo>> secondMembers = mock(Call.class);
        when(rooms.listRooms()).thenReturn(roomCall);
        when(roomCall.execute()).thenReturn(Response.success(List.of(
                Room.newBuilder().setName(firstName).setSid("RM_first").build(),
                Room.newBuilder().setName(secondName).setSid("RM_second").build())));
        when(groups.findRtcRoomKeys()).thenReturn(List.of(first.toString(), second.toString()));
        when(groups.lockRtcGroup(first)).thenReturn(first.toString());
        when(groups.lockRtcGroup(second)).thenReturn(second.toString());
        when(groups.memberExists(second, user)).thenReturn(true);
        when(rooms.listParticipants(firstName)).thenReturn(firstMembers);
        when(rooms.listParticipants(secondName)).thenReturn(secondMembers);
        if (ioFailure) {
            when(firstMembers.execute()).thenThrow(new IOException("test only")).thenReturn(Response.success(List.of()));
        } else {
            Response<List<ParticipantInfo>> unavailable = Response.error(503, mock(ResponseBody.class));
            when(firstMembers.execute()).thenReturn(unavailable, Response.success(List.of()));
        }
        when(secondMembers.execute()).thenReturn(Response.success(List.of(ParticipantInfo.newBuilder()
                .setSid("PA_second").setIdentity("user-" + user).setState(ParticipantInfo.State.ACTIVE).build())));
        var connected = List.of(new SharedVoiceTimeService.ConnectedMember("PA_second", user));

        tracker.confirmConnectedMembers();
        verify(time).confirmRooms(List.of("RM_first", "RM_second"), now);
        verify(time, never()).confirmRoom(eq("RM_first"), anyList(), eq(now));
        verify(time).confirmRoom("RM_second", connected, now);

        tracker.confirmConnectedMembers();
        verify(time).confirmRoom("RM_first", List.of(), now);
        verify(time, times(2)).confirmRoom("RM_second", connected, now);
    }
}
