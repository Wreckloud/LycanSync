package com.lycansync.api.presence.controller;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.diagnostics.service.DiagnosticReportRequests;
import com.lycansync.api.presence.dto.DeviceHeartbeatRequest;
import com.lycansync.api.presence.dto.OwnPresenceResponse;
import com.lycansync.api.presence.dto.PresenceHeartbeatRequest;
import com.lycansync.api.presence.dto.PresencePrivacyRequest;
import com.lycansync.api.presence.service.PresenceService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import org.springframework.http.CacheControl;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * 用户在线状态接口。
 *
 * @author Wreckloud
 * @since 2026-09-20
 */
@RestController
@RequestMapping("/api/presence")
@RequiredArgsConstructor
@Validated
@Tag(name = "在线状态", description = "客户端心跳上报与查询")
public class PresenceController {

    private final PresenceService presenceService;

    private final DiagnosticReportRequests diagnosticRequests;

    @PostMapping(value = "/heartbeat", consumes = MediaType.APPLICATION_JSON_VALUE)
    @Operation(summary = "单设备在线状态心跳", description = "仅供未启用多设备的服务器使用")
    public ResponseEntity<Boolean> heartbeat(@AuthenticationPrincipal AuthenticatedUser user,
                                          @Valid @RequestBody PresenceHeartbeatRequest request,
                                          @RequestParam(defaultValue = "false") boolean acceptDiagnosticRequest) {
        presenceService.heartbeat(user, request);
        if (acceptDiagnosticRequest && diagnosticRequests.claim(user.id())) {
            return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(true);
        }
        return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
    }

    @GetMapping("/state")
    @Operation(summary = "读取本人的在线状态和展示设置", description = "读取不会将设备标记在线")
    public ResponseEntity<OwnPresenceResponse> state(@AuthenticationPrincipal AuthenticatedUser user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(presenceService.state(user));
    }

    @PostMapping(value = "/device", consumes = MediaType.APPLICATION_JSON_VALUE)
    @Operation(summary = "上报本设备状态", description = "只更新本会话的在线和活动状态，返回账号汇总")
    public ResponseEntity<OwnPresenceResponse> device(@AuthenticationPrincipal AuthenticatedUser user,
                                                       @Valid @RequestBody DeviceHeartbeatRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(presenceService.deviceHeartbeat(user, request));
    }

    @PostMapping(value = "/privacy", consumes = MediaType.APPLICATION_JSON_VALUE)
    @Operation(summary = "修改账号展示设置", description = "所有设备共用，版本过期时返回冲突")
    public ResponseEntity<OwnPresenceResponse> privacy(@AuthenticationPrincipal AuthenticatedUser user,
                                                        @Valid @RequestBody PresencePrivacyRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(presenceService.updatePrivacy(user, request));
    }
}
