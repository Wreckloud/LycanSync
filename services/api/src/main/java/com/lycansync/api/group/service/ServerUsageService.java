package com.lycansync.api.group.service;

import com.lycansync.api.chat.event.ChatFileStored;
import com.lycansync.api.group.dto.ServerManagement;
import com.lycansync.api.group.mapper.ServerUsageMapper;
import jakarta.annotation.PreDestroy;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.HashSet;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;

/**
 * 在内存中汇总当天变化。统计写库不占用聊天、下载和媒体请求的事务。
 * @author Wreckloud
 * @since 2026-12-24
 */
@Service
@RequiredArgsConstructor
@Slf4j
public class ServerUsageService {
    private static final ZoneId ZONE = ZoneId.of("Asia/Shanghai");
    private final Clock clock;
    private final ServerUsageMapper mapper;
    private final TransactionTemplate transactions;
    private final TreeMap<LocalDate, Counts> pending = new TreeMap<>();
    private final Set<UUID> seen = new HashSet<>();
    private LocalDate current;
    private LocalDate cleaned;
    private ServerManagement.Media media;
    private volatile boolean failed;

    private static final class Counts {
        final Set<UUID> users = new HashSet<>();
        long uploads;
        long downloads;
        Integer voice;
        Integer shares;

        void peak(int connected, int sharing) {
            if (voice == null || connected > voice) voice = connected;
            if (shares == null || sharing > shares) shares = sharing;
        }
    }

    private LocalDate today() {
        return LocalDate.ofInstant(clock.instant(), ZONE);
    }

    public void active(UUID user) {
        synchronized (pending) {
            LocalDate day = today();
            if (!day.equals(current)) {
                current = day;
                seen.clear();
            }
            if (seen.add(user)) pending.computeIfAbsent(day, key -> new Counts()).users.add(user);
        }
    }

    @TransactionalEventListener
    public void uploaded(ChatFileStored file) {
        synchronized (pending) {
            pending.computeIfAbsent(today(), key -> new Counts()).uploads += file.bytes();
        }
    }

    public void downloaded(long bytes) {
        synchronized (pending) {
            pending.computeIfAbsent(today(), key -> new Counts()).downloads += bytes;
        }
    }

    public void sample(int voice, int shares) {
        synchronized (pending) {
            Instant now = clock.instant();
            if (media == null || media.voice() != voice || media.shares() != shares
                    || !LocalDate.ofInstant(media.sampledAt(), ZONE).equals(today())) {
                pending.computeIfAbsent(today(), key -> new Counts()).peak(voice, shares);
            }
            media = new ServerManagement.Media(voice, shares, now);
        }
    }

    public ServerManagement.Media latest() {
        synchronized (pending) {
            return media != null && media.sampledAt().isAfter(clock.instant().minusSeconds(60)) ? media : null;
        }
    }

    public boolean pendingRetry() {
        return failed;
    }

    @PreDestroy
    @Scheduled(fixedDelay = 60_000, initialDelay = 60_000)
    public synchronized void flush() {
        // 只在交换批次时持有计数锁，慢查询不会阻塞请求线程。
        var batch = new TreeMap<LocalDate, Counts>();
        synchronized (pending) {
            batch.putAll(pending);
            pending.clear();
        }
        LocalDate today = today();
        if (batch.isEmpty() && today.equals(cleaned)) return;
        try {
            transactions.executeWithoutResult(status -> {
                batch.forEach((day, counts) -> {
                    if (!counts.users.isEmpty()) mapper.active(day, counts.users);
                    mapper.accumulate(day, counts.uploads, counts.downloads, counts.voice, counts.shares);
                });
                if (!today.equals(cleaned)) mapper.forgetBefore(today);
            });
            cleaned = today;
            failed = false;
        } catch (RuntimeException exception) {
            synchronized (pending) {
                batch.forEach((day, counts) -> {
                    Counts next = pending.computeIfAbsent(day, key -> new Counts());
                    next.users.addAll(counts.users);
                    next.uploads += counts.uploads;
                    next.downloads += counts.downloads;
                    if (counts.voice != null) next.peak(counts.voice, counts.shares);
                });
            }
            if (!failed) log.warn("服务器用量汇总失败，保留待写入数据：{}", exception.getClass().getSimpleName());
            failed = true;
        }
    }
}
