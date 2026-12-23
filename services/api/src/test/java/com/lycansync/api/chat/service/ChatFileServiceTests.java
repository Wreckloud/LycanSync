package com.lycansync.api.chat.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.audio.config.AudioProcessingProperties;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.config.ChatFileProperties;
import com.lycansync.api.chat.dto.ChatImageSize;
import com.lycansync.api.chat.dto.ChatReplyResponse;
import com.lycansync.api.chat.dto.ChatUploadLimits;
import com.lycansync.api.auth.mapper.AccessLinkMapper;
import com.lycansync.api.auth.service.OwnerSettingsService;
import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.chat.model.ChatMessageType;
import com.lycansync.api.chat.model.ChatMessageView;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.group.service.GroupService;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.transaction.support.TransactionCallback;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * 群聊文件上传的存储错误及重叠重试边界测试。
 *
 * @author Wreckloud
 * @since 2026-09-29
 */
class ChatFileServiceTests {

    private static final UUID GROUP_ID = UUID.randomUUID();
    private static final AuthenticatedUser USER = new AuthenticatedUser(UUID.randomUUID(), "Tester", false);
    private final ChatMapper mapper = mock(ChatMapper.class);
    private final ChatFileQuotaService quotaService = mock(ChatFileQuotaService.class);
    private final GroupService groupService = mock(GroupService.class);
    private final TransactionTemplate transactions = mock(TransactionTemplate.class);
    private final ChatFileProperties properties = new ChatFileProperties();
    private final ChatFileStorageCoordinator coordinator = new ChatFileStorageCoordinator();
    private final AudioProcessingProperties media = new AudioProcessingProperties();
    private final Clock clock = spy(Clock.systemUTC());
    private ChatFileService service;
    private ChatService chat;

    @BeforeEach
    void setUp(@TempDir Path temporaryDirectory) {
        properties.setStorageDirectory(temporaryDirectory.resolve("chat-files"));
        when(mapper.findUploadLimits(properties.getMaxFileSize(), properties.getMaxStorageSize()))
                .thenReturn(new ChatUploadLimits(properties.getMaxFileSize(), properties.getMaxStorageSize()));
        ChatUploadSettingsService settings = new ChatUploadSettingsService(mapper, properties,
                mock(OwnerSettingsService.class), mock(AccessLinkMapper.class));
        var editor = new ChatMessageEditor(mapper, groupService, clock, mock(ApplicationEventPublisher.class));
        chat = new ChatService(mapper, groupService, Clock.systemUTC(), mock(ApplicationEventPublisher.class),
                settings, mock(ChatFileMediaService.class), new ChatReplyService(mapper), editor);
        service = new ChatFileService(mapper, quotaService, groupService, properties,
                clock, transactions, coordinator, mock(ApplicationEventPublisher.class), settings, new ChatVideoEncoder(media),
                new ChatReplyService(mapper), editor);
    }

