package com.lycansync.api.group.controller;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.group.dto.ServerManagement;
import com.lycansync.api.group.service.ServerManagementService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import lombok.RequiredArgsConstructor;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.UUID;

/**
 * 全服群组、成员与建群权限入口。
 * @author Wreckloud
 * @since 2026-12-06
 */
@RestController
@RequestMapping("/api/auth/server-management")
@RequiredArgsConstructor
@Tag(name = "服主管理", description = "仅服主可管理全服群组和账号")
public class ServerManagementController {
    private final ServerManagementService management;
    public record InvitationPolicy(@NotNull Boolean groupOwnersCanInviteNewAccounts) { }

    @GetMapping("/invitations")
    @Operation(summary = "查看服务器新人邀请权限")
    public ResponseEntity<InvitationPolicy> invitations(@AuthenticationPrincipal AuthenticatedUser user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(new InvitationPolicy(management.groupOwnerInvitationsAllowed(user)));
    }

    @PutMapping("/invitations")
    @Operation(summary = "设置是否允许群主邀请新账号")
    public InvitationPolicy setInvitations(@AuthenticationPrincipal AuthenticatedUser user, @Valid @RequestBody InvitationPolicy policy) {
        return new InvitationPolicy(management.setGroupOwnerInvitations(user, policy.groupOwnersCanInviteNewAccounts()));
    }

    @GetMapping("/creation")
    @Operation(summary = "读取普通成员建群权限")
    public ResponseEntity<ServerManagement.GroupCreation> creation(@AuthenticationPrincipal AuthenticatedUser user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(management.creationPolicy(user));
    }

    @PutMapping("/creation")
    @Operation(summary = "设置普通成员建群权限")
    public ServerManagement.GroupCreation setCreation(@AuthenticationPrincipal AuthenticatedUser user,
            @Valid @RequestBody ServerManagement.GroupCreation policy) {
        return management.setCreationPolicy(user, policy);
    }

    @GetMapping("/groups")
    @Operation(summary = "列出全服群组")
    public ResponseEntity<ServerManagement.Page<ServerManagement.Group>> groups(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "群名或群主昵称") @RequestParam(defaultValue = "") String search,
            @Parameter(description = "分页位置") @RequestParam(defaultValue = "0") int offset) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(management.groups(user, search, offset));
    }

    @GetMapping("/members")
    @Operation(summary = "列出本服账号")
    public ResponseEntity<ServerManagement.Page<ServerManagement.Member>> members(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "昵称或账号 ID") @RequestParam(defaultValue = "") String search,
            @Parameter(description = "分页位置") @RequestParam(defaultValue = "0") int offset) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(management.members(user, search, offset));
    }

    @GetMapping("/overview")
    @Operation(summary = "查看全服账号、群组、附件及媒体采样")
    public ResponseEntity<ServerManagement.Overview> overview(@AuthenticationPrincipal AuthenticatedUser user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(management.overview(user));
    }

    @GetMapping("/history")
    @Operation(summary = "查看管理记录及邀请使用情况")
    public ResponseEntity<ServerManagement.Page<ServerManagement.Activity>> history(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "分页位置") @RequestParam(defaultValue = "0") int offset) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(management.history(user, offset));
    }

    @GetMapping("/events/{id}")
    @Operation(summary = "读取群组或账号最近的管理操作")
    public ResponseEntity<List<ServerManagement.Event>> events(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "群组或账号 ID") @PathVariable UUID id) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(management.events(user, id));
    }

    @PutMapping("/groups/{id}/suspension")
    @Operation(summary = "停用群组", description = "保留成员和历史消息，结束群组语音并暂停发送和入群")
    public ResponseEntity<Void> suspend(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "群组 ID") @PathVariable UUID id, @Valid @RequestBody ServerManagement.Suspension request) {
        management.suspend(user, id, request.reason());
        return ResponseEntity.noContent().build();
    }

    @DeleteMapping("/groups/{id}/suspension")
    @Operation(summary = "恢复群组")
    public ResponseEntity<Void> resume(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "群组 ID") @PathVariable UUID id) {
        management.resume(user, id);
        return ResponseEntity.noContent().build();
    }

    @DeleteMapping("/groups/{id}")
    @Operation(summary = "服主解散群组", description = "输入与当前群名完全一致的内容，删除群组及聊天记录")
    public ResponseEntity<Void> dissolve(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "群组 ID") @PathVariable UUID id, @Valid @RequestBody ServerManagement.Dissolution request) {
        management.dissolve(user, id, request.confirmation());
        return ResponseEntity.noContent().build();
    }

    @PutMapping("/members/{id}/group-slots")
    @Operation(summary = "调整账号的空闲建群额度，不回收使用中的群组")
    public ResponseEntity<Void> changeSlots(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "账号 ID") @PathVariable UUID id,
            @Valid @RequestBody ServerManagement.SlotChange change) {
        management.changeSlots(user, id, change);
        return ResponseEntity.noContent().build();
    }

    @PutMapping("/members/{id}/restriction")
    @Operation(summary = "限制使用，保留登录与历史阅读")
    public ResponseEntity<Void> restrict(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "账号 ID") @PathVariable UUID id,
            @Valid @RequestBody ServerManagement.Restriction request) {
        management.setRestriction(user, id, request);
        return ResponseEntity.noContent().build();
    }

    @DeleteMapping("/members/{id}/restriction")
    @Operation(summary = "解除使用限制")
    public ResponseEntity<Void> restore(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "账号 ID") @PathVariable UUID id) {
        management.setRestriction(user, id, null);
        return ResponseEntity.noContent().build();
    }

    @PutMapping("/groups/{id}/handover")
    @Operation(summary = "确认受限或封禁群主的群组交接", description = "仅可交给群内未受限的其他成员")
    public ResponseEntity<Void> handover(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "群组 ID") @PathVariable UUID id,
            @Valid @RequestBody ServerManagement.Handover request) {
        management.handover(user, id, request);
        return ResponseEntity.noContent().build();
    }

    @PutMapping("/members/{id}/ban")
    @Operation(summary = "封禁本服账号", description = "结束登录和语音，保留账号资料、聊天和群内资格")
    public ResponseEntity<Void> ban(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "账号 ID") @PathVariable UUID id) {
        management.setBan(user, id, true);
        return ResponseEntity.noContent().build();
    }

    @DeleteMapping("/members/{id}/ban")
    @Operation(summary = "解除本服封禁")
    public ResponseEntity<Void> unban(@AuthenticationPrincipal AuthenticatedUser user,
            @Parameter(description = "账号 ID") @PathVariable UUID id) {
        management.setBan(user, id, false);
        return ResponseEntity.noContent().build();
    }
}
