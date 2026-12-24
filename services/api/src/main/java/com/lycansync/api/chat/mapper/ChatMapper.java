package com.lycansync.api.chat.mapper;

import com.lycansync.api.chat.dto.ChatGroupActivityResponse;
import com.lycansync.api.chat.dto.ChatImageSize;
import com.lycansync.api.chat.dto.ChatReplyResponse;
import com.lycansync.api.chat.dto.ChatSenderResponse;
import com.lycansync.api.chat.dto.ChatUploadLimits;
import com.lycansync.api.chat.model.ChatAttachment;
import com.lycansync.api.chat.model.ChatAttachmentContent;
import com.lycansync.api.chat.model.ChatFileAttachment;
import com.lycansync.api.chat.model.ChatFileMetadata;
import com.lycansync.api.chat.model.ChatFileUploadReservation;
import com.lycansync.api.chat.model.ChatMessage;
import com.lycansync.api.chat.model.ChatMessageDeletion;
import com.lycansync.api.chat.model.ChatMessageReedit;
import com.lycansync.api.chat.model.ChatMessageView;
import com.lycansync.api.chat.model.ChatNotificationMode;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * 群聊消息、图片与普通文件附件及存储额度的数据访问。
 *
 * @author Wreckloud
 * @since 2026-09-14
 */
@Mapper
public interface ChatMapper {
    boolean isCurrentAttempt(@Param("messageId") UUID messageId, @Param("attemptId") UUID attemptId);
    boolean hasFileCapacity(@Param("byteSize") long byteSize, @Param("maxStorageSize") long maxStorageSize);
    ChatUploadLimits findUploadLimits(@Param("defaultFileBytes") long defaultFileBytes, @Param("defaultStorageBytes") long defaultStorageBytes);
    int saveLimits(@Param("maxFileBytes") long maxFileBytes, @Param("maxStorageBytes") long maxStorageBytes);
    int insertDelivery(@Param("messageId") UUID messageId, @Param("attemptId") UUID attemptId,
                       @Param("fileName") String fileName, @Param("byteSize") long byteSize,
                       @Param("imageSize") ChatImageSize imageSize);
    int retryDelivery(@Param("messageId") UUID messageId, @Param("attemptId") UUID attemptId,
                      @Param("imageSize") ChatImageSize imageSize);
    int extendActiveDelivery(@Param("messageId") UUID messageId, @Param("attemptId") UUID attemptId);
    int stopDelivery(@Param("groupId") UUID groupId, @Param("senderId") UUID senderId,
                     @Param("messageId") UUID messageId, @Param("attemptId") UUID attemptId);
    int finishDelivery(@Param("messageId") UUID messageId, @Param("attemptId") UUID attemptId);
    default List<ChatMessageView> findDeliveries(UUID groupId, List<UUID> ids) {
        return findDeliveries(groupId, ids, false);
    }
    List<ChatMessageView> findDeliveries(@Param("groupId") UUID groupId, @Param("ids") List<UUID> ids,
                                         @Param("compact") boolean compact);

