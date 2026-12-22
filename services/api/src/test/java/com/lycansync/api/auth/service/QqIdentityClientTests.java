package com.lycansync.api.auth.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.QqConfiguration;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verify;

/**
 * 验证 QQ 身份、跨应用标识和头像导入。
 *
 * @author Wreckloud
 * @since 2026-11-21
 */
class QqIdentityClientTests {
    private static final URI WEBSITE = URI.create("https://graph.qq.com/oauth2.0/me?fmt=json&access_token=abcdefghijklmnop");
    private static final URI CROSS_APP = URI.create(WEBSITE + "&unionid=1");
    private static final String IDENTITY = "\"client_id\":\"12345\",\"openid\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"";
    private static final String UNION_ID = "Ab9_".repeat(9);
    private static final String LARGE = "https://q.qlogo.cn/large";
    private static final String SMALL = "https://q.qlogo.cn/small";
    private final List<String> downloads = new ArrayList<>();

    private final QqIdentityClient client = spy(new QqIdentityClient(new ObjectMapper()));
    private final QqConfiguration settings = new QqConfiguration(true, "12345", "test",
            "https://example.com/api/auth/qq/callback");

    @AfterEach
    void close() {
        client.close();
    }

    private String exchange(String large, String small, String valid) throws Exception {
        mockProfile(large, small, valid);
        return client.exchange("test", settings).avatar();
    }

