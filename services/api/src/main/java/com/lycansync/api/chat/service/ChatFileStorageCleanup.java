package com.lycansync.api.chat.service;

import com.lycansync.api.chat.config.ChatFileProperties;
import com.lycansync.api.chat.event.ChatMessageDeletedEvent;
import com.lycansync.api.chat.event.ChatMessageEditedEvent;
import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.chat.model.ChatFileUploadReservation;
import com.lycansync.api.group.event.GroupChangedEvent;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.transaction.event.TransactionalEventListener;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.locks.Lock;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 回收服务异常退出后遗留的临时和孤儿文件。
 *
 * @author Wreckloud
 * @since 2026-09-29
 */
@Slf4j
@Component
public class ChatFileStorageCleanup {

    private static final int STORED_FILE_CHECK_BATCH_SIZE = 256;
    private static final Pattern TEMPORARY_FILE = Pattern.compile(
            "([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\\.part");
    private static final Pattern STORED_FILE = Pattern.compile(
            "([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\\.bin");

    private final ChatFileProperties properties;
    private final ChatFileQuotaService quotaService;
    private final ChatMapper mapper;
    private final ChatFileStorageCoordinator coordinator;
    private final Set<UUID> expiredReeditFiles = new HashSet<>();

    public ChatFileStorageCleanup(ChatFileProperties properties, ChatFileQuotaService quotaService,
                                  ChatMapper mapper, ChatFileStorageCoordinator coordinator) {
        this.properties = properties;
        this.quotaService = quotaService;
        this.mapper = mapper;
        this.coordinator = coordinator;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void removeOrphanedFiles() {
        Lock cleanupLock = coordinator.cleanupLock();
        cleanupLock.lock();
        try {
            recoverPreviousProcessUploads();
        } catch (IOException | RuntimeException exception) {
            log.error("群聊文件启动恢复未完成，遗留项将在后续启动重试", exception);
            throw new IllegalStateException("无法清理群聊文件存储", exception);
        } finally {
            cleanupLock.unlock();
        }
    }

    @TransactionalEventListener
    public void messageDeleted(ChatMessageDeletedEvent event) {
        removeFile(event.fileAttachmentId());
    }

    @TransactionalEventListener
    public void messageEdited(ChatMessageEditedEvent event) {
        removeFile(event.fileAttachmentId());
    }

    private void removeFile(UUID id) {
        if (id != null) {
            deleteForRecovery(properties.getStorageDirectory().toAbsolutePath().normalize().resolve(id + ".bin"));
        }
    }

    @Scheduled(fixedDelay = 30000, initialDelay = 30000)
    public void cleanExpiredReedits() {
        Path directory = properties.getStorageDirectory().toAbsolutePath().normalize();
        for (String storageId : mapper.cleanExpiredReedits(Instant.now())) {
            expiredReeditFiles.add(UUID.fromString(storageId));
        }
        expiredReeditFiles.removeIf(id -> deleteForRecovery(directory.resolve(id + ".bin")));
    }

    @TransactionalEventListener
    public void groupDissolved(GroupChangedEvent event) {
        if (!event.deleted()) return;
        Lock cleanupLock = coordinator.cleanupLock();
        // 解散已经提交，不等待其他群的大文件上传；忙碌时留给启动恢复。
        if (!cleanupLock.tryLock()) {
            log.warn("群组已解散，文件上传仍在进行，遗留附件将在启动时回收: {}", event.groupId());
            return;
        }
        try {
            // 提交后只清理已无引用的附件，不复用启动流程中的额度写入事务。
            removeOrphanedStoredFiles(properties.getStorageDirectory().toAbsolutePath().normalize());
        } catch (IOException | RuntimeException exception) {
            log.error("群组已解散，附件清理未完成，遗留文件将在启动时重试: {}", event.groupId(), exception);
        } finally {
            cleanupLock.unlock();
        }
    }

    private void recoverPreviousProcessUploads() throws IOException {
        Path root = properties.getStorageDirectory().toAbsolutePath().normalize();
        Path temporaryDirectory = root.resolve(".tmp");
        Files.createDirectories(temporaryDirectory);

        List<ChatFileUploadReservation> reservations = quotaService.findReservations();
        Map<UUID, ChatFileUploadReservation> reservationsById = new HashMap<>();
        Set<UUID> currentProcessReservations = new HashSet<>();
        for (ChatFileUploadReservation reservation : reservations) {
            reservationsById.put(reservation.id(), reservation);
            if (coordinator.processInstanceId().equals(reservation.processInstanceId())) {
                currentProcessReservations.add(reservation.id());
            }
        }

        Map<UUID, Boolean> releasableReservations = new HashMap<>();
        for (ChatFileUploadReservation reservation : reservations) {
            if (currentProcessReservations.contains(reservation.id())) continue;
            Path temporaryFile = temporaryDirectory.resolve(reservation.id() + ".part");
            releasableReservations.put(reservation.id(), deleteForRecovery(temporaryFile));
        }

        removeUnreservedTemporaryFiles(temporaryDirectory, reservationsById, currentProcessReservations);
        boolean orphanFilesRemoved = removeOrphanedStoredFiles(root);
        if (!orphanFilesRemoved) {
            log.warn("存在未能删除的群聊孤儿文件；保留上次进程的额度预留以便后续重试");
            return;
        }

        for (ChatFileUploadReservation reservation : reservations) {
            if (currentProcessReservations.contains(reservation.id())) continue;
            if (!Boolean.TRUE.equals(releasableReservations.get(reservation.id()))) {
                log.warn("群聊上传临时文件仍未清理，保留额度预留等待重试: {}", reservation.id());
                continue;
            }
            try {
                quotaService.release(reservation.id());
            } catch (RuntimeException exception) {
                log.error("无法释放群聊上传额度预留，记录保留等待重试: {}", reservation.id(), exception);
            }
        }
    }

    private void removeUnreservedTemporaryFiles(Path directory,
                                                Map<UUID, ChatFileUploadReservation> reservationsById,
                                                Set<UUID> currentProcessReservations) throws IOException {
        try (var paths = Files.list(directory)) {
            for (Path path : paths.filter(Files::isRegularFile).toList()) {
                Matcher matcher = TEMPORARY_FILE.matcher(path.getFileName().toString());
                if (!matcher.matches()) continue;
                UUID uploadId = UUID.fromString(matcher.group(1));
                if (currentProcessReservations.contains(uploadId) || reservationsById.containsKey(uploadId)) continue;
                deleteForRecovery(path);
            }
        }
    }

    private boolean removeOrphanedStoredFiles(Path root) throws IOException {
        boolean allRemoved = true;
        List<Path> batch = new ArrayList<>(STORED_FILE_CHECK_BATCH_SIZE);
        try (var paths = Files.list(root)) {
            var iterator = paths.filter(Files::isRegularFile).iterator();
            while (iterator.hasNext()) {
                Path path = iterator.next();
                if (!STORED_FILE.matcher(path.getFileName().toString()).matches()) continue;
                batch.add(path);
                if (batch.size() == STORED_FILE_CHECK_BATCH_SIZE) {
                    if (!removeOrphanedBatch(batch)) allRemoved = false;
                    batch.clear();
                }
            }
            if (!removeOrphanedBatch(batch)) allRemoved = false;
        }
        return allRemoved;
    }

    private boolean removeOrphanedBatch(List<Path> files) {
        if (files.isEmpty()) return true;
        // 清理会扫描整个存储目录；固定小批量查询避免逐文件往返，也不累积整个目录的路径。
        List<String> attachmentIds = files.stream().map(path -> {
            String name = path.getFileName().toString();
            return UUID.fromString(name.substring(0, name.lastIndexOf('.'))).toString();
        }).toList();
        Set<String> referenced = new HashSet<>(mapper.findExistingFileAttachmentIds(attachmentIds));
        boolean allRemoved = true;
        for (int index = 0; index < files.size(); index++) {
            if (!referenced.contains(attachmentIds.get(index)) && !deleteForRecovery(files.get(index))) allRemoved = false;
        }
        return allRemoved;
    }

    private boolean deleteForRecovery(Path path) {
        try {
            Files.deleteIfExists(path);
            return true;
        } catch (IOException exception) {
            log.warn("无法回收群聊上传文件，保留相关额度以便后续重试: {}", path.getFileName(), exception);
            return false;
        }
    }
}
