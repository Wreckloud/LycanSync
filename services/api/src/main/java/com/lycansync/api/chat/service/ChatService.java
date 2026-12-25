package com.lycansync.api.chat.service;

import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.chat.dto.ChatAttachmentResponse;
import com.lycansync.api.chat.dto.ChatMessagePageResponse;
import com.lycansync.api.chat.dto.ChatMessageResponse;
import com.lycansync.api.chat.dto.ChatReeditDraft;
import com.lycansync.api.chat.dto.ChatReplyResponse;
import com.lycansync.api.chat.dto.ChatSenderResponse;
import com.lycansync.api.chat.event.ChatMessageCreatedEvent;
import com.lycansync.api.chat.event.ChatMessageDeletedEvent;
import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.chat.model.ChatAttachment;
import com.lycansync.api.chat.model.ChatAttachmentContent;
import com.lycansync.api.chat.model.ChatMessage;
import com.lycansync.api.chat.model.ChatMessageDeletion;
import com.lycansync.api.chat.model.ChatMessageReedit;
import com.lycansync.api.chat.model.ChatMessageType;
import com.lycansync.api.chat.model.ChatMessageView;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.group.service.GroupService;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.multipart.MultipartFile;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;

/**
 * 群聊文本与单张图片的发送、查询业务。
 *
 * @author Wreckloud
 * @since 2026-09-14
 */
@Service
public class ChatService {

    // 旧客户端仍会发送 ok，不能将其复用为「流泪」。
    private static final Set<String> STICKER_IDS = Set.of("tears", "laugh", "cheer", "heart", "confused", "shocked",
            "peek", "facepalm", "speechless", "sad", "angry", "rest", "ok");
    private static final int PAGE_SIZE = 30;
    private static final Duration REEDIT_WINDOW = Duration.ofMinutes(5);
    private static final Duration REEDIT_DRAFT_WINDOW = Duration.ofMinutes(30);
    private final ChatMapper mapper;
    private final GroupService groupService;
    private final ChatUploadSettingsService settings;
    private final ChatFileMediaService media;
    private final ChatReplyService replies;
    private final ChatMessageEditor editor;
    private final Clock systemClock;
    private final ApplicationEventPublisher events;

    public ChatService(ChatMapper mapper, GroupService groupService, Clock systemClock, ApplicationEventPublisher events,
                       ChatUploadSettingsService settings, ChatFileMediaService media, ChatReplyService replies,
                       ChatMessageEditor editor) {
        this.mapper = mapper;
        this.groupService = groupService;
        this.systemClock = systemClock;
        this.events = events;
        this.settings = settings;
        this.media = media;
        this.replies = replies;
        this.editor = editor;
    }

    public ChatMapper.SyncPosition syncPosition(UUID groupId, AuthenticatedUser user) {
        var position = mapper.syncPosition(groupId, user.id(), user.sessionHash());
        if (position == null) {
            groupService.requireMember(groupId, user);
            throw new AuthException(HttpStatus.UNAUTHORIZED, ApiErrorCode.INVALID_SESSION, "登录已过期，请重新登录");
        }
        return position;
    }