    private void mockProfile(String large, String small, String valid) throws Exception {
        var png = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(32, 32, BufferedImage.TYPE_INT_RGB), "png", png);
        doAnswer(call -> {
            URI uri = call.getArgument(0);
            if ("q.qlogo.cn".equals(uri.getHost())) {
                assertEquals(512 * 1024, (int) call.getArgument(1));
                downloads.add(uri.toString());
                return uri.toString().equals(valid) ? png.toByteArray() : new byte[]{1, 2, 3};
            }
            String body = switch (uri.getPath()) {
                case "/oauth2.0/token" -> "{\"access_token\":\"abcdefghijklmnop\"}";
                case "/oauth2.0/me" -> "{\"client_id\":\"12345\",\"openid\":\"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\"}";
                case "/user/get_user_info" -> "{\"ret\":0,\"nickname\":\"test\",\"figureurl_qq_2\":\"" + large
                        + "\",\"figureurl_qq_1\":\"" + small + "\"}";
                default -> throw new AssertionError(uri.getPath());
            };
            return body.getBytes(StandardCharsets.UTF_8);
        }).when(client).fetch(any(URI.class), anyInt());
    }

    @Test
    void androidOnlyQueriesVerifiedCrossAppIdentity() throws Exception {
        doReturn(("{" + IDENTITY + ",\"unionid\":\"" + UNION_ID + "\"}").getBytes(StandardCharsets.UTF_8))
                .when(client).fetch(any(URI.class), anyInt());
        assertEquals(UNION_ID, client.androidUnionId("abcdefghijklmnop", "12345"));
        verify(client).fetch(CROSS_APP, 64 * 1024);
        verify(client).fetch(any(URI.class), anyInt());
        assertThrows(AuthException.class, () -> client.androidUnionId("abcdefghijklmnop", "98765"));
    }

    @Test
    void androidCannotUseWebsiteFallbackOrUnverifiedIdentity() throws Exception {
        assertThrows(AuthException.class, () -> client.androidUnionId("invalid", "12345"));
        verify(client, never()).fetch(any(URI.class), anyInt());
        for (String body : List.of("{\"error\":100048}", "{" + IDENTITY + "}",
                "{" + IDENTITY + ",\"unionid\":null}",
                "{" + IDENTITY + ",\"unionid\":\"short\"}",
                "{" + IDENTITY.replace("aaaa", "zzzz") + ",\"unionid\":\"" + UNION_ID + "\"}")) {
            doReturn(body.getBytes(StandardCharsets.UTF_8)).when(client).fetch(any(URI.class), anyInt());
            assertThrows(AuthException.class, () -> client.androidUnionId("abcdefghijklmnop", "12345"));
        }
        verify(client, never()).fetch(WEBSITE, 64 * 1024);
    }

    @Test
    void readsUnionIdWithoutExtraRequestOrCaseConversion() throws Exception {
        mockProfile("", "", "");
        doReturn(("{" + IDENTITY + ",\"unionid\":\"" + UNION_ID + "\"}").getBytes(StandardCharsets.UTF_8))
                .when(client).fetch(CROSS_APP, 64 * 1024);
        var identity = client.exchange("test", settings);
        assertEquals("A".repeat(32), identity.openId());
        assertEquals(UNION_ID, identity.unionId());
        assertEquals("Identity[redacted]", identity.toString());
        verify(client, never()).fetch(WEBSITE, 64 * 1024);
    }

    @Test
    void onlyMissingPermissionRetriesWithOriginalWebsiteQuery() throws Exception {
        mockProfile("", "", "");
        doReturn("{\"error\":100048}".getBytes(StandardCharsets.UTF_8)).when(client).fetch(CROSS_APP, 64 * 1024);
        assertNull(client.exchange("test", settings).unionId());
        verify(client).fetch(WEBSITE, 64 * 1024);
        verify(client).fetch(CROSS_APP, 64 * 1024);
    }

    @Test
    void invalidIdentityCannotFallBackToAnotherWebsiteQuery() throws Exception {
        mockProfile("", "", "");
        for (String body : List.of("{" + IDENTITY + ",\"error\":100016}",
                "{" + IDENTITY.replace("12345", "98765") + "}",
                "{" + IDENTITY + ",\"unionid\":123}",
                "{" + IDENTITY + ",\"unionid\":\"short\"}",
                "{" + IDENTITY + ",\"unionid\":\"" + "x".repeat(65) + "\"}")) {
            doReturn(body.getBytes(StandardCharsets.UTF_8)).when(client).fetch(CROSS_APP, 64 * 1024);
            assertThrows(AuthException.class, () -> client.exchange("test", settings));
        }
        verify(client, never()).fetch(WEBSITE, 64 * 1024);
    }

    @Test
    void identityChecksStillHaveFourSlotsAndReleaseThemAfterFailure() throws Exception {
        var started = new CountDownLatch(4);
        var release = new CountDownLatch(1);
        doAnswer(call -> {
            started.countDown();
            release.await(5, TimeUnit.SECONDS);
            return new byte[0];
        }).when(client).fetch(any(URI.class), anyInt());
        var callers = Executors.newFixedThreadPool(4);
        try {
            for (int i = 0; i < 4; i++) callers.submit(() -> client.exchange("test", settings));
            assertTrue(started.await(2, TimeUnit.SECONDS));
            var busy = assertThrows(AuthException.class, () -> client.exchange("test", settings));
            assertEquals("授权服务繁忙，请重新登录", busy.getMessage());
            assertThrows(AuthException.class, () -> client.androidUnionId("abcdefghijklmnop", "12345"));
        } finally {
            release.countDown();
            callers.shutdown();
        }
        assertTrue(callers.awaitTermination(2, TimeUnit.SECONDS));
        assertEquals(DefaultAvatar.value(), exchange("", "", ""));
    }

    @Test
    void slowAvatarsShareOneDeadlineAndDoNotBlockAnotherIdentity() throws Exception {
        mockProfile(LARGE, SMALL, "");
        var started = new CountDownLatch(4);
        var release = new CountDownLatch(1);
        doAnswer(call -> {
            started.countDown();
            release.await(10, TimeUnit.SECONDS);
            return new byte[0];
        }).when(client).fetch(URI.create(LARGE), 512 * 1024);
        var callers = Executors.newFixedThreadPool(5);
        try {
            var pending = new ArrayList<Future<QqIdentityClient.Identity>>();
            for (int i = 0; i < 4; i++) pending.add(callers.submit(() -> client.exchange("test", settings)));
            assertTrue(started.await(2, TimeUnit.SECONDS));
            var fifth = callers.submit(() -> client.exchange("test", settings));
            assertEquals(DefaultAvatar.value(), fifth.get(1, TimeUnit.SECONDS).avatar());
            for (var identity : pending) assertEquals(DefaultAvatar.value(), identity.get(4, TimeUnit.SECONDS).avatar());
            assertTrue(downloads.isEmpty());
        } finally {
            release.countDown();
            callers.shutdownNow();
        }
    }

    @Test
    void unexpectedAvatarFailureKeepsVerifiedIdentity() throws Exception {
        mockProfile(LARGE, SMALL, "");
        doAnswer(call -> { throw new IllegalStateException("image"); })
                .when(client).fetch(URI.create(LARGE), 512 * 1024);
        var identity = client.exchange("test", settings);
        assertEquals("test", identity.nickname());
        assertEquals(DefaultAvatar.value(), identity.avatar());
    }

    @Test
    void importsSmallAvatarAfterInvalidLargeImage() throws Exception {
        assertNotEquals(DefaultAvatar.value(), exchange(LARGE, SMALL, SMALL));
        assertEquals(List.of(LARGE, SMALL), downloads);
    }

    @Test
    void usesValidLargeAvatarImmediately() throws Exception {
        assertNotEquals(DefaultAvatar.value(), exchange(LARGE, SMALL, LARGE));
        assertEquals(List.of(LARGE), downloads);
    }

    @Test
    void usesRegistrationDefaultWhenBothReferencesAreIdenticalAndBroken() throws Exception {
        assertEquals(DefaultAvatar.value(), exchange(LARGE, LARGE, ""));
        assertEquals(List.of(LARGE), downloads);
    }

    @Test
    void importsLegacyHttpAvatarOverHttpsWithTheSamePathAndQuery() throws Exception {
        String httpAvatar = "http://q.qlogo.cn/qqapp/12345/test%2Fid/40?key=test%2Fkey";
        String httpsAvatar = "https://q.qlogo.cn/qqapp/12345/test%2Fid/40?key=test%2Fkey";
        assertNotEquals(DefaultAvatar.value(), exchange("http://q.qlogo.cn/large", httpAvatar, httpsAvatar));
        assertEquals(List.of(LARGE, httpsAvatar), downloads);
    }

    @Test
    void skipsUntrustedHttpAvatarUrls() throws Exception {
        assertEquals(DefaultAvatar.value(), exchange("http://q.qlogo.cn.example.test/large",
                "http://user@q.qlogo.cn/small", ""));
        assertEquals(List.of(), downloads);
    }
}
