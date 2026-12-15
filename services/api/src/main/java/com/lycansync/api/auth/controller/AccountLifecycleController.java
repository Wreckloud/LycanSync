package com.lycansync.api.auth.controller;

import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AccountLifecycleService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import lombok.RequiredArgsConstructor;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * 服主交接与账号注销接口。
 *
 * @author Wreckloud
 * @since 2026-11-03
 */
@RestController
@RequestMapping("/api/auth/account")
@RequiredArgsConstructor
@Tag(name = "账号交接与注销", description = "服务器终端发起转让，指定成员确认接任及保留历史的账号注销")
public class AccountLifecycleController {
    private final AccountLifecycleService accounts;

    public record CloseRequest(@Schema(description = "填写当前账号的完整昵称以确认注销") @NotNull @Size(min = 1, max = 32) String confirmation) { }

    @GetMapping
    @Operation(summary = "获取当前账号交接与注销条件")
    public ResponseEntity<AccountLifecycleService.Status> status(@AuthenticationPrincipal AuthenticatedUser user) {
        return noStore(accounts.status(user));
    }

    @DeleteMapping("/transfer")
    @Operation(summary = "服主取消或接任者拒绝转让")
    public ResponseEntity<Void> cancel(@AuthenticationPrincipal AuthenticatedUser user) {
        accounts.cancelTransfer(user);
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/transfer/accept")
    @Operation(summary = "指定成员在 24 小时内确认接任", description = "原服主降为普通成员，未使用的账号链接失效")
    public ResponseEntity<AuthUser> accept(@AuthenticationPrincipal AuthenticatedUser user) {
        return noStore(accounts.acceptTransfer(user));
    }

    @PostMapping("/close")
    @Operation(summary = "永久停用当前账号并标记已注销", description = "昵称替换为账号已注销，清空头像和签名，解除 QQ 绑定，保留消息与共同语音历史；服主和群主必须先交接，撤销登录及语音资格")
    public ResponseEntity<Void> close(@AuthenticationPrincipal AuthenticatedUser user, @Valid @RequestBody CloseRequest request) {
        accounts.closeAccount(user, request.confirmation());
        return ResponseEntity.noContent().build();
    }

    private <T> ResponseEntity<T> noStore(T body) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body);
    }
}
