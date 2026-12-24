package com.lycansync.api.chat.controller;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.dto.ChatImageSize;
import com.lycansync.api.chat.dto.ChatMessagePageResponse;
import com.lycansync.api.chat.dto.ChatMessageResponse;
import com.lycansync.api.chat.dto.ChatReeditDraft;
import com.lycansync.api.chat.dto.ChatSenderResponse;
import com.lycansync.api.chat.dto.ChatVideoPreviewResponse;
import com.lycansync.api.chat.model.ChatAttachmentContent;
import com.lycansync.api.chat.model.ChatFileMetadata;
import com.lycansync.api.chat.service.ChatFileMediaService;
import com.lycansync.api.chat.service.ChatFileService;
import com.lycansync.api.chat.service.ChatMessageWaitService;
import com.lycansync.api.chat.service.ChatService;
import com.lycansync.api.chat.service.ChatVideoPreviewService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.Parameter;
import io.swagger.v3.oas.annotations.media.Content;
import io.swagger.v3.oas.annotations.media.Schema;
import io.swagger.v3.oas.annotations.responses.ApiResponse;
import io.swagger.v3.oas.annotations.responses.ApiResponses;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.PositiveOrZero;
import jakarta.validation.constraints.Size;
import lombok.RequiredArgsConstructor;
import org.springframework.core.io.Resource;
import org.springframework.http.CacheControl;
import org.springframework.http.ContentDisposition;
import org.springframework.http.MediaType;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RequestPart;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.async.DeferredResult;
import org.springframework.web.multipart.MultipartFile;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * 群聊消息、图片与文件附件接口。
 *
 * @author Wreckloud
 * @since 2026-09-14
 */
@RestController
@RequestMapping("/api/groups/{groupId}")
@RequiredArgsConstructor
@Tag(name = "群聊", description = "群成员可发送和读取本群文字、贴纸、图片和文件")
public class ChatController {

    private final ChatService chatService;
    private final ChatFileService chatFileService;
    private final ChatFileMediaService fileMedia;
    private final ChatVideoPreviewService videoPreviews;
    private final ChatMessageWaitService chatMessageWaitService;

    @GetMapping("/messages/senders")
    @Operation(summary = "查询本群历史发送者头像", description = "按发送者去重，已离群仍可查，已注销只返回默认头像标记")
    public ResponseEntity<List<ChatSenderResponse>> senders(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @RequestParam @Size(min = 1, max = 50) @Parameter(description = "发送者 ID 列表") List<UUID> ids,
            @RequestParam(required = false) @Parameter(description = "按 ID 顺序的头像版本，未知传 -") List<String> versions,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(chatService.findSenders(groupId, user, ids, versions));
    }

    @GetMapping(value = "/messages", params = {"sync=true", "wait=true"})
    @Operation(summary = "等待群聊变更", description = "按连续进度等待，成员关系改变时返回新的最近页")
    public DeferredResult<ChatMessagePageResponse> waitForChanges(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @RequestParam @Parameter(description = "本次入群身份") UUID membershipId,
            @RequestParam @PositiveOrZero @Parameter(description = "上次收齐的群序号") long afterSequence,
            @RequestParam @Parameter(description = "客户端标识") UUID clientId,
            @RequestParam @Positive @Parameter(description = "递增请求序号") long requestId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return chatMessageWaitService.awaitChanges(groupId, user, clientId, requestId, membershipId, afterSequence);
    }

    @GetMapping(value = "/messages", params = "sync=true")
    @Operation(summary = "读取群聊快照或补齐连续变更")
    public ResponseEntity<ChatMessagePageResponse> synchronize(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @RequestParam(required = false) @Parameter(description = "本次入群身份") UUID membershipId,
            @RequestParam(required = false) @PositiveOrZero @Parameter(description = "上次收齐的群序号") Long afterSequence,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(chatService.synchronize(groupId, user, membershipId, afterSequence));
    }

