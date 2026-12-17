package com.lycansync.api.rtc.controller;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.rtc.dto.LocalRtcTokenRequest;
import com.lycansync.api.rtc.dto.RtcRoomOccupancyResponse;
import com.lycansync.api.rtc.dto.RtcRoomSummaryResponse;
import com.lycansync.api.rtc.dto.RtcTokenResponse;
import com.lycansync.api.rtc.service.LocalRtcRoomSummaryService;
import com.lycansync.api.rtc.service.LocalRtcTokenService;
import com.lycansync.api.rtc.service.SharedVoiceTimeService;
import com.lycansync.api.rtc.dto.VoiceTimeResponse;
import com.lycansync.api.rtc.dto.VoiceSessionRequest;
import com.lycansync.api.rtc.dto.VoiceSessionResponse;
import com.lycansync.api.rtc.dto.VoiceDiagnosticOwnerResponse;
import com.lycansync.api.rtc.service.VoiceSessionService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.headers.Header;
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.responses.ApiResponses;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import org.springframework.context.annotation.Profile;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.UUID;

/**
 * 群组 RTC 接口，在本机调试或独立服务器媒体环境启用。
 *
 * @author Wreckloud
 * @since 2026-09-03
 */
@RestController
// 本机与独立服务器共用凭证及房间摘要接口，连接配置分别启用。
@Profile({"rtc-local", "rtc-server"})
@RequiredArgsConstructor
@Validated
@RequestMapping("/api/rtc")
@Tag(name = "群组 RTC", description = "rtc-local 或 rtc-server 模式启用，需要已登录账号")
public class LocalRtcController {

    private final LocalRtcTokenService localRtcTokenService;
    private final LocalRtcRoomSummaryService localRtcRoomSummaryService;
    private final SharedVoiceTimeService sharedVoiceTimeService;
    private final VoiceSessionService voiceSessions;

    @GetMapping("/voice-session")
    @Operation(summary = "查看本账号的语音归属，不申请入房")
    public ResponseEntity<VoiceSessionResponse> voiceSession(@AuthenticationPrincipal AuthenticatedUser user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(voiceSessions.current(user));
    }

    @PostMapping("/voice-session/activate")
    @Operation(summary = "核实本次连接，允许该连接使用媒体")
    public ResponseEntity<Void> activate(@Valid @RequestBody VoiceSessionRequest request,
                                         @AuthenticationPrincipal AuthenticatedUser user) {
        voiceSessions.activate(user, request);
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/voice-session/leave")
    @Operation(summary = "离开或取消本次语音，保留登录与聊天")
    public ResponseEntity<Void> leave(@Valid @RequestBody VoiceSessionRequest request,
                                      @AuthenticationPrincipal AuthenticatedUser user) {
        voiceSessions.leave(user, request.operationId());
        return ResponseEntity.noContent().build();
    }

    @GetMapping("/voice-time")
    @Operation(summary = "查询自己的累计语音时长", description = "仅统计服务器确认过的连接区间，多设备重叠时间不重复计算")
    public ResponseEntity<VoiceTimeResponse> getVoiceTime(@AuthenticationPrincipal AuthenticatedUser user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(new VoiceTimeResponse(sharedVoiceTimeService.findOwnSeconds(user.id())));
    }

    @PostMapping(value = "/token", consumes = MediaType.APPLICATION_JSON_VALUE)
    @Operation(summary = "签发群组语音凭证", description = "仅当前群成员可进入语音房间")
    @ApiResponses({
            @ApiResponse(responseCode = "200", description = "凭证签发成功，不代表媒体连接成功",
                    headers = @Header(name = "Server-Timing", description = "auth 为会话验证耗时，rtc 为成员校验与凭证签发耗时（毫秒）",
                            schema = @Schema(type = "string", example = "auth;dur=3, rtc;dur=12"))),
            @ApiResponse(responseCode = "400", description = "请求参数无效",
                    content = @Content(mediaType = "application/problem+json",
                            schema = @Schema(implementation = ProblemDetail.class))),
            @ApiResponse(responseCode = "404", description = "业务房间不存在")
    })
    public ResponseEntity<RtcTokenResponse> issueToken(@Valid @RequestBody LocalRtcTokenRequest request,
                                                      @AuthenticationPrincipal AuthenticatedUser user,
                                                      HttpServletResponse response) {
        // 凭证不能被缓存后重复分发，每次申请都交由 Service 签发。
        long startedAt = System.nanoTime();
        try {
            return ResponseEntity.ok()
                    .cacheControl(CacheControl.noStore())
                    .body(voiceSessions.enabled() ? voiceSessions.join(user, request)
                            : localRtcTokenService.issueToken(request.groupId(), user));
        } finally {
            response.addHeader("Server-Timing", "rtc;dur=" + (System.nanoTime() - startedAt) / 1_000_000);
        }
    }

    @GetMapping("/diagnostic-owner")
    @Operation(summary = "核实同房服主的诊断接收连接", description = "仅核对当前语音身份，不接收或存储诊断内容")
    public ResponseEntity<VoiceDiagnosticOwnerResponse> diagnosticOwner(
            @RequestParam @Parameter(description = "当前语音群组 UUID") UUID groupId,
            @AuthenticationPrincipal AuthenticatedUser user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(localRtcRoomSummaryService.diagnosticOwner(groupId, user));
    }

    @GetMapping("/room-summary")
    @Operation(summary = "查询群组语音成员摘要",
            description = "仅当前群成员可查看人数、参与者身份和昵称，不返回媒体状态")
    @ApiResponses({
            @ApiResponse(responseCode = "200", description = "摘要查询成功；LiveKit 尚未创建房间时返回空摘要"),
            @ApiResponse(responseCode = "400", description = "群组标识格式不正确"),
            @ApiResponse(responseCode = "404", description = "业务房间不存在"),
            @ApiResponse(responseCode = "503", description = "LiveKit 服务暂时不可用")
    })
    public ResponseEntity<RtcRoomSummaryResponse> getRoomSummary(
            @RequestParam
            @Parameter(description = "持久化群组 UUID")
            UUID groupId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(localRtcRoomSummaryService.getSummary(groupId, user));
    }

    @GetMapping("/room-occupancies")
    @Operation(summary = "批量查询群组语音人数",
            description = "返回当前账号可访问的全部群组语音人数，不返回参与者资料")
    @ApiResponses({
            @ApiResponse(responseCode = "200", description = "批量查询成功；未创建的房间人数为零"),
            @ApiResponse(responseCode = "503", description = "LiveKit 服务暂时不可用")
    })
    public ResponseEntity<List<RtcRoomOccupancyResponse>> getRoomOccupancies(
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(localRtcRoomSummaryService.getOccupancies(user));
    }
}
