package com.lycansync.api.diagnostics.service;

import com.lycansync.api.auth.mapper.AccessLinkMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.OwnerSettingsService;
import com.lycansync.api.diagnostics.mapper.DiagnosticReportMapper;
import com.lycansync.api.diagnostics.service.DiagnosticReportService.ReportType;
import com.lycansync.api.group.exception.GroupException;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.TransactionStatus;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.zip.GZIPOutputStream;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.*;

/**
 * 共享故障摘要的内容限制和送达确认。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
class DiagnosticReportServiceTest {
    private final DiagnosticReportMapper reports = mock(DiagnosticReportMapper.class);
    private final AccessLinkMapper access = mock(AccessLinkMapper.class);
    private final TransactionTemplate transactions = mock(TransactionTemplate.class);
    private final DiagnosticReportService service = new DiagnosticReportService(reports, mock(OwnerSettingsService.class), access, transactions);
    private final AuthenticatedUser member = new AuthenticatedUser(UUID.randomUUID(), "成员", false);
    private final UUID id = UUID.randomUUID();
    private final String report = """
            {"kind":"lycansync-diagnostics","schemaVersion":15,"samples":[],
             "shareFailure":{"id":"%s","clientVersion":"0.9.10","events":[
             {"time":"2026-12-17T06:13:01.000Z","source":"monitor","stage":"capture","code":"nativeVideoFirstFrameTimeout",
              "firstFrameMs":null,"receivedFrames":0,"submittedFrames":0,"writeFailures":0,"afterRestart":false}]}}
            """.formatted(id);

    private void submit(String text) throws IOException {
        var bytes = new ByteArrayOutputStream();
        try (var gzip = new GZIPOutputStream(bytes)) { gzip.write(text.getBytes(StandardCharsets.UTF_8)); }
        service.receive(member, new ByteArrayInputStream(bytes.toByteArray()), ReportType.SHARE_FAILURE);
    }

    @Test
    void rejectsPrivateFieldsAndOversizedEventsBeforeTransaction() {
        assertThrows(GroupException.class, () -> submit(report.replace("\"source\"", "\"title\":\"private\",\"source\"")));
        assertThrows(GroupException.class, () -> submit(report.replace("nativeVideoFirstFrameTimeout", "private path")));
        assertThrows(GroupException.class, () -> submit(report.replace("[]", "[{}]")));
        assertThrows(GroupException.class, () -> submit(report + " ".repeat(16384)));
        verifyNoInteractions(transactions);
    }

    @Test
    void successfulRetryMustReferenceAnEarlierFailure() throws IOException {
        String recovery = report.replace("nativeVideoFirstFrameTimeout", "published").replace("capture", "published");
        assertThrows(GroupException.class, () -> submit(recovery));
        submit(recovery.replace("\"events\":", "\"previousId\":\"" + UUID.randomUUID() + "\",\"events\":"));
        verify(transactions).executeWithoutResult(any());
    }

    @Test
    void onlyAcknowledgesRetainedReportsAndDeduplicatesRetries() throws IOException {
        when(access.lockInitialization()).thenReturn(true);
        doAnswer(call -> {
            call.<Consumer<TransactionStatus>>getArgument(0).accept(new SimpleTransactionStatus());
            return null;
        }).when(transactions).executeWithoutResult(any());
        when(reports.hasShareFailure(member.id(), id)).thenReturn(false, true, true);
        submit(report);
        submit(report);
        verify(reports).insert(any(), eq(member.id()), anyLong(), any(), eq(true), eq(id));
        verify(reports, never()).claimAutomaticUpload(any());
        when(reports.hasShareFailure(member.id(), id)).thenReturn(false);
        when(reports.recentShareFailure(member.id())).thenReturn(true, false);
        assertThrows(GroupException.class, () -> submit(report));
        assertThrows(GroupException.class, () -> submit(report));
        verify(reports, times(2)).pruneOldest();
    }
}
