package com.lycansync.api.chat.controller;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.dto.ChatGroupActivityResponse;
import com.lycansync.api.chat.model.ChatNotificationMode;
import com.lycansync.api.chat.service.ChatActivityService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.PositiveOrZero;
import jakarta.validation.constraints.Size;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.async.DeferredResult;

import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * 当前账号的群聊新消息提醒接口。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
@RestController
@RequestMapping("/api/chat/activity")
@RequiredArgsConstructor
@Tag(name = "群聊提醒", description = "监听已加入群组的新消息计数和可选摘要")
public class ChatActivityController {
    private final ChatActivityService chatActivityService;

    @PostMapping
    @Operation(summary = "等待群聊活动", description = "首次返回当前游标，后续无变动时最多等待 25 秒")
    public DeferredResult<List<ChatGroupActivityResponse>> waitForActivity(@Valid @RequestBody ActivityRequest request,
                                                                          @AuthenticationPrincipal AuthenticatedUser user) {
        return chatActivityService.await(user.id(), request.clientId(), request.requestId(), request.cursors(),
                request.snapshot(), request.includePreview() ? user.sessionHash() : null);
    }

    @PostMapping("/notifications")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Operation(summary = "修改本人在当前群的消息通知", description = "只影响本人本次入群的通知范围，不改变阅读进度")
    public void setNotifications(@Valid @RequestBody NotificationRequest request, @AuthenticationPrincipal AuthenticatedUser user) {
        chatActivityService.setNotifications(user, request.groupId(), request.membershipId(), request.mode());
    }

    @Schema(description = "本人的入群标识和通知范围，分别对应所有消息、仅提及和回复、免打扰")
    public record NotificationRequest(@NotNull UUID groupId, @NotNull UUID membershipId, @NotNull ChatNotificationMode mode) {
    }

    @PostMapping("/priority-seen")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Operation(summary = "确认已看过一条提及或回复", description = "不跨过尚未读到的普通消息")
    public void confirmPriority(@Valid @RequestBody ReadRequest request, @AuthenticationPrincipal AuthenticatedUser user) {
        chatActivityService.confirmPriority(user, request.groupId(), request.membershipId(), request.messageId());
    }

    @PostMapping("/read")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    @Operation(summary = "确认本账号阅读进度", description = "仅确认当次入群后实际读到的连续消息，旧进度不回退")
    public void confirmRead(@Valid @RequestBody ReadRequest request, @AuthenticationPrincipal AuthenticatedUser user) {
        chatActivityService.confirmRead(user, request.groupId(), request.membershipId(), request.messageId());
    }

    @Schema(description = "当前客户端确认的各群消息游标，首次请求时省略游标")
    public record ActivityRequest(@NotNull UUID clientId, @Positive long requestId,
                                  @Size(max = 4096) Map<UUID, @NotNull @PositiveOrZero Long> cursors,
                                  @Schema(description = "多端使用未读快照，省略时沿用旧版增量") boolean snapshot,
                                  @Schema(description = "按本设备通知偏好请求最新消息摘要，默认不返回") boolean includePreview) {
    }

    /**
     * 本次阅读确认的群成员关系与消息。
     * @author Wreckloud
     * @since 2026-12-15
     */
    @Schema(description = "群、当次入群标识和实际看到的末条未读消息 ID")
    public record ReadRequest(@NotNull UUID groupId, @NotNull UUID membershipId, @NotNull UUID messageId) {
    }
}