    @GetMapping(value = "/messages", params = "wait=true")
    @Operation(summary = "等待群聊新消息", description = "无新消息时最多等待 25 秒；返回前重新核对成员资格")
    public DeferredResult<ChatMessagePageResponse> waitForMessages(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @RequestParam(required = false) @Parameter(description = "已确认的最新消息游标") UUID afterMessageId,
            @RequestParam(required = false) @PositiveOrZero @Parameter(description = "已确认的删除游标") Long afterDeletion,
            @RequestParam(required = false) @PositiveOrZero @Parameter(description = "已确认的修改游标") Long afterEdit,
            @RequestParam(defaultValue = "false") @Parameter(description = "省略逐条头像，按发送者查询") boolean compact,
            @RequestParam @Parameter(description = "当前客户端标识") UUID clientId,
            @RequestParam @Positive @Parameter(description = "递增请求序号") long requestId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        if (compact) return chatMessageWaitService.await(groupId, user, afterMessageId, clientId, requestId,
                afterDeletion, afterEdit, true);
        if (afterEdit != null) return chatMessageWaitService.await(groupId, user, afterMessageId, clientId, requestId,
                afterDeletion, afterEdit);
        return afterDeletion == null ? chatMessageWaitService.await(groupId, user, afterMessageId, clientId, requestId)
                : chatMessageWaitService.await(groupId, user, afterMessageId, clientId, requestId, afterDeletion);
    }

    @GetMapping("/messages")
    @Operation(summary = "查询群聊消息")
    public ResponseEntity<ChatMessagePageResponse> findMessages(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @RequestParam(required = false) @Parameter(description = "查询更早消息的游标") UUID beforeMessageId,
            @RequestParam(required = false) @Parameter(description = "查询更新消息的游标") UUID afterMessageId,
            @RequestParam(required = false) @PositiveOrZero @Parameter(description = "已确认的删除游标") Long afterDeletion,
            @RequestParam(required = false) @PositiveOrZero @Parameter(description = "已确认的修改游标") Long afterEdit,
            @RequestParam(defaultValue = "false") @Parameter(description = "省略逐条头像，按发送者查询") boolean compact,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(compact ? chatService.findMessages(groupId, user, beforeMessageId, afterMessageId, afterDeletion, afterEdit, true)
                        : afterEdit != null ? chatService.findMessages(groupId, user, beforeMessageId, afterMessageId, afterDeletion, afterEdit)
                        : afterDeletion == null ? chatService.findMessages(groupId, user, beforeMessageId, afterMessageId)
                        : chatService.findMessages(groupId, user, beforeMessageId, afterMessageId, afterDeletion));
    }

    @PostMapping(value = "/messages/{messageId}/edit", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    @Operation(summary = "原位修改本人消息，保留发送时间和回复关系")
    public ResponseEntity<ChatMessageResponse> editMessage(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "原消息 ID") UUID messageId,
            @RequestParam @PositiveOrZero @Parameter(description = "开始修改时的版本，未修改过传 0") long version,
            @RequestParam(required = false) @Parameter(description = "保存后的消息正文") String content,
            @RequestParam(defaultValue = "false") @Parameter(description = "移除原附件") boolean removeAttachment,
            @RequestPart(required = false) @Parameter(description = "替换原附件的图片") MultipartFile image,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(chatService.editMessage(groupId, messageId, user, version, content, removeAttachment, image));
    }

    @DeleteMapping("/messages/{messageId}")
    @Operation(summary = "删除自己的群聊消息", description = "删除对群内所有成员生效，保留同步游标")
    public ResponseEntity<Void> deleteMessage(@PathVariable @Parameter(description = "群组 ID") UUID groupId,
                                              @PathVariable @Parameter(description = "消息 ID") UUID messageId,
                                              @AuthenticationPrincipal AuthenticatedUser user) {
        chatService.deleteMessage(groupId, messageId, user);
        return ResponseEntity.noContent().build();
    }

    @Schema(description = "当前客户端生成的重新编辑凭据")
    public record ReeditRequest(@NotNull UUID key, UUID replyToMessageId) { }

    @Schema(description = "重新发送已取回的服务器附件")
    public record ReeditSendRequest(@NotNull UUID key, @NotNull UUID messageId, UUID replyToMessageId, boolean attachReply) { }

    @Schema(description = "重新编辑入口的有效期限")
    public record ReeditDeletion(Instant expiresAt) { }

