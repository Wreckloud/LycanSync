package com.lycansync.api.diagnostics.service;

import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.JsonToken;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.exc.StreamConstraintsException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.mapper.AccessLinkMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.OwnerSettingsService;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.diagnostics.mapper.DiagnosticReportMapper;
import com.lycansync.api.diagnostics.model.DiagnosticReportEntry;
import com.lycansync.api.group.exception.GroupException;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.zip.GZIPInputStream;

/**
 * 校验成员提交的诊断快照和自动摘要，并限制收件箱的写入和读取范围。
 *
 * @author Wreckloud
 * @since 2026-11-24
 */
@Service
@RequiredArgsConstructor
public class DiagnosticReportService {
    private static final int MAX_COMPRESSED_BYTES = 8 * 1024 * 1024;
    private static final int MAX_AUTOMATIC_BYTES = 512 * 1024;
    private static final int MAX_AUTOMATIC_JSON_BYTES = 16 * 1024;
    private static final String FAILURE_ID = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
    private static final Set<String> SHARE_STAGES = Set.of("selection", "capture", "publish", "running", "stop", "published");
    private static final Set<String> SHARE_SOURCES = Set.of("window", "monitor", "unknown");
    private static final List<String> SHARE_METRICS = List.of("firstFrameMs", "receivedFrames", "submittedFrames", "writeFailures");
    private static final Set<String> SUMMARY_FIELDS = Set.of(
            "capturedAt", "clientVersion", "sampleCount", "peakLossPercent", "peakJitterMs", "disconnectReason");
    private static final ObjectMapper SUMMARY_JSON = new ObjectMapper()
            .enable(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    private static final int MAX_JSON_BYTES = 40 * 1024 * 1024;
    private static final JsonFactory JSON = JsonFactory.builder().streamReadConstraints(
            StreamReadConstraints.builder().maxDocumentLength(MAX_JSON_BYTES).build()).build();
    private final DiagnosticReportMapper reports;
    private final OwnerSettingsService owners;
    private final AccessLinkMapper access;
    private final TransactionTemplate transactions;
    private final Semaphore uploads = new Semaphore(2);

    public enum ReportType { MANUAL, DAILY, SHARE_FAILURE }

    public void receive(AuthenticatedUser user, InputStream body, ReportType type) throws IOException {
        if (!uploads.tryAcquire()) throw new GroupException(HttpStatus.TOO_MANY_REQUESTS, ApiErrorCode.INVALID_REQUEST, "其他日志正在上传，请稍后重试。");
        try {
            int limit = switch (type) {
                case MANUAL -> MAX_COMPRESSED_BYTES;
                case DAILY -> MAX_AUTOMATIC_BYTES;
                case SHARE_FAILURE -> MAX_AUTOMATIC_JSON_BYTES;
            };
            byte[] gzip = body.readNBytes(limit + 1);
            if (gzip.length > limit) throw tooLarge();
            ValidatedSummary summary = type == ReportType.MANUAL ? null : validateSummary(gzip, type);
            long size = summary == null ? validate(gzip) : summary.bytes();
            UUID failureId = summary == null ? null : summary.failureId();
            // 网络读取和格式校验完成后才占用数据库连接；写入与轮换一起提交。
            transactions.executeWithoutResult(status -> {
                if (!Boolean.TRUE.equals(access.lockInitialization())) throw new GroupException(HttpStatus.CONFLICT,
                        ApiErrorCode.INVALID_REQUEST, "服务器尚未完成首次激活");
                if (type == ReportType.DAILY && reports.claimAutomaticUpload(user.id()) == 0) return;
                reports.expire();
                if (failureId != null) {
                    if (reports.hasShareFailure(user.id(), failureId)) return;
                    if (reports.recentShareFailure(user.id())) throw new GroupException(HttpStatus.TOO_MANY_REQUESTS,
                            ApiErrorCode.INVALID_REQUEST, "共享故障摘要提交过于频繁，请稍后重试。");
                }
                reports.insert(UUID.randomUUID(), user.id(), size, gzip, type != ReportType.MANUAL, failureId);
                reports.prune(user.id());
                reports.pruneOldest();
                // 手动报告占满收件箱时不能确认送达，否则客户端会丢弃唯一的故障副本。
                if (failureId != null && !reports.hasShareFailure(user.id(), failureId)) {
                    throw new GroupException(HttpStatus.TOO_MANY_REQUESTS, ApiErrorCode.INVALID_REQUEST, "诊断收件箱已满，请稍后重试。");
                }
            });
        } finally { uploads.release(); }
    }

    @Scheduled(fixedDelay = 3600000, initialDelay = 3600000)
    public void pruneExpired() {
        reports.expire();
        reports.expireAutomaticClaims();
    }

    private record ValidatedSummary(int bytes, UUID failureId) {}

    private ValidatedSummary validateSummary(byte[] gzip, ReportType type) {
        try (var input = new GZIPInputStream(new ByteArrayInputStream(gzip))) {
            byte[] text = input.readNBytes(MAX_AUTOMATIC_JSON_BYTES + 1);
            if (text.length > MAX_AUTOMATIC_JSON_BYTES) throw tooLarge();
            JsonNode root = SUMMARY_JSON.readTree(text);
            if (root == null || !root.isObject() || root.size() != 4
                    || !"lycansync-diagnostics".equals(root.path("kind").asText())
                    || !root.path("schemaVersion").isIntegralNumber() || root.path("schemaVersion").asInt() != 15
                    || !root.path("samples").isArray() || !root.path("samples").isEmpty()) throw invalid();
            if (type == ReportType.SHARE_FAILURE) {
                return new ValidatedSummary(text.length, validateShareFailure(root.path("shareFailure")));
            }
            JsonNode summary = root.path("automaticSummary");
            if (!summary.isObject() || summary.size() != SUMMARY_FIELDS.size()) throw invalid();
            for (String field : SUMMARY_FIELDS) if (!summary.has(field)) throw invalid();
            if (!summary.path("capturedAt").asText().matches("[0-9T:.Z+-]{20,30}")
                    || !summary.path("clientVersion").asText().matches("[0-9][0-9A-Za-z.+-]{0,31}")
                    || !summary.path("sampleCount").isIntegralNumber()
                    || summary.path("sampleCount").asInt() < 1 || summary.path("sampleCount").asInt() > 900
                    || !optionalMetric(summary.path("peakLossPercent"), 100)
                    || !optionalMetric(summary.path("peakJitterMs"), Double.MAX_VALUE)
                    || !(summary.path("disconnectReason").isNull()
                        || summary.path("disconnectReason").asText().matches("[A-Z_]{1,64}"))) throw invalid();
            return new ValidatedSummary(text.length, null);
        } catch (IOException e) { throw invalid(); }
    }

    private UUID validateShareFailure(JsonNode failure) {
        JsonNode events = failure.path("events");
        String id = failure.path("id").asText();
        boolean followUp = failure.has("previousId");
        if (!failure.isObject() || failure.size() != (followUp ? 4 : 3) || !id.matches(FAILURE_ID)
                || (followUp && !failure.path("previousId").asText().matches(FAILURE_ID))
                || !failure.path("clientVersion").asText().matches("[0-9]{1,8}[.][0-9]{1,8}[.][0-9]{1,8}")
                || !events.isArray() || events.isEmpty() || events.size() > 8
                || (!followUp && "published".equals(events.get(0).path("stage").asText()))) throw invalid();
        for (JsonNode event : events) {
            if (!event.isObject() || event.size() != 5 + SHARE_METRICS.size()
                    || !event.path("time").asText().matches("[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z")
                    || !SHARE_STAGES.contains(event.path("stage").asText())
                    || !SHARE_SOURCES.contains(event.path("source").asText())
                    || !event.path("afterRestart").isBoolean()
                    || !event.path("code").isTextual() || !event.path("code").asText().matches("[a-zA-Z][a-zA-Z0-9]{0,63}")
                    || "published".equals(event.path("stage").asText()) != "published".equals(event.path("code").asText())) throw invalid();
            for (String field : SHARE_METRICS) {
                JsonNode metric = event.path(field);
                if (!metric.isNull() && (!metric.isIntegralNumber() || !optionalMetric(metric, Integer.MAX_VALUE))) throw invalid();
            }
        }
        return UUID.fromString(id);
    }

    private static boolean optionalMetric(JsonNode metric, double max) {
        return metric.isNull() || metric.isNumber() && metric.asDouble() >= 0 && metric.asDouble() <= max;
    }

    private long validate(byte[] gzip) {
        try (var input = new GZIPInputStream(new ByteArrayInputStream(gzip)); var parser = JSON.createParser(input)) {
            if (parser.nextToken() != JsonToken.START_OBJECT) throw invalid();
            boolean kind = false;
            boolean samples = false;
            while (parser.nextToken() == JsonToken.FIELD_NAME) {
                String name = parser.currentName();
                JsonToken value = parser.nextToken();
                if ("kind".equals(name)) kind = value == JsonToken.VALUE_STRING && "lycansync-diagnostics".equals(parser.getText());
                if ("samples".equals(name)) samples = value == JsonToken.START_ARRAY;
                parser.skipChildren();
            }
            if (!kind || !samples || parser.currentToken() != JsonToken.END_OBJECT || parser.nextToken() != null) throw invalid();
            long size = parser.currentLocation().getByteOffset();
            if (size <= 0) throw invalid();
            if (size > MAX_JSON_BYTES) throw tooLarge();
            return size;
        } catch (StreamConstraintsException e) { throw tooLarge(); }
        catch (IOException e) { throw invalid(); }
    }

    public List<DiagnosticReportEntry> list(AuthenticatedUser user) {
        owners.requireOwner(user);
        return reports.list();
    }

    public byte[] download(AuthenticatedUser user, UUID id) {
        owners.requireOwner(user);
        return reports.content(id).orElseThrow(() -> new GroupException(HttpStatus.NOT_FOUND,
                ApiErrorCode.INVALID_REQUEST, "报告已移除，请刷新列表。"));
    }

    private static GroupException invalid() {
        return new GroupException(HttpStatus.BAD_REQUEST, ApiErrorCode.INVALID_REQUEST, "诊断报告格式无效。");
    }
    private static GroupException tooLarge() {
        return new GroupException(HttpStatus.PAYLOAD_TOO_LARGE, ApiErrorCode.INVALID_REQUEST, "报告超过上传上限，可导出文件。");
    }
}