    // 提交回调也会读取。独立快照保证成员关系、群进度、消息与引用来自同一已提交状态。
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ, propagation = Propagation.REQUIRES_NEW)
    public ChatMessagePageResponse synchronize(UUID groupId, AuthenticatedUser user, UUID membershipId, Long after) {
        var position = syncPosition(groupId, user);
        boolean initial = after == null || !position.membershipId().equals(membershipId) || after > position.sequence();
        List<ChatMessageView> rows;
        if (initial) rows = mapper.findMessages(groupId, null, null, PAGE_SIZE + 1, true);
        else if (after == position.sequence()) rows = List.of();
        else rows = mapper.findChanges(groupId, after, PAGE_SIZE + 1, true);
        boolean more = rows.size() > PAGE_SIZE;
        long cursor = position.sequence();
        if (more && initial) rows = rows.subList(1, rows.size());
        if (more && !initial) {
            rows = rows.subList(0, PAGE_SIZE);
            var last = rows.get(PAGE_SIZE - 1);
            cursor = last.sequenceNumber() > after ? last.sequenceNumber() : last.changeSequence();
        }
        return new ChatMessagePageResponse(replies.responses(groupId, rows), initial && more, true, null, List.of(),
                null, List.of(), position.membershipId(), initial ? null : after, cursor, !initial && more);
    }

    public List<ChatSenderResponse> findSenders(UUID groupId, AuthenticatedUser user, List<UUID> ids, List<String> versions) {
        groupService.requireMember(groupId, user);
        if (versions != null && versions.size() != ids.size()) throw invalid("头像版本与发送者数量不一致");
        return mapper.findSenders(groupId, ids).stream()
                .map(sender -> sender.forClient(versions == null ? null : versions.get(ids.indexOf(sender.userId()))))
                .toList();
    }

    public ChatMessagePageResponse findMessages(
            UUID groupId, AuthenticatedUser user, UUID beforeMessageId, UUID afterMessageId
    ) {
        return findMessages(groupId, user, beforeMessageId, afterMessageId, null);
    }

    public ChatMessagePageResponse findMessages(
            UUID groupId, AuthenticatedUser user, UUID beforeMessageId, UUID afterMessageId, Long afterDeletion
    ) {
        return findMessages(groupId, user, beforeMessageId, afterMessageId, afterDeletion, null);
    }

    public ChatMessagePageResponse findMessages(UUID groupId, AuthenticatedUser user, UUID beforeMessageId,
                                                 UUID afterMessageId, Long afterDeletion, Long afterEdit) {
        return findMessages(groupId, user, beforeMessageId, afterMessageId, afterDeletion, afterEdit, false);
    }

    public ChatMessagePageResponse findMessages(UUID groupId, AuthenticatedUser user, UUID beforeMessageId,
                                                 UUID afterMessageId, Long afterDeletion, Long afterEdit, boolean compact) {
        groupService.requireMember(groupId, user);
        if (beforeMessageId != null && afterMessageId != null) throw invalid("不能同时使用前后消息游标");
        if ((beforeMessageId != null && !mapper.messageExists(groupId, beforeMessageId))
                || (afterMessageId != null && !mapper.messageExists(groupId, afterMessageId))) {
            throw invalid("消息游标无效");
        }
        // 先读取删除游标，随后提交的删除由下一轮轮询补齐。
        Long deletionCursor = beforeMessageId == null
                ? (afterDeletion == null ? Long.valueOf(mapper.latestDeletionSequence(groupId)) : afterDeletion)
                : null;
        List<ChatMessageDeletion> deletions = beforeMessageId == null && afterDeletion != null
                ? mapper.findMessageDeletions(groupId, afterDeletion, PAGE_SIZE) : List.of();
        if (!deletions.isEmpty()) deletionCursor = deletions.get(deletions.size() - 1).sequenceNumber();
        // 修改不改变原消息位置。独立读取修改序号，避免新消息先返回时漏掉旧消息的修改。
        Long editCursor = beforeMessageId == null && afterEdit == null ? Long.valueOf(mapper.latestEditSequence(groupId)) : afterEdit;
        List<ChatMessageView> edits = beforeMessageId == null && afterEdit != null
                ? mapper.findMessageEdits(groupId, afterEdit, PAGE_SIZE, compact) : List.of();
        if (!edits.isEmpty()) editCursor = edits.get(edits.size() - 1).editSequence();
        List<ChatMessageView> messages = mapper.findMessages(groupId, beforeMessageId, afterMessageId, PAGE_SIZE + 1, compact);
        boolean hasMore = afterMessageId == null && messages.size() > PAGE_SIZE;
        if (hasMore) messages = messages.subList(1, messages.size());
        return new ChatMessagePageResponse(replies.responses(groupId, messages), hasMore, true,
                deletionCursor, deletions.stream().map(ChatMessageDeletion::id).toList(), editCursor, replies.responses(groupId, edits));
    }

    @Transactional
    public ChatMessageResponse editMessage(UUID groupId, UUID messageId, AuthenticatedUser user, long version,
                                           String content, boolean removeAttachment, MultipartFile image) {
        groupService.requireWritable(groupId, user);
        String text = normalizeContent(content);
        ChatImageValidator.ValidatedImage replacement = image == null ? null : prepareImage(groupId, null, null, image);
        ChatMessageType type = replacement != null ? ChatMessageType.IMAGE : removeAttachment ? ChatMessageType.TEXT : null;
        editor.updateMessage(groupId, messageId, user, version, text, type);
        if (replacement != null) {
            settings.checkFileSize(replacement.data().length);
            saveImage(messageId, replacement);
        }
        return replies.response(groupId, mapper.findMessage(groupId, messageId));
    }

    @Transactional
    public void deleteMessage(UUID groupId, UUID messageId, AuthenticatedUser user) {
        deleteMessage(groupId, messageId, user, null);
    }

    @Transactional
    public Instant deleteMessage(UUID groupId, UUID messageId, AuthenticatedUser user, UUID reeditKey) {
        groupService.requireWritable(groupId, user);
        if (mapper.lockGroupForMessageSend(groupId) == null) {
            throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在");
        }
        groupService.lockChatWriteAccess(groupId, user);
        Instant now = Instant.now(systemClock);
        String keyHash = reeditKey == null ? null : reeditKeyHash(reeditKey, user);
        if (mapper.isOwnDeletedMessage(groupId, messageId, user.id())) {
            ChatMessageReedit previous = keyHash == null ? null
                    : mapper.lockReedit(groupId, messageId, user.id(), keyHash, user.sessionHash(), now);
            return previous == null || previous.sentMessageId() != null ? null : previous.expiresAt();
        }
        Long sequence = mapper.allocateMessageSequence(groupId);
        if (sequence == null || mapper.markMessageDeleted(groupId, messageId, user.id(), sequence) != 1) {
            throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.CHAT_MESSAGE_NOT_FOUND, "消息不存在或无法删除");
        }
        if (keyHash != null) {
            Instant expiresAt = now.plus(REEDIT_WINDOW);
            if (mapper.keepForReedit(messageId, keyHash, user.sessionHash(), expiresAt) != 1) throw reeditUnavailable();
            mapper.recordDeletedUpload(messageId);
            events.publishEvent(new ChatMessageDeletedEvent(groupId, null));
            return expiresAt;
        }
        mapper.deleteImageAttachment(messageId);
        String savedFileId = mapper.deleteFileAttachment(messageId);
        events.publishEvent(new ChatMessageDeletedEvent(groupId, savedFileId == null ? null : UUID.fromString(savedFileId)));
        return null;
    }

    @Transactional
    public ChatReeditDraft claimReedit(UUID groupId, UUID sourceId, UUID key, UUID replyId, AuthenticatedUser user) {
        groupService.lockChatWriteAccess(groupId, user);
        Instant now = Instant.now(systemClock);
        ChatMessageReedit reedit = requireReedit(groupId, sourceId, key, user, now);
        if (reedit.sentMessageId() != null) throw reeditUnavailable();
        Instant expiresAt = reedit.expiresAt();
        if (!reedit.claimed()) {
            expiresAt = now.plus(REEDIT_DRAFT_WINDOW);
            mapper.extendReedit(sourceId, expiresAt);
        }
        ChatAttachmentResponse attachment = reedit.attachmentId() == null ? null : new ChatAttachmentResponse(
                reedit.attachmentId(), reedit.contentType(), reedit.width(), reedit.height(), reedit.byteSize(), reedit.fileName());
        ChatReplyResponse reply = replyId == null ? null : mapper.findReplyTargets(groupId, List.of(replyId)).stream().findFirst().orElse(null);
        return new ChatReeditDraft(expiresAt, attachment, reply);
    }

    public byte[] findReeditThumbnail(UUID groupId, UUID sourceId, UUID key, AuthenticatedUser user) {
        groupService.requireWritable(groupId, user);
        ChatMessageReedit reedit = requireReedit(groupId, sourceId, key, user, Instant.now(systemClock));
        if (!reedit.claimed() || reedit.sentMessageId() != null || reedit.attachmentId() == null) throw reeditUnavailable();
        if (reedit.type() == ChatMessageType.IMAGE) {
            return media.attachmentThumbnail(groupId, reedit.attachmentId(), () -> {
                ChatAttachmentContent image = mapper.findReeditImage(sourceId);
                if (image == null) throw reeditUnavailable();
                return image.data();
            });
        }
        var file = mapper.findReeditFile(sourceId);
        if (file == null) throw reeditUnavailable();
        return media.fileThumbnail(file);
    }

    @Transactional
    public ChatMessageResponse resendReedit(UUID groupId, UUID sourceId, UUID key, UUID messageId, UUID replyId,
                                           boolean attachReply, AuthenticatedUser user) {
        groupService.requireWritable(groupId, user);
        if (mapper.lockGroupForMessageSend(groupId) == null) throw reeditUnavailable();
        groupService.lockChatWriteAccess(groupId, user);
        Instant now = Instant.now(systemClock);
        ChatMessageReedit reedit = requireReedit(groupId, sourceId, key, user, now);
        if (messageId.equals(reedit.sentMessageId())) return replies.response(groupId, mapper.findMessage(groupId, messageId));
        if (!reedit.claimed() || reedit.sentMessageId() != null || reedit.attachmentId() == null) throw reeditUnavailable();
        if (mapper.messageIdExists(messageId)) throw invalid("消息 ID 已被占用");
        if (replyId != null && mapper.findReplyTargets(groupId, List.of(replyId)).isEmpty()) {
            throw new GroupException(HttpStatus.CONFLICT, ApiErrorCode.CHAT_REPLY_UNAVAILABLE, "原消息已不可用。已保留草稿，可以再次发送。");
        }
        Long sequence = mapper.allocateMessageSequence(groupId);
        if (sequence == null) throw reeditUnavailable();
        mapper.insertMessage(new ChatMessage(messageId, groupId, user.id(), reedit.type(), "", now, sequence, attachReply ? replyId : null));
        UUID attachmentId = UUID.randomUUID();
        int moved = reedit.type() == ChatMessageType.IMAGE ? mapper.moveReeditImage(sourceId, messageId, attachmentId)
                : mapper.moveReeditFile(sourceId, messageId, attachmentId);
        if (moved != 1) throw reeditUnavailable();
        mapper.finishReedit(sourceId, messageId);
        events.publishEvent(new ChatMessageCreatedEvent(groupId));
        return replies.response(groupId, mapper.findMessage(groupId, messageId));
    }

    private ChatMessageReedit requireReedit(UUID groupId, UUID sourceId, UUID key, AuthenticatedUser user, Instant now) {
        ChatMessageReedit reedit = mapper.lockReedit(groupId, sourceId, user.id(), reeditKeyHash(key, user), user.sessionHash(), now);
        if (reedit == null) throw reeditUnavailable();
        return reedit;
    }

    private String reeditKeyHash(UUID key, AuthenticatedUser user) {
        if (user.sessionHash() == null) throw reeditUnavailable();
        return AuthSecrets.hash(key.toString());
    }

    private GroupException reeditUnavailable() {
        return new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.CHAT_MESSAGE_NOT_FOUND, "重新编辑已过期或不可用");
    }

    private ChatMessageResponse completeImage(UUID groupId, AuthenticatedUser user, ChatMessageView existing,
                                              ChatImageValidator.ValidatedImage image, UUID attemptId) {
        if (attemptId == null) throw invalid("图片与登记信息不一致");
        if (image == null) throw imageDeliveryChanged();
        if (existing.attachmentByteSize() != image.data().length) throw invalid("图片与登记信息不一致");
        settings.checkFileSize(image.data().length);
        // 校验并消耗本次登记，和图片写入同一事务。迟到的旧请求不能覆盖取消或重试。
        if (mapper.finishDelivery(existing.id(), attemptId) != 1) throw imageDeliveryChanged();
        saveImage(existing.id(), image);
        events.publishEvent(new ChatMessageCreatedEvent(groupId));
        return replies.response(groupId, mapper.findSubmittedMessage(groupId, existing.id(), user.id()));
    }

    private ChatAttachmentResponse saveImage(UUID messageId, ChatImageValidator.ValidatedImage image) {
        UUID attachmentId = UUID.randomUUID();
        mapper.insertAttachment(new ChatAttachment(attachmentId, messageId, image.contentType(),
                image.width(), image.height(), image.data().length, image.data()));
        return new ChatAttachmentResponse(attachmentId, image.contentType(), image.width(), image.height(),
                (long) image.data().length, null);
    }

    @Transactional
    public ChatMessageResponse sendMessage(UUID groupId, AuthenticatedUser user, String content, MultipartFile image,
                                           UUID requestedId, UUID replyToMessageId, UUID attemptId, String stickerId) {
        return sendMessage(groupId, user, content, image, requestedId, replyToMessageId, attemptId, stickerId, List.of(), false);
    }

    @Transactional
    public ChatMessageResponse sendMessage(UUID groupId, AuthenticatedUser user, String content, MultipartFile image,
                                           UUID requestedId, UUID replyToMessageId, UUID attemptId, String stickerId,
                                           List<UUID> mentionUserIds, boolean mentionAll) {
        groupService.requireWritable(groupId, user);
        ChatMessageType type;
        String text;
        if (stickerId != null) {
            if (!STICKER_IDS.contains(stickerId)) throw invalid("未知贴纸");
            if (content != null || image != null || attemptId != null) throw invalid("贴纸必须单独发送");
            type = ChatMessageType.STICKER;
            text = stickerId;
        } else {
            text = normalizeContent(content);
            if (text.isEmpty() && image == null) throw invalid("请输入消息内容或选择一张图片");
            if (attemptId != null && (requestedId == null || image == null)) throw invalid("图片上传缺少消息 ID 或图片");
            type = image == null ? ChatMessageType.TEXT : ChatMessageType.IMAGE;
        }
        ChatImageValidator.ValidatedImage validatedImage = image == null ? null
                : prepareImage(groupId, requestedId, attemptId, image);

        if (requestedId != null) {
            if (mapper.lockGroupForMessageSend(groupId) == null) {
                throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在");
            }
            ChatMessageView existing = mapper.findSubmittedMessage(groupId, requestedId, user.id());
            if (existing != null) {
                // 重试虽不写入新消息，也不能绕过锁后的成员资格检查。
                groupService.lockChatWriteAccess(groupId, user);
                if (existing.deleted()) return replies.response(groupId, existing);
                if (existing.type() != type || !text.equals(existing.content())
                        || !Objects.equals(replyToMessageId, existing.replyToMessageId())) {
                    throw invalid("消息 ID 已被占用");
                }
                if (existing.transferStatus() != null) {
                    return completeImage(groupId, user, existing, validatedImage, attemptId);
                }
                return replies.response(groupId, existing);
            }
            if (attemptId != null) throw invalid("未找到对应的图片登记");
            if ((image != null && validatedImage == null) || mapper.messageIdExists(requestedId)) throw invalid("消息 ID 已被占用");
        }

        if (validatedImage != null) settings.checkFileSize(validatedImage.data().length);
        Long sequenceNumber = mapper.allocateMessageSequence(groupId);
        if (sequenceNumber == null) throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在");
        // 分配序号已锁定群组行，重新确认资格，避免退群与发送交错后仍写入。
        groupService.lockChatWriteAccess(groupId, user);
        Instant now = Instant.now(systemClock);
        UUID messageId = requestedId == null ? UUID.randomUUID() : requestedId;
        ChatReplyResponse replyTo = replies.requireTarget(groupId, replyToMessageId);
        mapper.insertMessage(new ChatMessage(messageId, groupId, user.id(), type, text, now, sequenceNumber, replyToMessageId));
        if (mentionAll || !mentionUserIds.isEmpty()) {
            if (type != ChatMessageType.TEXT) throw invalid("请在文字消息中提及成员");
            if (mentionAll) groupService.requireOwner(groupId, user);
            if (mapper.setMentions(groupId, messageId, user.id(), mentionUserIds, mentionAll) != 1) {
                throw invalid("提及的成员或正文已变化，请重新选择");
            }
        }

        ChatAttachmentResponse attachment = validatedImage == null ? null : saveImage(messageId, validatedImage);
        events.publishEvent(new ChatMessageCreatedEvent(groupId));
        return new ChatMessageResponse(messageId, user.id(), user.nickname(), type, text, now, attachment, "", null, replyTo,
                false, null, null, sequenceNumber, sequenceNumber);
    }

    private GroupException imageDeliveryChanged() {
        return new GroupException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST, "图片发送状态已改变，请重试。");
    }

    private ChatImageValidator.ValidatedImage prepareImage(UUID groupId, UUID messageId, UUID attemptId, MultipartFile image) {
        long size = image.getSize();
        // 锁外只判断是否还需解码，最终回执、权限及本次登记均以群锁内的检查为准。
        if (attemptId != null) {
            if (!mapper.isCurrentAttempt(messageId, attemptId)) return null;
        } else if (messageId != null && mapper.messageExists(groupId, messageId)) {
            return null;
        }
        // 读取前拦截超限图片，写入前仍按实际字节和最新配置复核。
        if (size <= ChatImageValidator.MAX_BYTES) settings.checkFileSize(size);
        try {
            return ChatImageValidator.validate(image);
        } catch (ChatImageValidator.InvalidImageException exception) {
            throw invalid(exception.getMessage());
        }
    }

    public ChatAttachmentContent findAttachment(UUID groupId, UUID attachmentId, AuthenticatedUser user) {
        groupService.requireDownload(groupId, user);
        return requireAttachment(groupId, attachmentId);
    }

    public byte[] findAttachmentThumbnail(UUID groupId, UUID attachmentId, AuthenticatedUser user) {
        groupService.requireDownload(groupId, user);
        if (!mapper.imageAttachmentExists(groupId, attachmentId)) {
            throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.CHAT_ATTACHMENT_NOT_FOUND, "消息图片不存在");
        }
        return media.attachmentThumbnail(groupId, attachmentId, () -> requireAttachment(groupId, attachmentId).data());
    }

    private ChatAttachmentContent requireAttachment(UUID groupId, UUID attachmentId) {
        ChatAttachmentContent attachment = mapper.findAttachment(groupId, attachmentId);
        if (attachment == null) {
            throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.CHAT_ATTACHMENT_NOT_FOUND, "消息图片不存在");
        }
        return attachment;
    }

    private String normalizeContent(String content) {
        if (content == null) return "";
        if (content.codePointCount(0, content.length()) > 2000) throw invalid("消息不能超过 2000 个字符");
        if (content.codePoints().anyMatch(codePoint -> Character.isISOControl(codePoint)
                && codePoint != '\n' && codePoint != '\r' && codePoint != '\t')) {
            throw invalid("消息不能包含控制字符");
        }
        return content.isBlank() ? "" : content;
    }

    private GroupException invalid(String message) {
        return new GroupException(HttpStatus.BAD_REQUEST, ApiErrorCode.INVALID_REQUEST, message);
    }
}