    @PostMapping("/messages/{messageId}/reedit/delete")
    @Operation(summary = "删除消息并为当前客户端保留编辑机会")
    public ResponseEntity<ReeditDeletion> deleteForReedit(@PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "原消息 ID") UUID messageId, @Valid @RequestBody ReeditRequest request,
            @AuthenticationPrincipal AuthenticatedUser user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(new ReeditDeletion(chatService.deleteMessage(groupId, messageId, user, request.key())));
    }

    @PostMapping("/messages/{messageId}/reedit/claim")
    @Operation(summary = "取回当前会话可重新编辑的附件和引用")
    public ResponseEntity<ChatReeditDraft> claimReedit(@PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "原消息 ID") UUID messageId, @Valid @RequestBody ReeditRequest request,
            @AuthenticationPrincipal AuthenticatedUser user) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(chatService.claimReedit(groupId, messageId, request.key(), request.replyToMessageId(), user));
    }

    @PostMapping("/messages/{messageId}/reedit/thumbnail")
    @Operation(summary = "查看重新编辑草稿的附件封面")
    public ResponseEntity<byte[]> findReeditThumbnail(@PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "原消息 ID") UUID messageId, @Valid @RequestBody ReeditRequest request,
            @AuthenticationPrincipal AuthenticatedUser user) {
        return thumbnailResponse(chatService.findReeditThumbnail(groupId, messageId, request.key(), user));
    }

    @PostMapping("/messages/{messageId}/reedit/send")
    @Operation(summary = "将已取回的附件作为一条新消息发送")
    public ResponseEntity<ChatMessageResponse> resendReedit(@PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "原消息 ID") UUID messageId, @Valid @RequestBody ReeditSendRequest request,
            @AuthenticationPrincipal AuthenticatedUser user) {
        return ResponseEntity.status(201).cacheControl(CacheControl.noStore())
                .body(chatService.resendReedit(groupId, messageId, request.key(), request.messageId(), request.replyToMessageId(), request.attachReply(), user));
    }

    @PostMapping(value = "/messages", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    @Operation(summary = "发送群聊消息", description = "可发送文字、附带可选说明的 PNG/JPEG 图片或独立的内置贴纸。同一发送者重试已完成的消息时，核对类型、文字和引用后返回原回执，不替换图片。")
    @ApiResponses({
            @ApiResponse(responseCode = "201", description = "发送成功"),
            @ApiResponse(responseCode = "409", description = "图片上传已取消、过期或已重试"),
            @ApiResponse(responseCode = "413", description = "图片超过服务器单文件限额"),
            @ApiResponse(responseCode = "400", description = "消息或图片不符合要求",
                    content = @Content(mediaType = "application/problem+json", schema = @Schema(implementation = ProblemDetail.class)))
    })
    public ResponseEntity<ChatMessageResponse> sendMessage(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @RequestParam(value = "content", required = false) @Parameter(description = "消息文字") String content,
            @RequestPart(value = "image", required = false) @Parameter(description = "PNG 或 JPEG 图片") MultipartFile image,
            @RequestParam(value = "stickerId", required = false)
            @Parameter(description = "内置贴纸 ID，不能与文字、图片或上传 ID 同传") String stickerId,
            @RequestParam(value = "messageId", required = false)
            @Parameter(description = "消息重试时保持不变的 ID") UUID messageId,
            @RequestParam(required = false) @Parameter(description = "已登记图片本次上传的 ID") UUID attemptId,
            @RequestParam(required = false) @Parameter(description = "要回复的同群消息 ID") UUID replyToMessageId,
            @RequestParam(required = false) @Size(max = 100) @Parameter(description = "正文中明确选中的群成员账号 ID") List<@NotNull UUID> mentionUserIds,
            @RequestParam(defaultValue = "false") @Parameter(description = "群主提及所有人") boolean mentionAll,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return ResponseEntity.status(201).cacheControl(CacheControl.noStore())
                .body(chatService.sendMessage(groupId, user, content, image, messageId, replyToMessageId, attemptId, stickerId,
                        mentionUserIds == null ? List.of() : mentionUserIds, mentionAll));
    }

    @PostMapping(value = "/files", consumes = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    @Operation(summary = "发送群聊文件", description = "以原始字节流上传一个文件，不使用客户端 MIME 类型作为内容判断")
    @ApiResponses({
            @ApiResponse(responseCode = "201", description = "文件消息发送成功或返回已完成的同编号消息"),
            @ApiResponse(responseCode = "409", description = "同编号上传仍在进行或收尾，请稍后重试"),
            @ApiResponse(responseCode = "413", description = "文件超过单文件大小限制"),
            @ApiResponse(responseCode = "507", description = "服务器文件存储空间不足")
    })
    public ResponseEntity<ChatMessageResponse> sendFile(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @RequestHeader("X-Upload-Id") @Parameter(description = "上传重试使用的请求 ID") UUID uploadId,
            @RequestHeader("X-File-Name") @Parameter(description = "UTF-8 文件名的 Base64 URL 编码") String encodedFileName,
            @RequestHeader("X-File-Size") @Parameter(description = "预期文件字节数") long byteSize,
            @RequestHeader(value = "X-Message-Content", required = false)
            @Parameter(description = "UTF-8 消息文字的 Base64 URL 编码") String content,
            @RequestHeader(value = "X-File-Message", required = false) @Parameter(description = "登记的消息或待修改的消息 ID") UUID messageId,
            @RequestParam(required = false) @PositiveOrZero @Parameter(description = "替换附件时传原消息版本") Long editVersion,
            @RequestHeader(value = "X-Optimize-Video", defaultValue = "false")
            @Parameter(description = "生成可播放和下载的 MP4 文件") boolean optimizeVideo,
            HttpServletRequest request,
            @AuthenticationPrincipal AuthenticatedUser user
    ) throws IOException {
        if (editVersion != null) {
            return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                    .body(chatFileService.replaceFile(groupId, user, messageId, editVersion, encodedFileName,
                            content, byteSize, request.getInputStream()));
        }
        return ResponseEntity.status(201).cacheControl(CacheControl.noStore())
                .body(chatFileService.upload(groupId, user, uploadId, encodedFileName, content, byteSize,
                        request.getInputStream(), messageId, optimizeVideo));
    }

    @Schema(description = "文件或图片消息登记，可附带已生成的缩略图")
    public record Declaration(@NotNull UUID attemptId, @NotNull @Size(max = 2048) String encodedName,
                              @PositiveOrZero long byteSize, @Size(max = 4000) String content,
                              @Schema(description = "普通图片消息传 true，作为文件发送的原图不传") Boolean image,
                              @Schema(description = "可选，仅图片消息登记时提供") @Valid ChatImageSize imageSize,
                              @Schema(description = "可选图片缩略图或视频封面，JPEG 最多 16 KiB 和 32640 像素") @Size(max = 16384) byte[] thumbnail,
                              @Schema(description = "要回复的同群消息 ID") UUID replyToMessageId) { }

    @PostMapping("/files/transfers/{messageId}")
    @Operation(summary = "登记文件或图片消息并确定群内顺序")
    public ChatMessageResponse declare(@PathVariable UUID groupId, @PathVariable UUID messageId,
                                       @Valid @RequestBody Declaration request, @AuthenticationPrincipal AuthenticatedUser user) {
        return fileMedia.declare(groupId, user, messageId, request.attemptId(), request.encodedName(),
                request.byteSize(), request.content(), request.thumbnail(), request.replyToMessageId(),
                Boolean.TRUE.equals(request.image()), request.imageSize());
    }

    @GetMapping("/files/transfers")
    @Operation(summary = "更新文件或图片消息的传输状态")
    public List<ChatMessageResponse> deliveries(@PathVariable UUID groupId, @RequestParam @Size(min = 1, max = 50) List<UUID> ids,
                                                @RequestParam(defaultValue = "false") @Parameter(description = "省略逐条头像") boolean compact,
                                                @AuthenticationPrincipal AuthenticatedUser user) {
        return chatFileService.deliveries(groupId, user, ids, compact);
    }

    @DeleteMapping("/files/transfers/{messageId}/{attemptId}")
    @Operation(summary = "停止本次文件或图片发送")
    public ResponseEntity<Void> stop(@PathVariable UUID groupId, @PathVariable UUID messageId, @PathVariable UUID attemptId,
                                     @AuthenticationPrincipal AuthenticatedUser user) {
        chatFileService.stop(groupId, user, messageId, attemptId);
        return ResponseEntity.noContent().build();
    }

    @GetMapping("/files/requests/{uploadId}")
    @Operation(summary = "查询群聊文件上传结果")
    public ResponseEntity<ChatMessageResponse> findFileUpload(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "上传请求 ID") UUID uploadId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        ChatMessageResponse message = chatFileService.findCompletedUpload(groupId, uploadId, user);
        return message == null ? ResponseEntity.noContent().build()
                : ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(message);
    }

    @GetMapping("/attachments/{attachmentId}")
    @Operation(summary = "读取消息图片")
    public ResponseEntity<byte[]> findAttachment(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "图片附件 ID") UUID attachmentId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        ChatAttachmentContent attachment = chatService.findAttachment(groupId, attachmentId, user);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .header("X-Content-Type-Options", "nosniff")
                .contentType(MediaType.parseMediaType(attachment.contentType()))
                .contentLength(attachment.data().length).body(attachment.data());
    }

    @GetMapping("/attachments/{attachmentId}/thumbnail")
    @Operation(summary = "读取消息图片缩略图", description = "按需生成小尺寸 JPEG，无可用缩略图时返回 204")
    public ResponseEntity<byte[]> findAttachmentThumbnail(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "图片附件 ID") UUID attachmentId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return thumbnailResponse(chatService.findAttachmentThumbnail(groupId, attachmentId, user));
    }

    @GetMapping("/files/{attachmentId}/thumbnail")
    @Operation(summary = "读取文件缩略图", description = "按需生成小尺寸 JPEG，无可用图片或视频画面时返回 204")
    public ResponseEntity<byte[]> findFileThumbnail(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "文件附件 ID，读取临时封面时传文件消息 ID") UUID attachmentId,
            @RequestParam(defaultValue = "false") @Parameter(description = "读取发送中的临时封面") boolean pending,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return thumbnailResponse(pending ? fileMedia.pendingThumbnail(groupId, attachmentId, user)
                : fileMedia.findThumbnail(groupId, attachmentId, user));
    }

    private ResponseEntity<byte[]> thumbnailResponse(byte[] thumbnail) {
        if (thumbnail == null) return ResponseEntity.noContent().cacheControl(CacheControl.noStore()).build();
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).contentType(MediaType.IMAGE_JPEG)
                .header("X-Content-Type-Options", "nosniff").contentLength(thumbnail.length).body(thumbnail);
    }

    @PostMapping("/files/{attachmentId}/preview")
    @Operation(summary = "转换兼容视频预览", description = "仅用户主动请求时转换，重复请求复用同一任务；返回状态，不修改原文件")
    public ResponseEntity<ChatVideoPreviewResponse> prepareVideoPreview(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "文件附件 ID") UUID attachmentId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(videoPreviews.prepare(groupId, attachmentId, user));
    }

    @GetMapping("/files/{attachmentId}/preview")
    @Operation(summary = "查询兼容视频预览状态", description = "只查询，不启动转换")
    public ResponseEntity<ChatVideoPreviewResponse> findVideoPreviewStatus(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "文件附件 ID") UUID attachmentId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(videoPreviews.status(groupId, attachmentId, user));
    }

    @GetMapping("/files/{attachmentId}/preview/media")
    @Operation(summary = "播放兼容视频预览", description = "支持 Range 分段读取；缓存不存在时返回 404，不自动转换")
    public ResponseEntity<Resource> findVideoPreview(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "文件附件 ID") UUID attachmentId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).header("X-Content-Type-Options", "nosniff")
                .contentType(MediaType.parseMediaType("video/mp4")).body(videoPreviews.find(groupId, attachmentId, user));
    }

    @GetMapping("/files/{attachmentId}/media")
    @Operation(summary = "播放消息音视频", description = "校验群成员资格后读取原文件，支持 HTTP Range 分段请求；编码须受播放器支持")
    public ResponseEntity<Resource> findMedia(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "文件附件 ID") UUID attachmentId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        ChatFileMetadata metadata = chatFileService.findMetadata(groupId, attachmentId, user);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .header("X-Content-Type-Options", "nosniff")
                .contentType(MediaType.parseMediaType(ChatFileMediaService.mediaType(metadata.fileName())))
                .body(chatFileService.findFile(metadata.storageId()));
    }

    @GetMapping("/files/{attachmentId}")
    @Operation(summary = "下载群聊文件")
    public ResponseEntity<Resource> findFile(
            @PathVariable @Parameter(description = "群组 ID") UUID groupId,
            @PathVariable @Parameter(description = "文件附件 ID") UUID attachmentId,
            @AuthenticationPrincipal AuthenticatedUser user
    ) {
        ChatFileMetadata metadata = chatFileService.findMetadata(groupId, attachmentId, user);
        Resource file = chatFileService.findFile(metadata.storageId());
        ContentDisposition disposition = ContentDisposition.attachment()
                .filename(metadata.fileName(), StandardCharsets.UTF_8).build();
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .header("X-Content-Type-Options", "nosniff")
                .header("Content-Disposition", disposition.toString())
                .contentType(MediaType.APPLICATION_OCTET_STREAM)
                .contentLength(metadata.byteSize()).body(file);
    }
}
