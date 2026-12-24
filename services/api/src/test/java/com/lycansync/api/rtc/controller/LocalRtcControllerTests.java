package com.lycansync.api.rtc.controller;

import com.lycansync.api.auth.config.AuthConfiguration;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.rtc.dto.RtcParticipantSummaryResponse;
import com.lycansync.api.rtc.dto.RtcRoomOccupancyResponse;
import com.lycansync.api.rtc.dto.RtcRoomSummaryResponse;
import com.lycansync.api.rtc.dto.RtcTokenResponse;
import com.lycansync.api.rtc.dto.VoiceGroupRequest;
import com.lycansync.api.rtc.dto.VoiceGroupState;
import com.lycansync.api.rtc.exception.RtcServiceUnavailableException;
import com.lycansync.api.rtc.service.LocalRtcRoomSummaryService;
import com.lycansync.api.rtc.service.LocalRtcTokenService;
import com.lycansync.api.rtc.service.SharedVoiceTimeService;
import com.lycansync.api.rtc.service.VoiceGroupService;
import com.lycansync.api.rtc.service.VoiceSessionService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.WebMvcTest;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.hamcrest.Matchers.contains;
import static org.hamcrest.Matchers.matchesPattern;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 本地 RTC 凭证接口测试。
 *
 * @author Wreckloud
 * @since 2026-09-03
 */
@WebMvcTest(LocalRtcController.class)
@ActiveProfiles("rtc-local")
@Import(AuthConfiguration.class)
class LocalRtcControllerTests {

    private static final String SESSION_TOKEN = "test-session-token";
    private static final String AUTHORIZATION = "Bearer " + SESSION_TOKEN;
    private static final UUID GROUP_ID = UUID.fromString("01b08c29-d1e5-4bca-987f-64946541e93b");
    private static final AuthenticatedUser AUTHENTICATED_USER =
            new AuthenticatedUser(UUID.fromString("2d983469-4442-44f5-b5a8-f3819f16a611"), "小狼", false);

    @Autowired
    private MockMvc mockMvc;

    @MockitoBean
    private LocalRtcTokenService localRtcTokenService;

    @MockitoBean
    private LocalRtcRoomSummaryService localRtcRoomSummaryService;

    @MockitoBean
    private AuthService authService;

    @MockitoBean
    private SharedVoiceTimeService sharedVoiceTimeService;

    @MockitoBean
    private VoiceSessionService voiceSessions;

    @MockitoBean
    private VoiceGroupService voiceGroups;

    @Test
    void changeVoiceGroupRequiresSessionAndUsesAuthenticatedCaller() throws Exception {
        VoiceGroupRequest request = new VoiceGroupRequest(GROUP_ID, "PA_test", VoiceGroupRequest.Action.JOIN, 0L, null, null);
        when(voiceGroups.change(AUTHENTICATED_USER, request)).thenReturn(new VoiceGroupState(2, List.of(), Map.of()));
        String body = """
                {"groupId":"%s","participantSid":"PA_test","action":"JOIN","teamId":0}
                """.formatted(GROUP_ID);
        mockMvc.perform(post("/api/rtc/voice-groups").contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isUnauthorized());
        mockMvc.perform(post("/api/rtc/voice-groups").header(HttpHeaders.AUTHORIZATION, AUTHORIZATION)
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isOk()).andExpect(jsonPath("$.version").value(2));
    }

    @Test
    void ownVoiceTimeUsesAuthenticatedIdentityAndDoesNotCache() throws Exception {
        when(sharedVoiceTimeService.findOwnSeconds(AUTHENTICATED_USER.id())).thenReturn(460800L);
        mockMvc.perform(get("/api/rtc/voice-time").header(HttpHeaders.AUTHORIZATION, AUTHORIZATION))
                .andExpect(status().isOk()).andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andExpect(header().doesNotExist("Server-Timing"))
                .andExpect(jsonPath("$.seconds").value(460800));
        mockMvc.perform(get("/api/rtc/voice-time")).andExpect(status().isUnauthorized());
    }

    @BeforeEach
    void authenticateRequest() {
        when(authService.authenticate(SESSION_TOKEN)).thenReturn(AUTHENTICATED_USER);
    }

