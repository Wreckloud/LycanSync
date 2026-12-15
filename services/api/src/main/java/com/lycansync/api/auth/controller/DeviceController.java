package com.lycansync.api.auth.controller;

import com.lycansync.api.auth.dto.LoginResponse;
import com.lycansync.api.auth.mapper.DeviceMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.DeviceService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.security.SecurityRequirements;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;
import lombok.RequiredArgsConstructor;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.UUID;

/**
 * 本人登录设备管理与配对接口。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@RestController
@RequestMapping("/api/auth/devices")
@RequiredArgsConstructor
@Tag(name = "登录设备", description = "短码仅用于核对，只有原申请设备可取得本次登录")
public class DeviceController {
    private final DeviceService devices;

    public record DeviceId(@Schema(description = "要退出的其他设备会话") @NotNull UUID id) { }
    public record Start(@Schema(description = "用于核对的设备名称") @NotBlank @Size(max = 40) String deviceName) { }
    public record Code(@Schema(description = "新设备显示的 8 位配对码") @NotNull @Pattern(regexp = "[0-9]{8}") String code) { }
    public record Approval(@Schema(description = "核对时返回的申请 ID") @NotNull UUID id,
                           @Schema(description = "服主确认时必须提供恢复密码") @Size(max = 128) String password) { }
    public record Proof(@Schema(description = "申请端私有的一次性凭据")
                        @NotNull @Pattern(regexp = "[A-Za-z0-9_-]{43}") String proof) { }

    @GetMapping
    @Operation(summary = "查看本人的有效登录设备")
    public ResponseEntity<List<DeviceMapper.Device>> list(@AuthenticationPrincipal AuthenticatedUser user) {
        return noStore(devices.list(user));
    }

    @PostMapping("/remove")
    @Operation(summary = "退出指定的其他设备")
    public ResponseEntity<Void> remove(@AuthenticationPrincipal AuthenticatedUser user, @Valid @RequestBody DeviceId request) {
        devices.revoke(user, request.id());
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/remove-others")
    @Operation(summary = "保留当前登录，退出所有其他设备")
    public ResponseEntity<Void> removeOthers(@AuthenticationPrincipal AuthenticatedUser user) {
        devices.revoke(user, null);
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/start")
    @SecurityRequirements
    @Operation(summary = "在新设备申请三分钟有效的配对码")
    public ResponseEntity<DeviceService.Request> start(@Valid @RequestBody Start request) {
        return noStore(devices.start(request.deviceName()));
    }

    @PostMapping("/preview")
    @Operation(summary = "核对本次登录的服务器、账号、新设备与核对码")
    public ResponseEntity<DeviceService.Preview> preview(@AuthenticationPrincipal AuthenticatedUser user, @Valid @RequestBody Code request) {
        return noStore(devices.preview(user, request.code()));
    }

    @PostMapping("/approve")
    @Operation(summary = "确认允许新设备登录，服主必须同时验证恢复密码")
    public ResponseEntity<Void> approve(@AuthenticationPrincipal AuthenticatedUser user, @Valid @RequestBody Approval request) {
        devices.approve(user, request.id(), request.password());
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/exchange")
    @SecurityRequirements
    @Operation(summary = "原申请设备领取已确认的登录，同一次重试只返回仍有效的原会话")
    public ResponseEntity<LoginResponse> exchange(@Valid @RequestBody Proof request) {
        return noStore(devices.exchange(request.proof()));
    }

    @PostMapping("/cancel")
    @SecurityRequirements
    @Operation(summary = "原申请设备取消尚未领取的配对")
    public ResponseEntity<Void> cancel(@Valid @RequestBody Proof request) {
        devices.cancel(request.proof());
        return ResponseEntity.noContent().build();
    }

    private static <T> ResponseEntity<T> noStore(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
