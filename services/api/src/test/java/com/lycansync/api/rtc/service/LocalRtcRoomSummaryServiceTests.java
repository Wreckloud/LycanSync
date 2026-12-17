package com.lycansync.api.rtc.service;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.model.GroupRtcRoom;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.group.service.GroupService;
import com.lycansync.api.rtc.dto.RtcRoomSummaryResponse;
import com.lycansync.api.rtc.exception.RtcServiceUnavailableException;
import com.lycansync.api.rtc.mapper.VoiceSessionMapper;
import io.livekit.server.RoomServiceClient;
import livekit.LivekitModels.ParticipantInfo;
import livekit.LivekitModels.ParticipantPermission;
import livekit.LivekitModels.Room;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import retrofit2.Call;
import retrofit2.Response;

import java.io.IOException;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.tuple;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * 本地 RTC 房间摘要服务测试。
 *
 * @author Wreckloud
 * @since 2026-09-04
 */
class LocalRtcRoomSummaryServiceTests {

    private static final UUID GROUP_ID = UUID.fromString("01b08c29-d1e5-4bca-987f-64946541e93b");
    private static final AuthenticatedUser USER = new AuthenticatedUser(
            UUID.fromString("2d983469-4442-44f5-b5a8-f3819f16a611"), "小狼", false);

    private RoomServiceClient roomServiceClient;
    private GroupService groupService;
    private Call<List<ParticipantInfo>> participantCall;
    private Call<List<Room>> roomCall;
    private LocalRtcRoomSummaryService roomSummaryService;
    private VoiceSessionMapper sessions;

    @BeforeEach
    @SuppressWarnings("unchecked")
    void setUp() {
        roomServiceClient = mock(RoomServiceClient.class);
        groupService = mock(GroupService.class);
        when(groupService.memberRoomKey(GROUP_ID, USER)).thenReturn(GROUP_ID);
        participantCall = mock(Call.class);
        roomCall = mock(Call.class);
        sessions = mock(VoiceSessionMapper.class);
        roomSummaryService = new LocalRtcRoomSummaryService(roomServiceClient, groupService, sessions);
        when(roomServiceClient.listParticipants("lycan-sync-group-" + GROUP_ID)).thenReturn(participantCall);
        when(roomServiceClient.listRooms(List.of("lycan-sync-group-" + GROUP_ID))).thenReturn(roomCall);
    }

    @Test
    void shouldVerifyOwnerByIdentityAndCurrentRoomInsteadOfDisplayName() throws IOException {
        UUID ownerId = UUID.randomUUID();
        when(sessions.diagnosticOwnerId(GROUP_ID)).thenReturn(ownerId.toString());
        var member = ParticipantInfo.newBuilder().setIdentity("user-" + USER.id()).setName("服主").build();
        var owner = ParticipantInfo.newBuilder().setIdentity("user-" + ownerId + ":" + UUID.randomUUID())
                .setSid("PA_current").setPermission(ParticipantPermission.newBuilder().setCanSubscribe(true)).build();
        var hidden = owner.toBuilder().setPermission(ParticipantPermission.newBuilder().setHidden(true)).build();
        when(participantCall.execute()).thenReturn(Response.success(List.of(member, owner)))
                .thenReturn(Response.success(List.of(member, hidden)))
                .thenReturn(Response.success(List.of(owner)))
                .thenReturn(Response.success(List.of(member, owner, owner.toBuilder().setSid("PA_previous").build())));
        assertThat(roomSummaryService.diagnosticOwner(GROUP_ID, USER).participantSid()).isEqualTo("PA_current");
        assertThat(roomSummaryService.diagnosticOwner(GROUP_ID, USER).participantSid()).isNull();
        assertThat(roomSummaryService.diagnosticOwner(GROUP_ID, USER).participantSid()).isNull();
        assertThat(roomSummaryService.diagnosticOwner(GROUP_ID, USER).participantSid()).isNull();
    }

    @Test
    void shouldReturnOnlyNamesOrderedByJoinTime() throws IOException {
        List<ParticipantInfo> participants = List.of(
                participant("阿澈", 20), participant(" 小北 ", 10));
        when(participantCall.execute()).thenReturn(Response.success(participants));

        RtcRoomSummaryResponse summary = roomSummaryService.getSummary(GROUP_ID, USER);

        assertThat(summary.participantCount()).isEqualTo(2);
        assertThat(summary.participants()).extracting("displayName").containsExactly("小北", "阿澈");
        assertThat(summary.participants()).extracting("participantIdentity").containsExactly("test-10", "test-20");
    }

    @Test
    @SuppressWarnings("unchecked")
    void shouldTreatDestroyedRoomAsEmpty() throws IOException {
        Response<List<ParticipantInfo>> response = mock(Response.class);
        when(response.code()).thenReturn(404);
        when(participantCall.execute()).thenReturn(response);

        RtcRoomSummaryResponse summary = roomSummaryService.getSummary(GROUP_ID, USER);

        assertThat(summary.participantCount()).isZero();
        assertThat(summary.participants()).isEmpty();
    }

    @Test
    void shouldRejectLiveKitTransportFailure() throws IOException {
        when(participantCall.execute()).thenThrow(new IOException("connection refused"));

        assertThatThrownBy(() -> roomSummaryService.getSummary(GROUP_ID, USER))
                .isInstanceOf(RtcServiceUnavailableException.class)
                .hasMessage("无法连接 LiveKit 房间服务");
    }

    @Test
    void shouldNotQueryLiveKitForMissingGroup() {
        doThrow(new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在"))
                .when(groupService).memberRoomKey(GROUP_ID, USER);
        assertThatThrownBy(() -> roomSummaryService.getSummary(GROUP_ID, USER))
                .isInstanceOf(GroupException.class);
        verifyNoInteractions(participantCall);
    }

    @Test
    void shouldReturnOccupancyForEveryAccessibleGroup() throws IOException {
        when(groupService.findMemberRtcRooms(USER)).thenReturn(List.of(new GroupRtcRoom(GROUP_ID, GROUP_ID)));
        when(roomCall.execute()).thenReturn(Response.success(List.of(Room.newBuilder()
                .setName("lycan-sync-group-" + GROUP_ID)
                .setNumParticipants(2)
                .build())));

        assertThat(roomSummaryService.getOccupancies(USER))
                .extracting("groupId", "participantCount")
                .containsExactly(tuple(GROUP_ID, 2));
    }

    private ParticipantInfo participant(String name, long joinedAtMs) {
        return ParticipantInfo.newBuilder()
                .setIdentity("test-" + joinedAtMs)
                .setName(name)
                .setJoinedAtMs(joinedAtMs)
                .build();
    }
}