    @Test
    void shouldReturnTokenWithoutCaching() throws Exception {
        when(localRtcTokenService.issueToken(GROUP_ID, AUTHENTICATED_USER)).thenReturn(new RtcTokenResponse(
                "ws://127.0.0.1:7880", "lycan-sync-group-" + GROUP_ID, "user-" + AUTHENTICATED_USER.id(),
                "test-token", Instant.parse("2026-09-03T07:10:00Z")));

        mockMvc.perform(post("/api/rtc/token")
                        .header(HttpHeaders.AUTHORIZATION, AUTHORIZATION)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"groupId\":\"" + GROUP_ID + "\"}"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(header().stringValues("Server-Timing",
                        contains(matchesPattern("auth;dur=\\d+"), matchesPattern("rtc;dur=\\d+"))))
                .andExpect(jsonPath("$.serverUrl").value("ws://127.0.0.1:7880"))
                .andExpect(jsonPath("$.roomName").value("lycan-sync-group-" + GROUP_ID))
                .andExpect(jsonPath("$.participantIdentity").value("user-" + AUTHENTICATED_USER.id()))
                .andExpect(jsonPath("$.token").value("test-token"))
                .andExpect(jsonPath("$.expiresAt").value("2026-09-03T07:10:00Z"))
                .andExpect(jsonPath("$.apiSecret").doesNotExist());
    }

    @ParameterizedTest
    @ValueSource(strings = {"{}", "{\"groupId\":\"INVALID GROUP\"}"})
    void shouldRejectMissingOrInvalidGroup(String requestBody) throws Exception {
        mockMvc.perform(post("/api/rtc/token")
                        .header(HttpHeaders.AUTHORIZATION, AUTHORIZATION)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(requestBody))
                .andExpect(status().isBadRequest())
                .andExpect(content().contentTypeCompatibleWith("application/problem+json"))
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));

        verifyNoInteractions(localRtcTokenService);
    }
    @ParameterizedTest
    @ValueSource(strings = {"", "{"})
    void shouldRejectMissingOrMalformedJson(String requestBody) throws Exception {
        mockMvc.perform(post("/api/rtc/token")
                        .header(HttpHeaders.AUTHORIZATION, AUTHORIZATION)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(requestBody))
                .andExpect(status().isBadRequest())
                .andExpect(content().contentTypeCompatibleWith("application/problem+json"))
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));

        verifyNoInteractions(localRtcTokenService);
    }

    @Test
    void shouldReturnOnlyParticipantCountAndNamesWithoutCaching() throws Exception {
        when(localRtcRoomSummaryService.getSummary(GROUP_ID, AUTHENTICATED_USER))
                .thenReturn(new RtcRoomSummaryResponse(2, List.of(
                        new RtcParticipantSummaryResponse("user-a", "小北"),
                        new RtcParticipantSummaryResponse("user-b", "阿澈"))));

        mockMvc.perform(get("/api/rtc/room-summary")
                        .header(HttpHeaders.AUTHORIZATION, AUTHORIZATION)
                        .queryParam("groupId", GROUP_ID.toString()))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.participantCount").value(2))
                .andExpect(jsonPath("$.participants[0].participantIdentity").value("user-a"))
                .andExpect(jsonPath("$.participants[0].displayName").value("小北"))
                .andExpect(jsonPath("$.participants[1].displayName").value("阿澈"))
                .andExpect(jsonPath("$.isSpeaking").doesNotExist())
                .andExpect(jsonPath("$.screenShares").doesNotExist());
    }

    @Test
    void shouldRejectInvalidSummaryGroupId() throws Exception {
        mockMvc.perform(get("/api/rtc/room-summary")
                        .header(HttpHeaders.AUTHORIZATION, AUTHORIZATION)
                        .queryParam("groupId", "INVALID GROUP"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));

        verifyNoInteractions(localRtcRoomSummaryService);
    }

    @Test
    void shouldReturnAllAccessibleRoomOccupanciesWithoutCaching() throws Exception {
        when(localRtcRoomSummaryService.getOccupancies(AUTHENTICATED_USER))
                .thenReturn(List.of(new RtcRoomOccupancyResponse(GROUP_ID, 2)));

        mockMvc.perform(get("/api/rtc/room-occupancies")
                        .header(HttpHeaders.AUTHORIZATION, AUTHORIZATION))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$[0].groupId").value(GROUP_ID.toString()))
                .andExpect(jsonPath("$[0].participantCount").value(2));
    }

    @Test
    void shouldReturnServiceUnavailableWhenLiveKitCannotBeQueried() throws Exception {
        when(localRtcRoomSummaryService.getSummary(GROUP_ID, AUTHENTICATED_USER))
                .thenThrow(new RtcServiceUnavailableException("无法连接 LiveKit 房间服务"));

        mockMvc.perform(get("/api/rtc/room-summary")
                        .header(HttpHeaders.AUTHORIZATION, AUTHORIZATION)
                        .queryParam("groupId", GROUP_ID.toString()))
                .andExpect(status().isServiceUnavailable())
                .andExpect(content().contentTypeCompatibleWith("application/problem+json"))
                .andExpect(jsonPath("$.code").value("RTC_SERVICE_UNAVAILABLE"));
    }

    @Test
    void shouldDescribeUnknownBusinessRoomAsRtcNotFound() throws Exception {
        when(localRtcRoomSummaryService.getSummary(GROUP_ID, AUTHENTICATED_USER))
                .thenThrow(new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在"));

        mockMvc.perform(get("/api/rtc/room-summary")
                        .header(HttpHeaders.AUTHORIZATION, AUTHORIZATION)
                        .queryParam("groupId", GROUP_ID.toString()))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("GROUP_NOT_FOUND"));
    }
}
