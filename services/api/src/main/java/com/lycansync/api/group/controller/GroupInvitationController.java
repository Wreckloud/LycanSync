package com.lycansync.api.group.controller;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AccessLinkService;
import com.lycansync.api.group.dto.GroupDetailResponse;
import com.lycansync.api.group.service.GroupService;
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
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.List;
import java.util.UUID;

/**
 * 群组邀请权限、个人链接与入群记录。
 * @author Wreckloud
 * @since 2026-12-06
 */
@RestController
@RequestMapping("/api/groups/{groupId}")
@RequiredArgsConstructor
@Tag(name = "群组邀请", description = "同服成员入群与指定群组的新账号邀请")
public class GroupInvitationController {
    private final AccessLinkService invitations;
    private final GroupService groups;

    public record MemberInvitationPolicy(@NotNull Boolean membersCanInvite) { }

    @PutMapping("/member-invitations")
    @Operation(summary = "群主设置普通成员是否可以邀请他人入群")
    public GroupDetailResponse setMemberInvitations(@PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @AuthenticationPrincipal AuthenticatedUser user, @Valid @RequestBody MemberInvitationPolicy policy) {
        return groups.setMemberInvitations(groupId, user, policy.membersCanInvite());
    }

    @GetMapping("/account-invitations")
    @Operation(summary = "群主查看全群邀请记录，成员查看本人记录")
    public ResponseEntity<List<AccessLinkService.GroupInvitation>> list(@PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @AuthenticationPrincipal AuthenticatedUser user, @RequestParam(defaultValue = "0") int offset) {
        return noStore(invitations.groupInvitations(user, groupId, offset));
    }

    @PostMapping("/account-invitations")
    @Operation(summary = "创建、复用或更换本人在本群的邀请链接")
    public ResponseEntity<AccessLinkService.GeneratedLink> create(@PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @AuthenticationPrincipal AuthenticatedUser user,
            @RequestParam(required = false) @Parameter(description = "要更换的原邀请 ID，省略时复用有效链接") UUID replace) {
        return noStore(invitations.createGroupInvitation(user, groupId, replace));
    }

    @GetMapping("/account-invitations/{id}/url")
    @Operation(summary = "核对并读取本群待使用的邀请链接")
    public ResponseEntity<AccessLinkService.GeneratedLink> read(@PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "邀请 ID") UUID id, @AuthenticationPrincipal AuthenticatedUser user) {
        return noStore(invitations.readGroupInvitation(user, groupId, id));
    }

    @DeleteMapping("/account-invitations/{id}")
    @Operation(summary = "撤销本群未使用的邀请链接")
    public ResponseEntity<Void> revoke(@PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "邀请 ID") UUID id, @AuthenticationPrincipal AuthenticatedUser user) {
        invitations.revokeGroupInvitation(user, groupId, id);
        return ResponseEntity.noContent().build();
    }

    private <T> ResponseEntity<T> noStore(T body) { return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(body); }
}