    Long lockGroupForMessageSend(@Param("groupId") UUID groupId);
    Long allocateMessageSequence(@Param("groupId") UUID groupId);
    int insertMessage(@Param("message") ChatMessage message);
    int setMentions(@Param("groupId") UUID groupId, @Param("messageId") UUID messageId,
                    @Param("senderId") UUID senderId, @Param("userIds") List<UUID> userIds,
                    @Param("mentionAll") boolean mentionAll);
    int insertAttachment(@Param("attachment") ChatAttachment attachment);
    boolean messageExists(@Param("groupId") UUID groupId, @Param("messageId") UUID messageId);
    boolean messageIdExists(@Param("messageId") UUID messageId);
    int markMessageDeleted(@Param("groupId") UUID groupId, @Param("messageId") UUID messageId,
                           @Param("senderId") UUID senderId, @Param("sequenceNumber") long sequenceNumber);
    boolean isOwnDeletedMessage(@Param("groupId") UUID groupId, @Param("messageId") UUID messageId, @Param("senderId") UUID senderId);
    int deleteImageAttachment(@Param("messageId") UUID messageId);
    String deleteFileAttachment(@Param("messageId") UUID messageId);
    int recordDeletedUpload(@Param("messageId") UUID messageId);
    int keepForReedit(@Param("messageId") UUID messageId, @Param("keyHash") String keyHash,
                      @Param("sessionHash") String sessionHash, @Param("expiresAt") Instant expiresAt);
    ChatMessageReedit lockReedit(@Param("groupId") UUID groupId, @Param("messageId") UUID messageId,
                                @Param("senderId") UUID senderId, @Param("keyHash") String keyHash,
                                @Param("sessionHash") String sessionHash, @Param("now") Instant now);
    int extendReedit(@Param("messageId") UUID messageId, @Param("expiresAt") Instant expiresAt);
    int finishReedit(@Param("messageId") UUID messageId, @Param("sentMessageId") UUID sentMessageId);
    List<String> cleanExpiredReedits(@Param("now") Instant now);
    int moveReeditImage(@Param("sourceId") UUID sourceId, @Param("messageId") UUID messageId, @Param("attachmentId") UUID attachmentId);
    int moveReeditFile(@Param("sourceId") UUID sourceId, @Param("messageId") UUID messageId, @Param("attachmentId") UUID attachmentId);
    record SyncPosition(UUID membershipId, long sequence) { }
    SyncPosition syncPosition(@Param("groupId") UUID groupId, @Param("userId") UUID userId,
                              @Param("sessionHash") String sessionHash);
    List<ChatMessageView> findChanges(@Param("groupId") UUID groupId, @Param("after") long after,
                                      @Param("limit") int limit, @Param("compact") boolean compact);
    List<ChatSenderResponse> findSenders(@Param("groupId") UUID groupId, @Param("ids") List<UUID> ids);
    ChatMessageView findMessage(@Param("groupId") UUID groupId, @Param("messageId") UUID messageId);
    ChatAttachmentContent findReeditImage(@Param("messageId") UUID messageId);
    ChatFileMetadata findReeditFile(@Param("messageId") UUID messageId);
    boolean wasFileUploadDeleted(@Param("groupId") UUID groupId, @Param("senderId") UUID senderId, @Param("uploadId") UUID uploadId);
    long latestEditSequence(@Param("groupId") UUID groupId);
    List<ChatMessageView> findMessageEdits(@Param("groupId") UUID groupId,
                                            @Param("afterEdit") long afterEdit, @Param("limit") int limit, @Param("compact") boolean compact);
    int editMessage(@Param("groupId") UUID groupId, @Param("messageId") UUID messageId,
                    @Param("senderId") UUID senderId, @Param("version") long version, @Param("content") String content,
                    @Param("type") String type, @Param("sequence") long sequence, @Param("now") Instant now);
    long latestDeletionSequence(@Param("groupId") UUID groupId);
    List<ChatMessageDeletion> findMessageDeletions(@Param("groupId") UUID groupId,
                                                  @Param("afterSequence") long afterSequence, @Param("limit") int limit);
    List<ChatReplyResponse> findReplyTargets(@Param("groupId") UUID groupId, @Param("ids") List<UUID> ids);
    ChatMessageView findSubmittedMessage(@Param("groupId") UUID groupId, @Param("messageId") UUID messageId,
                                     @Param("senderUserId") UUID senderUserId);
    List<ChatMessageView> findMessages(@Param("groupId") UUID groupId, @Param("beforeMessageId") UUID beforeMessageId,
                                       @Param("afterMessageId") UUID afterMessageId, @Param("limit") int limit, @Param("compact") boolean compact);
    List<ChatGroupActivityResponse> findGroupActivity(@Param("userId") UUID userId, @Param("cursors") Map<UUID, Long> cursors,
                                                      @Param("previewSessionHash") String previewSessionHash);
    List<ChatGroupActivityResponse> findUnreadActivity(@Param("userId") UUID userId, @Param("cursors") Map<UUID, Long> cursors,
                                                       @Param("previewSessionHash") String previewSessionHash);
    int setNotificationMode(@Param("userId") UUID userId, @Param("sessionHash") String sessionHash,
                            @Param("groupId") UUID groupId, @Param("membershipId") UUID membershipId,
                            @Param("mode") ChatNotificationMode mode);
    ReadPosition lockReadPosition(@Param("userId") UUID userId, @Param("sessionHash") String sessionHash,
                                  @Param("groupId") UUID groupId, @Param("membershipId") UUID membershipId,
                                  @Param("messageId") UUID messageId);
    int markPrioritySeen(@Param("groupId") UUID groupId, @Param("userId") UUID userId, @Param("messageId") UUID messageId);
    int advanceReadPosition(@Param("groupId") UUID groupId, @Param("userId") UUID userId,
                            @Param("sequence") long sequence);

    /**
     * 锁定当前成员关系后比较的阅读位置与实际交付序号。
     * @author Wreckloud
     * @since 2026-12-15
     */
    record ReadPosition(long currentSequence, long messageSequence) {
    }

    ChatAttachmentContent findAttachment(@Param("groupId") UUID groupId, @Param("attachmentId") UUID attachmentId);
    boolean imageAttachmentExists(@Param("groupId") UUID groupId, @Param("attachmentId") UUID attachmentId);

    ChatFileMetadata findFileMetadata(@Param("groupId") UUID groupId, @Param("attachmentId") UUID attachmentId);

    ChatMessageView findFileMessage(@Param("groupId") UUID groupId, @Param("uploadId") UUID uploadId,
                                    @Param("senderUserId") UUID senderUserId);

    int insertFileAttachment(@Param("attachment") ChatFileAttachment attachment);

    int reserveFileStorage(@Param("uploadId") UUID uploadId, @Param("groupId") UUID groupId,
                           @Param("byteSize") long byteSize, @Param("maxStorageSize") long maxStorageSize,
                           @Param("createdAt") Instant createdAt,
                           @Param("processInstanceId") UUID processInstanceId);

    int completeFileStorageReservation(@Param("uploadId") UUID uploadId, @Param("byteSize") long byteSize,
                                       @Param("maxStorageSize") long maxStorageSize);

    int releaseFileStorageReservation(@Param("uploadId") UUID uploadId);

    List<ChatFileUploadReservation> findFileStorageReservations();

    List<String> findExistingFileAttachmentIds(@Param("attachmentIds") List<String> attachmentIds);
}
