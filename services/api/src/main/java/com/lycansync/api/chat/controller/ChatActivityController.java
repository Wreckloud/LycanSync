package com.lycansync.api.chat.controller;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.dto.ChatGroupActivityResponse;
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
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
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
@Tag(name = "群聊提醒", description = "监听已加入群组的新消息计数")
public class ChatActivityController {
    private final ChatActivityService chatActivityService;

    @PostMapping
    @Operation(summary = "等待群聊活动", description = "首次返回当前游标，后续无变动时最多等待 25 秒")
    public DeferredResult<List<ChatGroupActivityResponse>> waitForActivity(@Valid @RequestBody ActivityRequest request,
                                                                          @AuthenticationPrincipal AuthenticatedUser user) {
        return chatActivityService.await(user.id(), request.clientId(), request.requestId(), request.cursors());
    }

    @Schema(description = "当前客户端确认的各群消息游标，首次请求时省略游标")
    public record ActivityRequest(@NotNull UUID clientId, @Positive long requestId,
                                  @Size(max = 4096) Map<UUID, @NotNull @PositiveOrZero Long> cursors) {
    }
}