    @Test
    @EnabledIfSystemProperty(named = "lycan.test.ffmpeg", matches = ".+")
    void downloadsOptimizedVideoUnlessOriginalRequested(@TempDir Path directory) throws Exception {
        String ffmpeg = System.getProperty("lycan.test.ffmpeg");
        media.setFfmpegExecutable(ffmpeg);
        Path input = directory.resolve("sample.mkv");
        Process generator = new ProcessBuilder(ffmpeg, "-v", "error", "-f", "lavfi", "-i",
                "testsrc2=size=320x180:rate=30:duration=2", "-c:v", "ffv1", input.toString()).start();
        assertThat(generator.waitFor(15, TimeUnit.SECONDS)).isTrue();
        assertThat(generator.exitValue()).isZero();
        byte[] original = Files.readAllBytes(input);
        when(mapper.allocateMessageSequence(GROUP_ID)).thenReturn(1L);
        when(transactions.execute(any())).thenAnswer(call ->
                call.<TransactionCallback<?>>getArgument(0).doInTransaction(null));
        String name = Base64.getUrlEncoder().encodeToString("sample.mkv".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        for (boolean optimize : new boolean[]{true, false}) {
            UUID attempt = UUID.randomUUID();
            var message = service.upload(GROUP_ID, USER, attempt, name, "", original.length,
                    new ByteArrayInputStream(original), null, optimize);
            Path stored = service.findFile(message.attachment().id()).getFile().toPath();
            assertThat(message.attachment().byteSize()).isEqualTo(Files.size(stored));
            verify(quotaService).complete(attempt, Files.size(stored));
            if (optimize) {
                assertThat(message.attachment().fileName()).isEqualTo("sample.mp4");
                assertThat(Files.size(stored)).isLessThan(original.length);
                Process decoder = new ProcessBuilder(ffmpeg, "-v", "error", "-f", "mov", "-i", stored.toString(),
                        "-c:v", "copy", "-bsf:v", "h264_mp4toannexb", "-f", "null", "-").start();
                assertThat(decoder.waitFor(10, TimeUnit.SECONDS)).isTrue();
                assertThat(decoder.exitValue()).isZero();
            } else {
                assertThat(message.attachment().fileName()).isEqualTo("sample.mkv");
                assertThat(Files.readAllBytes(stored)).isEqualTo(original);
            }
        }
    }

    @Test
    void editsOwnTextInPlaceAndRejectsAnotherAuthorOrAnOlderVersion() {
        UUID id = UUID.randomUUID();
        Instant sent = Instant.parse("2026-12-16T12:00:00Z");
        var source = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.TEXT, "西门", sent,
                null, null, null, null, null, null);
        var edited = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.TEXT, "北门", sent,
                null, null, null, null, null, null, "", null, null, null, false, 8L, sent.plusSeconds(30));
        when(mapper.lockGroupForMessageSend(GROUP_ID)).thenReturn(7L);
        when(mapper.findMessage(GROUP_ID, id)).thenReturn(source, edited);
        when(mapper.allocateMessageSequence(GROUP_ID)).thenReturn(8L);
        when(mapper.editMessage(eq(GROUP_ID), eq(id),
                eq(USER.id()), eq(0L),
                eq("北门"), eq("TEXT"),
                eq(8L), any())).thenReturn(1);
        var result = chat.editMessage(GROUP_ID, id, USER, 0, "北门", false, null);
        assertThat(result.id()).isEqualTo(id);
        assertThat(result.createdAt()).isEqualTo(sent);
        assertThat(result.editSequence()).isEqualTo(8L);
        assertThatThrownBy(() -> chat.editMessage(GROUP_ID, id, USER, 0, "覆盖", false, null))
                .isInstanceOfSatisfying(GroupException.class, error -> assertThat(error.getStatus()).isEqualTo(HttpStatus.CONFLICT));
        var other = new AuthenticatedUser(UUID.randomUUID(), "Other", false);
        assertThatThrownBy(() -> chat.editMessage(GROUP_ID, id, other, 8, "覆盖", false, null))
                .isInstanceOfSatisfying(GroupException.class, error -> assertThat(error.getStatus()).isEqualTo(HttpStatus.NOT_FOUND));
        verify(mapper).allocateMessageSequence(GROUP_ID);
    }

    @Test
    void replacesAFileInTheOriginalMessageAndDecodesItsCaption() {
        UUID id = UUID.randomUUID();
        Instant sent = Instant.parse("2026-12-16T12:00:00Z");
        var source = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.FILE, "旧版", sent,
                UUID.randomUUID(), "application/octet-stream", null, null, 6L, "old.bin");
        var updated = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.FILE, "hi", sent,
                UUID.randomUUID(), "application/octet-stream", null, null, 3L, "new.bin", "", null, null, null,
                false, 9L, sent.plusSeconds(10));
        when(mapper.findMessage(GROUP_ID, id)).thenReturn(source, source, updated);
        when(mapper.lockGroupForMessageSend(GROUP_ID)).thenReturn(8L);
        when(mapper.allocateMessageSequence(GROUP_ID)).thenReturn(9L);
        when(mapper.deleteFileAttachment(id)).thenReturn(source.attachmentId().toString());
        when(mapper.editMessage(eq(GROUP_ID), eq(id), eq(USER.id()), eq(0L), eq("hi"), eq("FILE"), eq(9L), any()))
                .thenReturn(1);
        when(transactions.execute(any())).thenAnswer(call ->
                call.<TransactionCallback<?>>getArgument(0).doInTransaction(null));
        var saved = service.replaceFile(GROUP_ID, USER, id, 0L, "bmV3LmJpbg", "aGk", 3L,
                new ByteArrayInputStream(new byte[] { 1, 2, 3 }));
        assertThat(saved.id()).isEqualTo(id);
        assertThat(saved.createdAt()).isEqualTo(sent);
        assertThat(saved.editSequence()).isEqualTo(9L);
        verify(mapper).deleteFileAttachment(id);
        verify(mapper).insertFileAttachment(org.mockito.ArgumentMatchers.argThat(file ->
                file.messageId().equals(id) && file.fileName().equals("new.bin") && file.byteSize() == 3));
        verify(quotaService).complete(any(), eq(3L));
    }

    @Test
    void shouldAlwaysAdvertiseImageTransfersWithoutAcceptingItAsAnUploadSetting() throws Exception {
        var json = new ObjectMapper();
        var limits = json.readValue("""
                {"maxFileBytes":1024,"maxStorageBytes":4096,"imageTransferSupported":false}
                """, ChatUploadLimits.class);
        assertThat(json.valueToTree(limits).path("imageTransferSupported").asBoolean()).isTrue();
    }

    @Test
    void shouldRejectOversizedImageBeforeReservingOrder() {
        when(mapper.lockGroupForMessageSend(GROUP_ID)).thenReturn(1L);
        String name = Base64.getUrlEncoder().encodeToString("image.png".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertThatThrownBy(() -> service.declare(GROUP_ID, USER, UUID.randomUUID(), UUID.randomUUID(), name,
                ChatImageValidator.MAX_BYTES + 1L, "", null, true, null)).isInstanceOf(GroupException.class)
                .hasMessage("图片不能为空或超过 5 MB");
        verify(mapper, never()).allocateMessageSequence(GROUP_ID);
    }

    @Test
    void shouldReadReplyOnceForNewDeliveryAndRefreshItOnRetry() {
        UUID id = UUID.randomUUID();
        UUID targetId = UUID.randomUUID();
        String name = Base64.getUrlEncoder().encodeToString("image.png".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        var target = new ChatReplyResponse(targetId, true, "队友", ChatMessageType.TEXT, "原文", null);
        var pending = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.IMAGE, "", Instant.now(),
                id, "application/octet-stream", null, null, 100L, "image.png", "", null, "PENDING", targetId, false);
        when(mapper.lockGroupForMessageSend(GROUP_ID)).thenReturn(1L);
        when(mapper.allocateMessageSequence(GROUP_ID)).thenReturn(5L);
        when(mapper.findDeliveries(GROUP_ID, List.of(id))).thenReturn(List.of()).thenReturn(List.of(pending));
        when(mapper.findReplyTargets(GROUP_ID, List.of(targetId))).thenReturn(List.of(target)).thenReturn(List.of());

        var created = service.declare(GROUP_ID, USER, id, UUID.randomUUID(), name, 100, "", targetId, true, null);
        assertThat(created.replyTo()).isEqualTo(target);
        verify(mapper).findReplyTargets(GROUP_ID, List.of(targetId));

        UUID retry = UUID.randomUUID();
        when(mapper.retryDelivery(id, retry, null)).thenReturn(1);
        var retried = service.declare(GROUP_ID, USER, id, retry, name, 100, "", targetId, true, null);
        assertThat(retried.replyTo().available()).isFalse();
        verify(mapper, times(2)).findReplyTargets(GROUP_ID, List.of(targetId));
    }

    @Test
    void shouldReserveImageOrderAndConsumeOnlyTheCurrentAttempt() throws IOException {
        byte[] png = Base64.getDecoder().decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
        var image = new MockMultipartFile("image", "image.png", "image/png", png);
        UUID id = UUID.randomUUID();
        UUID attempt = UUID.randomUUID();
        String name = Base64.getUrlEncoder().encodeToString("image.png".getBytes(java.nio.charset.StandardCharsets.UTF_8));
        var pending = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.IMAGE, "", Instant.now(),
                id, "application/octet-stream", null, null, (long) png.length, "image.png", "", null, "PENDING", null, false);
        var sent = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.IMAGE, "", pending.createdAt(),
                UUID.randomUUID(), "image/png", 1, 1, (long) png.length, null);
        when(mapper.lockGroupForMessageSend(GROUP_ID)).thenReturn(1L);
        when(mapper.allocateMessageSequence(GROUP_ID)).thenReturn(5L);
        when(mapper.findDeliveries(GROUP_ID, List.of(id))).thenReturn(List.of()).thenReturn(List.of(pending));
        assertThat(service.declare(GROUP_ID, USER, id, attempt, name, png.length, "", null, true, new ChatImageSize(1, 1))
                .attachment().transferStatus()).isEqualTo("PENDING");
        verify(mapper).insertDelivery(id, attempt, "image.png", png.length, new ChatImageSize(1, 1));
        verify(mapper, never()).hasFileCapacity(png.length, properties.getMaxStorageSize());

        when(mapper.findSubmittedMessage(GROUP_ID, id, USER.id())).thenReturn(pending);
        when(mapper.isCurrentAttempt(id, attempt)).thenReturn(true);
        assertThatThrownBy(() -> service.upload(GROUP_ID, USER, attempt, name, null, png.length,
                new ByteArrayInputStream(png), id, false)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> chat.sendMessage(GROUP_ID, USER, "", image, id, null, null, null))
                .isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> chat.sendMessage(GROUP_ID, USER, "", image, id, null, UUID.randomUUID(), null))
                .isInstanceOfSatisfying(GroupException.class, error -> assertThat(error.getStatus()).isEqualTo(HttpStatus.CONFLICT));
        verify(mapper, never()).insertAttachment(any());

        when(mapper.finishDelivery(id, attempt)).thenReturn(1);
        when(mapper.findSubmittedMessage(GROUP_ID, id, USER.id())).thenReturn(pending, sent);
        var completed = chat.sendMessage(GROUP_ID, USER, "", image, id, null, attempt, null);
        assertThat(completed.attachment().id()).isEqualTo(sent.attachmentId());
        assertThat(completed.createdAt()).isEqualTo(pending.createdAt());
        when(mapper.isCurrentAttempt(id, attempt)).thenReturn(false);
        when(mapper.findDeliveries(GROUP_ID, List.of(id))).thenReturn(List.of(sent));
        assertThat(service.declare(GROUP_ID, USER, id, UUID.randomUUID(), name, 0, "", null, true, null)).isEqualTo(completed);
        var damaged = spy(new MockMultipartFile("image", "broken.png", "image/png", new byte[]{0}));
        assertThat(chat.sendMessage(GROUP_ID, USER, "", damaged, id, null, attempt, null)).isEqualTo(completed);
        verify(damaged, never()).getBytes();
        verify(mapper).allocateMessageSequence(GROUP_ID);
        verify(mapper).insertAttachment(any());
        verify(mapper).finishDelivery(id, attempt);
    }

    @Test
    void shouldRejectImageBeforeReadingBytesWhenOwnerLimitIsLower() throws IOException {
        var image = spy(new MockMultipartFile("image", "large.png", "image/png", new byte[101]));
        when(mapper.findUploadLimits(properties.getMaxFileSize(), properties.getMaxStorageSize()))
                .thenReturn(new ChatUploadLimits(100L, properties.getMaxStorageSize()));
        assertThatThrownBy(() -> chat.sendMessage(GROUP_ID, USER, "", image, UUID.randomUUID(), null, null, null))
                .isInstanceOfSatisfying(GroupException.class, error ->
                        assertThat(error.getStatus()).isEqualTo(HttpStatus.PAYLOAD_TOO_LARGE));
        verify(image, never()).getBytes();
        verify(mapper, never()).lockGroupForMessageSend(any());
        verify(mapper, never()).insertAttachment(any());
    }

    @Test
    void shouldCheckRetryIdentityAndPermissionsWithoutReadingOrRestoringAnImage() throws IOException {
        UUID id = UUID.randomUUID();
        var original = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.IMAGE, "截图", Instant.now(),
                UUID.randomUUID(), "image/png", 1, 1, 100L, null);
        var deleted = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.IMAGE, "", original.createdAt(),
                null, null, null, null, null, null, "", null, null, null, true);
        var image = spy(new MockMultipartFile("image", "broken.png", "image/png", new byte[]{0}));
        when(mapper.messageExists(GROUP_ID, id)).thenReturn(true);
        when(mapper.lockGroupForMessageSend(GROUP_ID)).thenReturn(1L);
        when(mapper.findSubmittedMessage(GROUP_ID, id, USER.id())).thenReturn(original);
        var receipt = chat.sendMessage(GROUP_ID, USER, "截图", image, id, null, null, null);
        assertThat(receipt.attachment().id()).isEqualTo(original.attachmentId());
        verify(groupService).requireWritable(GROUP_ID, USER);
        verify(groupService).lockChatWriteAccess(GROUP_ID, USER);
        assertThatThrownBy(() -> chat.sendMessage(GROUP_ID, USER, "不同", image, id, null, null, null))
                .isInstanceOf(GroupException.class).hasMessage("消息 ID 已被占用");
        assertThatThrownBy(() -> chat.sendMessage(GROUP_ID, USER, "截图", null, id, null, null, null))
                .isInstanceOf(GroupException.class).hasMessage("消息 ID 已被占用");
        assertThatThrownBy(() -> chat.sendMessage(GROUP_ID, USER, "截图", image, id, UUID.randomUUID(), null, null))
                .isInstanceOf(GroupException.class).hasMessage("消息 ID 已被占用");
        when(mapper.findSubmittedMessage(GROUP_ID, id, USER.id())).thenReturn(deleted);
        assertThat(chat.sendMessage(GROUP_ID, USER, "截图", image, id, null, null, null).deleted()).isTrue();
        verify(image, never()).getBytes();
        verify(mapper, never()).insertMessage(any());
        verify(mapper, never()).insertAttachment(any());
    }

    @Test
    void shouldRejectConfirmedImageWhenMembershipIsLostBeforeLock() throws IOException {
        UUID id = UUID.randomUUID();
        var sent = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.IMAGE, "", Instant.now(),
                UUID.randomUUID(), "image/png", 1, 1, 100L, null);
        var image = spy(new MockMultipartFile("image", "retry.png", "image/png", new byte[]{0}));
        when(mapper.messageExists(GROUP_ID, id)).thenReturn(true);
        when(mapper.lockGroupForMessageSend(GROUP_ID)).thenReturn(1L);
        when(mapper.findSubmittedMessage(GROUP_ID, id, USER.id())).thenReturn(sent);
        var revoked = new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在");
        doThrow(revoked).when(groupService).lockChatWriteAccess(GROUP_ID, USER);
        assertThatThrownBy(() -> chat.sendMessage(GROUP_ID, USER, "", image, id, null, null, null)).isSameAs(revoked);
        verify(image, never()).getBytes();
        verify(mapper, never()).insertAttachment(any());
    }

    @Test
    void shouldRecheckLimitAfterDecodingBeforeInsertingImage() {
        byte[] png = Base64.getDecoder().decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
        var image = new MockMultipartFile("image", "image.png", "image/png", png);
        when(mapper.lockGroupForMessageSend(GROUP_ID)).thenReturn(1L);
        when(mapper.findUploadLimits(properties.getMaxFileSize(), properties.getMaxStorageSize()))
                .thenReturn(new ChatUploadLimits(png.length, properties.getMaxStorageSize()))
                .thenReturn(new ChatUploadLimits(png.length - 1, properties.getMaxStorageSize()));
        assertThatThrownBy(() -> chat.sendMessage(GROUP_ID, USER, "", image, UUID.randomUUID(), null, null, null))
                .isInstanceOfSatisfying(GroupException.class, error ->
                        assertThat(error.getStatus()).isEqualTo(HttpStatus.PAYLOAD_TOO_LARGE));
        verify(mapper, never()).allocateMessageSequence(any());
        verify(mapper, never()).insertAttachment(any());
    }

    @Test
    void shouldRejectOversizedDeclarationWithoutAllocatingMessageOrReceivingBytes() {
        when(mapper.findUploadLimits(properties.getMaxFileSize(), properties.getMaxStorageSize()))
                .thenReturn(new ChatUploadLimits(100L * 1024 * 1024, properties.getMaxStorageSize()));
        String name = Base64.getUrlEncoder().encodeToString(new byte[]{'a'});
        UUID id = UUID.randomUUID();
        when(mapper.lockGroupForMessageSend(GROUP_ID)).thenReturn(1L);
        assertThatThrownBy(() -> service.declare(GROUP_ID, USER, id, UUID.randomUUID(), name,
                300L * 1024 * 1024, "", null, false, null)).isInstanceOfSatisfying(GroupException.class, failure -> {
                    assertThat(failure.getStatus()).isEqualTo(HttpStatus.PAYLOAD_TOO_LARGE);
                    assertThat(failure.getMessage()).contains("100 MiB");
                });
        verify(mapper, never()).allocateMessageSequence(any());
        verify(mapper, never()).insertMessage(any());
    }

    @Test
    void shouldExtendOnlyActiveTransfersAsBytesArriveAndStopAfterCancellation() {
        UUID id = UUID.randomUUID();
        UUID attempt = UUID.randomUUID();
        var pending = new ChatMessageView(id, USER.id(), USER.nickname(), ChatMessageType.FILE, "", Instant.now(),
                id, "application/octet-stream", null, null, 5L, "report.bin", "", null, "PENDING", null, false);
        when(mapper.findDeliveries(GROUP_ID, List.of(id))).thenReturn(List.of(pending));
        when(mapper.isCurrentAttempt(id, attempt)).thenReturn(true);
        when(mapper.extendActiveDelivery(id, attempt)).thenReturn(1, 0);
        long minute = TimeUnit.MINUTES.toMillis(1);
        when(clock.millis()).thenReturn(0L, 9 * minute, 18 * minute, 18 * minute, 19 * minute, 36 * minute);
        var source = new ByteArrayInputStream(new byte[5]) {
            @Override public int read(byte[] bytes, int off, int len) {
                return super.read(bytes, off, Math.min(1, len));
            }
        };
        assertThatThrownBy(() -> service.upload(GROUP_ID, USER, attempt, encodedName(), "", 5, source, id, false))
                .isInstanceOfSatisfying(GroupException.class, failure -> assertThat(failure.getStatus()).isEqualTo(HttpStatus.CONFLICT));
        assertThat(source.available()).isEqualTo(1);
        verify(mapper, times(2)).extendActiveDelivery(id, attempt);
        verify(mapper, never()).finishDelivery(id, attempt);
        verify(quotaService).release(attempt);
    }

    @Test
    void shouldReportIncompleteUploadAsBadRequestAndReleaseReservation() {
        UUID uploadId = UUID.randomUUID();
        String encodedName = Base64.getUrlEncoder().withoutPadding()
                .encodeToString("report.bin".getBytes(java.nio.charset.StandardCharsets.UTF_8));

        assertThatThrownBy(() -> service.upload(GROUP_ID, USER, uploadId, encodedName, "", 2,
                new ByteArrayInputStream(new byte[] { 1 })))
                .isInstanceOfSatisfying(GroupException.class, exception -> {
                    assertThat(exception.getStatus()).isEqualTo(HttpStatus.BAD_REQUEST);
                    assertThat(exception.getCode()).isEqualTo(ApiErrorCode.INVALID_REQUEST);
                });

        verify(quotaService).reserve(uploadId, GROUP_ID, 2, coordinator.processInstanceId());
        verify(quotaService).release(uploadId);
    }

    @Test
    void shouldReportStorageIoFailureAsServerErrorAndReleaseReservation(@TempDir Path temporaryDirectory)
            throws Exception {
        Path storagePath = temporaryDirectory.resolve("not-a-directory");
        Files.write(storagePath, new byte[] { 1 });
        properties.setStorageDirectory(storagePath);
        UUID uploadId = UUID.randomUUID();
        String encodedName = Base64.getUrlEncoder().withoutPadding()
                .encodeToString("report.bin".getBytes(java.nio.charset.StandardCharsets.UTF_8));

        assertThatThrownBy(() -> service.upload(GROUP_ID, USER, uploadId, encodedName, "", 1,
                new ByteArrayInputStream(new byte[] { 1 })))
                .isInstanceOfSatisfying(GroupException.class, exception -> {
                    assertThat(exception.getStatus()).isEqualTo(HttpStatus.INTERNAL_SERVER_ERROR);
                    assertThat(exception.getCode()).isEqualTo(ApiErrorCode.CHAT_FILE_STORAGE_FAILED);
                });

        verify(quotaService).reserve(uploadId, GROUP_ID, 1, coordinator.processInstanceId());
        verify(quotaService).release(uploadId);
    }
    @Test
    void shouldReturnCompletedMessageWhenReservationConflictHasAlreadyFinished() {
        UUID uploadId = UUID.randomUUID();
        var existing = completedMessage();
        when(mapper.findFileMessage(GROUP_ID, uploadId, USER.id())).thenReturn(null, existing);
        doThrow(new DuplicateKeyException("reservation")).when(quotaService)
                .reserve(uploadId, GROUP_ID, 1, coordinator.processInstanceId());
        var result = service.upload(GROUP_ID, USER, uploadId, encodedName(), "", 1,
                new ByteArrayInputStream(new byte[] {1}));
        assertThat(result.id()).isEqualTo(existing.id());
        verify(quotaService, never()).release(any());
        verify(transactions, never()).execute(any());
    }

    @Test
    void shouldReturnCompletedMessageAndReleaseOnlyOwnReservationAfterWaiting() {
        UUID uploadId = UUID.randomUUID();
        var existing = completedMessage();
        when(mapper.findFileMessage(GROUP_ID, uploadId, USER.id())).thenReturn(null, existing);
        var result = service.upload(GROUP_ID, USER, uploadId, encodedName(), "", 1,
                new ByteArrayInputStream(new byte[] {1}));
        assertThat(result.id()).isEqualTo(existing.id());
        verify(quotaService).release(uploadId);
        verify(transactions, never()).execute(any());
        assertThat(properties.getStorageDirectory()).doesNotExist();
    }

    @Test
    void shouldKeepConcurrentUploadFileAndReservationWhenRetryConflicts() throws Exception {
        UUID uploadId = UUID.randomUUID();
        var reserved = new AtomicBoolean();
        doAnswer(invocation -> {
            if (!reserved.compareAndSet(false, true)) throw new DuplicateKeyException("reservation");
            return null;
        }).when(quotaService).reserve(uploadId, GROUP_ID, 1, coordinator.processInstanceId());
        var receiving = new CountDownLatch(1);
        var cancel = new CountDownLatch(1);
        var executor = Executors.newSingleThreadExecutor();
        try {
            var first = executor.submit(() -> assertThatThrownBy(() -> service.upload(GROUP_ID, USER,
                    uploadId, encodedName(), "", 1, new InputStream() {
                        @Override public int read() throws IOException {
                            receiving.countDown();
                            try {
                                if (!cancel.await(5, TimeUnit.SECONDS)) throw new IOException("timeout");
                            } catch (InterruptedException exception) {
                                Thread.currentThread().interrupt(); throw new IOException(exception);
                            }
                            throw new IOException("cancelled");
                        }
                    })).isInstanceOf(GroupException.class));
            assertThat(receiving.await(5, TimeUnit.SECONDS)).isTrue();
            Path temporary = properties.getStorageDirectory().resolve(".tmp").resolve(uploadId + ".part");
            assertThat(temporary).exists();
            assertThatThrownBy(() -> service.upload(GROUP_ID, USER, uploadId, encodedName(), "", 1,
                    new ByteArrayInputStream(new byte[] {1})))
                    .isInstanceOfSatisfying(GroupException.class,
                            exception -> assertThat(exception.getStatus()).isEqualTo(HttpStatus.CONFLICT));
            assertThat(temporary).exists();
            verify(quotaService, never()).release(any());
            cancel.countDown(); first.get(5, TimeUnit.SECONDS);
            verify(quotaService).release(uploadId);
            assertThat(temporary).doesNotExist();
        } finally { cancel.countDown(); executor.shutdownNow(); }
    }

    private ChatMessageView completedMessage() {
        return new ChatMessageView(UUID.randomUUID(), USER.id(), USER.nickname(), ChatMessageType.FILE,
                "", Instant.now(), UUID.randomUUID(), "application/octet-stream", null, null, 1L, "report.bin");
    }

    private String encodedName() {
        return Base64.getUrlEncoder().withoutPadding().encodeToString("report.bin".getBytes(java.nio.charset.StandardCharsets.UTF_8));
    }

}
