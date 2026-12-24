package com.lycansync.api.auth.service;

import com.lycansync.api.auth.config.QqLoginProperties;
import com.lycansync.api.auth.mapper.QqConfigurationMapper;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.mapper.AccessLinkMapper;
import com.lycansync.api.auth.mapper.AuthMapper;
import com.lycansync.api.auth.mapper.QqIdentityMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.common.error.ApiErrorCode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionCallback;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.UUID;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * QQ 授权的浏览器绑定、一次性交付与老账号关联边界。
 *
 * @author Wreckloud
 * @since 2026-11-03
 */
class QqLoginServiceTests {
    private static final Instant NOW = Instant.parse("2026-11-03T00:00:00Z");
    private static final String VERIFIER = "v".repeat(43);
    private static final String OPEN_ID = "A".repeat(32);
    private static final String UNION_ID = "Ab9_".repeat(9);
    private final QqConfigurationMapper configurations = mock(QqConfigurationMapper.class);
    private final QqLoginProperties settings = new QqLoginProperties();
    private final QqIdentityClient client = mock(QqIdentityClient.class);
    private final QqIdentityMapper identities = mock(QqIdentityMapper.class);
    private final AuthMapper users = mock(AuthMapper.class);
    private final AccessLinkMapper access = mock(AccessLinkMapper.class);
    private final AuthService sessions = mock(AuthService.class);
    private final TransactionTemplate transactions = mock(TransactionTemplate.class);
    private final QqConfigurationService qq = new QqConfigurationService(settings, configurations);
    private final AccessLinkService invitations = mock(AccessLinkService.class);
    private QqLoginService service;

    @BeforeEach
    void setup() {
        settings.setEnabled(true); settings.setAppId("1234567"); settings.setAppKey("test-key");
        settings.setCallbackUrl("https://example.com/api/auth/qq/callback");
        when(access.lockInitialization()).thenReturn(true);
        when(client.exchange(eq("test-code"), any())).thenReturn(new QqIdentityClient.Identity(OPEN_ID, null, "来自 QQ 的昵称", DefaultAvatar.value()));
        when(identities.insert(anyString(), anyString(), any(), any(), anyString(), any())).thenReturn(1);
        when(sessions.issueSession(any(), anyString())).thenAnswer(invocation -> invocation.getArgument(1));
        when(transactions.execute(any())).thenAnswer(invocation ->
                ((TransactionCallback<?>) invocation.getArgument(0)).doInTransaction(new SimpleTransactionStatus()));
        doAnswer(invocation -> { ((Consumer<org.springframework.transaction.TransactionStatus>) invocation.getArgument(0))
                .accept(new SimpleTransactionStatus()); return null; }).when(transactions).executeWithoutResult(any());
        service = new QqLoginService(qq, client, identities, users, access, sessions,
                transactions, Clock.fixed(NOW, ZoneOffset.UTC), invitations);
    }

    @Test
    void androidUsesOnlyTheConfiguredMobileAppAndLinkedWebsiteAccount() {
        settings.setAndroidAppId("7654321");
        assertThat(qq.loginMethods().androidAppId()).isEqualTo("7654321");
        var owner = new AuthUser(UUID.randomUUID(), "服主", "", true, "", NOW);
        when(client.androidUnionId(VERIFIER, "7654321")).thenReturn(UNION_ID);
        when(identities.findLinkedUserId("1234567", UNION_ID)).thenReturn(owner.id().toString());
        when(users.findUserProfile(owner.id())).thenReturn(owner);
        var response = service.androidLogin(VERIFIER, null);
        assertThat(response.user()).isEqualTo(owner);
        assertThat(response.newAccount()).isFalse();
        assertThat(response.sessionToken()).isNotEqualTo(VERIFIER).hasSize(43);
        verify(sessions).issueSession(owner, response.sessionToken());
        verifyNoInteractions(invitations);
    }

    @Test
    void disabledMisconfiguredOrAlreadySignedInCannotStartAndroidLogin() {
        for (String id : new String[]{"", "invalid", settings.getAppId()}) {
            settings.setAndroidAppId(id);
            assertThat(qq.loginMethods().androidAppId()).isEmpty();
            assertThatThrownBy(() -> service.androidLogin(VERIFIER, null)).isInstanceOf(AuthException.class);
        }
        settings.setAndroidAppId("7654321");
        var user = new AuthenticatedUser(UUID.randomUUID(), "用户", false);
        assertThatThrownBy(() -> service.androidLogin(VERIFIER, user)).hasMessageContaining("退出当前账号");
        settings.setEnabled(false);
        assertThat(qq.loginMethods().androidAppId()).isEmpty();
        assertThatThrownBy(() -> service.androidLogin(VERIFIER, null)).isInstanceOf(AuthException.class);
        verifyNoInteractions(client, sessions, identities, transactions);
    }

    @Test
    void failedVerificationNeverStartsALoginTransaction() {
        settings.setAndroidAppId("7654321");
        var failure = new AuthException(HttpStatus.BAD_GATEWAY, ApiErrorCode.AUTH_SERVICE_UNAVAILABLE, "授权已过期");
        when(client.androidUnionId(VERIFIER, "7654321")).thenThrow(failure);
        assertThatThrownBy(() -> service.androidLogin(VERIFIER, null)).isSameAs(failure);
        verifyNoInteractions(transactions, identities, users, sessions);
    }

    @Test
    void androidLoginCannotBypassActivationOrAccountRestrictions() {
        settings.setAndroidAppId("7654321");
        when(client.androidUnionId(VERIFIER, "7654321")).thenReturn(UNION_ID);
        when(access.lockInitialization()).thenReturn(false, true);
        assertThatThrownBy(() -> service.androidLogin(VERIFIER, null)).hasMessageContaining("首次激活");
        verifyNoInteractions(identities, users, sessions);

        var member = new AuthUser(UUID.randomUUID(), "成员", "", false, "", NOW);
        when(identities.findLinkedUserId("1234567", UNION_ID)).thenReturn(member.id().toString());
        when(users.findUserProfile(member.id())).thenReturn(member);
        var denied = new AuthException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "账号已封禁");
        when(sessions.issueSession(eq(member), anyString())).thenThrow(denied);
        assertThatThrownBy(() -> service.androidLogin(VERIFIER, null)).isSameAs(denied);
    }

    @Test
    void missingLinkRequiresWebsiteLoginWithoutCreatingAnAccount() {
        settings.setAndroidAppId("7654321");
        when(client.androidUnionId(VERIFIER, "7654321")).thenReturn(UNION_ID);
        assertThatThrownBy(() -> service.androidLogin(VERIFIER, null)).isInstanceOfSatisfying(AuthException.class,
                error -> assertThat(error.getCode()).isEqualTo(ApiErrorCode.QQ_WEBSITE_LOGIN_REQUIRED));
        verify(access).lockInitialization();
        verify(identities).findLinkedUserId("1234567", UNION_ID);
        verifyNoInteractions(invitations, users, sessions);
    }

    @Test
    void websiteConfigurationChangedWhileVerifyingAndroidGrantStopsLogin() {
        settings.setAndroidAppId("7654321");
        when(client.androidUnionId(VERIFIER, "7654321")).thenAnswer(call -> {
            settings.setAppId("8888888");
            return UNION_ID;
        });
        assertThatThrownBy(() -> service.androidLogin(VERIFIER, null)).hasMessageContaining("配置已更新");
        verifyNoInteractions(identities, users, sessions);
    }

    @Test
    void onlyCompletedIdentityExchangeUpdatesTheLastAuthorization() {
        assertThat(qq.lastAuthorization()).isNull();
        ready(start(false, null));
        assertThat(qq.lastAuthorization()).isEqualTo(new QqConfigurationService.Authorization(true, NOW));
        var canceled = start(false, null);
        var proof = service.authorize(canceled.request(), null).browserProof();
        service.callback(canceled.request(), proof, null, "access_denied");
        assertThat(qq.lastAuthorization().successful()).isTrue();
        when(client.exchange(eq("test-code"), any()))
                .thenThrow(new AuthException(HttpStatus.TOO_MANY_REQUESTS, ApiErrorCode.AUTH_RATE_LIMITED, "服务繁忙"))
                .thenThrow(new AuthException(HttpStatus.BAD_GATEWAY, ApiErrorCode.AUTH_SERVICE_UNAVAILABLE, "身份验证失败"));
        ready(start(false, null));
        assertThat(qq.lastAuthorization().successful()).isTrue();
        ready(start(false, null));
        assertThat(qq.lastAuthorization()).isEqualTo(new QqConfigurationService.Authorization(false, NOW));
        verifyNoInteractions(users, sessions, identities, invitations, transactions);
    }

    @Test
    void oldCallbackCannotReplaceAuthorizationOfNewConfiguration() {
        var old = start(false, null);
        when(client.exchange(eq("test-code"), any())).thenAnswer(call -> {
            qq.resetAuthorization();
            qq.recordAuthorization(qq.revision(), false, NOW);
            return new QqIdentityClient.Identity(OPEN_ID, null, "来自 QQ 的昵称", DefaultAvatar.value());
        });
        ready(old);
        assertThat(qq.lastAuthorization().successful()).isFalse();
    }

    private QqLoginService.Start start(boolean binding, AuthenticatedUser user) {
        return service.start(AuthSecrets.hash(VERIFIER), true, binding, user);
    }

    private void ready(QqLoginService.Start start) {
        var authorization = service.authorize(start.request(), null);
        service.callback(start.request(), authorization.browserProof(), "test-code", null);
    }

    @Test
    void callbackRequiresBothStateAndOriginalBrowserAndCannotBeReplayed() {
        var start = start(false, null);
        var authorization = service.authorize(start.request(), null);
        assertThat(authorization.url()).startsWith("https://graph.qq.com/oauth2.0/authorize?");
        assertThatThrownBy(() -> service.callback(start.request(), "x".repeat(43), "test-code", null)).isInstanceOf(AuthException.class);
        verifyNoInteractions(client);
        service.callback(start.request(), authorization.browserProof(), "test-code", null);
        assertThatThrownBy(() -> service.callback(start.request(), authorization.browserProof(), "test-code", null)).isInstanceOf(AuthException.class);
        verify(client, times(1)).exchange(eq("test-code"), any());
        assertThat(service.result(start.request(), authorization.browserProof()).ready()).isTrue();
    }

    @Test
    void unexpectedExchangeFailureEndsTheFlowWithoutExposingDetails() {
        var start = start(false, null);
        var authorization = service.authorize(start.request(), null);
        when(client.exchange(eq("test-code"), any())).thenThrow(new IllegalStateException("private"));
        service.callback(start.request(), authorization.browserProof(), "test-code", null);
        var result = service.result(start.request(), authorization.browserProof());
        assertThat(result.ready()).isFalse();
        assertThat(result.error()).isEqualTo("无法完成 QQ 身份验证，请重新授权");
        assertThatThrownBy(() -> service.exchange(start.request(), VERIFIER)).isInstanceOf(AuthException.class);
        verifyNoInteractions(sessions);
    }

    @Test
    void exchangeRequiresOriginalVerifierAndNewAccountIsNeverAdministrator() {
        var start = start(false, null); ready(start);
        assertThatThrownBy(() -> service.exchange(start.request(), "x".repeat(43))).isInstanceOf(AuthException.class);
        verifyNoInteractions(users);
        var response = service.exchange(start.request(), VERIFIER);
        assertThat(response.user().administrator()).isFalse();
        assertThat(response.newAccount()).isTrue();
        assertThat(response.user().nickname()).isEqualTo("来自 QQ 的昵称");
        assertThat(response.sessionToken()).matches("[A-Za-z0-9_-]{43}");
        verify(identities).insert(eq("1234567"), eq(OPEN_ID), isNull(), eq(response.user().id()), anyString(), eq(NOW));
    }

    @Test
    void knownIdentityKeepsExistingProfileAndRetryOnlyReturnsItsOriginalActiveSession() {
        var user = new AuthUser(UUID.randomUUID(), "修改后的昵称", "", true, "自己的签名", NOW);
        when(identities.findWebsiteIdentity("1234567", OPEN_ID)).thenReturn(new QqIdentityMapper.WebsiteIdentity(user.id(), null));
        when(users.findUserProfile(user.id())).thenReturn(user);
        var start = start(false, null); ready(start);
        var response = service.exchange(start.request(), VERIFIER);
        assertThat(response.user()).isEqualTo(user);
        assertThat(response.newAccount()).isFalse();
        assertThatThrownBy(() -> service.exchange(start.request(), VERIFIER)).isInstanceOf(AuthException.class);
        when(users.findSessionUser(AuthSecrets.hash(response.sessionToken()), NOW))
                .thenReturn(new AuthMapper.SessionUser(user.id(), user.nickname(), true, NOW.plusSeconds(60), null, false));
        assertThat(service.exchange(start.request(), VERIFIER)).isEqualTo(response);
        verify(sessions, times(1)).issueSession(any(), anyString());
        verify(users, never()).insertUser(any(), any());
    }

    @Test
    void confirmedWebsiteLoginFillsUnionIdOnceAndPreservesOwner() {
        var owner = new AuthUser(UUID.randomUUID(), "服主", "", true, "", NOW);
        when(client.exchange(eq("test-code"), any())).thenReturn(new QqIdentityClient.Identity(OPEN_ID, UNION_ID, "昵称", ""));
        when(identities.findWebsiteIdentity("1234567", OPEN_ID))
                .thenReturn(new QqIdentityMapper.WebsiteIdentity(owner.id(), null))
                .thenReturn(new QqIdentityMapper.WebsiteIdentity(owner.id(), UNION_ID));
        when(identities.fillUnionId("1234567", OPEN_ID, owner.id(), UNION_ID)).thenReturn(1);
        when(users.findUserProfile(owner.id())).thenReturn(owner);
        var first = start(false, null);
        ready(first);
        assertThatThrownBy(() -> service.exchange(first.request(), "x".repeat(43))).isInstanceOf(AuthException.class);
        verifyNoInteractions(identities);
        assertThat(service.exchange(first.request(), VERIFIER).user()).isEqualTo(owner);
        var second = start(false, null);
        ready(second);
        assertThat(service.exchange(second.request(), VERIFIER).user()).isEqualTo(owner);
        verify(identities).fillUnionId("1234567", OPEN_ID, owner.id(), UNION_ID);
        verify(identities).findUserIdByUnionId(UNION_ID);
        verifyNoInteractions(invitations);
    }

    @Test
    void registeredUnionIdCannotBeBoundToAnotherAccountWithADifferentOpenId() {
        when(client.exchange(eq("test-code"), any())).thenReturn(new QqIdentityClient.Identity(OPEN_ID, UNION_ID, "昵称", ""));
        var login = start(false, null);
        ready(login);
        var account = service.exchange(login.request(), VERIFIER);
        verify(identities).insert("1234567", OPEN_ID, UNION_ID, account.user().id(), "昵称", NOW);

        when(client.exchange(eq("test-code"), any()))
                .thenReturn(new QqIdentityClient.Identity("B".repeat(32), UNION_ID, "昵称", ""));
        var owner = new AuthenticatedUser(UUID.randomUUID(), "服主", true, "original-hash");
        when(users.findSessionUser(owner.sessionHash(), NOW))
                .thenReturn(new AuthMapper.SessionUser(owner.id(), owner.nickname(), true, NOW.plusSeconds(60), null, false));
        var binding = start(true, owner);
        ready(binding);
        when(identities.findUserIdByUnionId(UNION_ID)).thenReturn(account.user().id().toString());
        assertThatThrownBy(() -> service.confirmBinding(binding.request(), VERIFIER, owner))
                .isInstanceOf(AuthException.class).hasMessageContaining("身份与已有绑定不一致");
        verify(identities, never()).insert(anyString(), anyString(), any(), eq(owner.id()), anyString(), any());
        verify(identities, never()).fillUnionId(anyString(), anyString(), any(), anyString());
    }

    @Test
    void conflictingOrChangedBindingCannotIssueSessionOrRegister() {
        UUID owner = UUID.randomUUID();
        when(client.exchange(eq("test-code"), any())).thenReturn(new QqIdentityClient.Identity(OPEN_ID, UNION_ID, "昵称", ""));
        when(identities.findWebsiteIdentity("1234567", OPEN_ID))
                .thenReturn(new QqIdentityMapper.WebsiteIdentity(owner, "other".repeat(8)))
                .thenReturn(null)
                .thenReturn(new QqIdentityMapper.WebsiteIdentity(owner, null));
        when(identities.findUserIdByUnionId(UNION_ID)).thenReturn(owner.toString(), null);
        for (String message : new String[]{"身份与已有绑定不一致", "身份与已有绑定不一致", "绑定已变化"}) {
            var flow = start(false, null);
            ready(flow);
            assertThatThrownBy(() -> service.exchange(flow.request(), VERIFIER))
                    .isInstanceOf(AuthException.class).hasMessageContaining(message);
        }
        verify(identities).fillUnionId("1234567", OPEN_ID, owner, UNION_ID);
        verifyNoInteractions(users, sessions, invitations);
    }

    @Test
    void importedNicknameFitsCardWithoutSplittingUnicodeOrChangingQqIdentity() {
        for (String original : new String[] { "一二三四五六七八九", "abcdefghijklmnopq", "中文昵称abcdefg😀", "😀".repeat(9) }) {
            when(client.exchange(eq("test-code"), any())).thenReturn(new QqIdentityClient.Identity(OPEN_ID, null, original, ""));
            var start = start(false, null); ready(start);
            var response = service.exchange(start.request(), VERIFIER);
            String nickname = response.user().nickname();
            assertThat(nickname.codePoints().map(value -> value <= 0x7f ? 1 : 2).sum()).isBetween(15, 16);
            assertThat(original).startsWith(nickname);
            assertThat(Character.isHighSurrogate(nickname.charAt(nickname.length() - 1))).isFalse();
            verify(identities).insert(eq("1234567"), eq(OPEN_ID), isNull(), eq(response.user().id()), eq(original), eq(NOW));
        }
    }

    @Test
    void bindingRequiresSameOriginalAccountAndSessionAndNeverOverwritesAnotherIdentity() {
        var owner = new AuthenticatedUser(UUID.randomUUID(), "服主", true, "original-hash");
        when(users.findSessionUser(owner.sessionHash(), NOW))
                .thenReturn(new AuthMapper.SessionUser(owner.id(), owner.nickname(), owner.administrator(), NOW.plusSeconds(60), null, false));
        var start = start(true, owner); ready(start);
        assertThatThrownBy(() -> service.exchange(start.request(), VERIFIER)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> service.confirmBinding(start.request(), VERIFIER,
                new AuthenticatedUser(owner.id(), owner.nickname(), true, "changed-hash"))).isInstanceOf(AuthException.class);
        when(identities.findWebsiteIdentity("1234567", OPEN_ID)).thenReturn(new QqIdentityMapper.WebsiteIdentity(UUID.randomUUID(), null));
        assertThatThrownBy(() -> service.confirmBinding(start.request(), VERIFIER, owner)).isInstanceOf(AuthException.class);
        verify(identities, never()).insert(anyString(), anyString(), any(), any(), anyString(), any());
        verifyNoInteractions(sessions);
    }

    @Test
    void disabledIncompleteCancelledAndUnfinishedFlowsNeverIssueSessions() {
        settings.setEnabled(false);
        assertThatThrownBy(() -> start(false, null)).isInstanceOf(AuthException.class);
        settings.setEnabled(true);
        var start = start(false, null);
        assertThatThrownBy(() -> service.exchange(start.request(), VERIFIER)).isInstanceOf(AuthException.class);
        var authorization = service.authorize(start.request(), null);
        service.callback(start.request(), authorization.browserProof(), null, "access_denied");
        assertThat(service.result(start.request(), authorization.browserProof()).error()).contains("取消");
        assertThatThrownBy(() -> service.exchange(start.request(), VERIFIER)).isInstanceOf(AuthException.class);
        verifyNoInteractions(client, sessions);
    }

    @Test
    void configurationLookupDoesNotHoldThePendingTableLock() {
        var start = start(false, null);
        when(configurations.find()).thenAnswer(call -> {
            assertThat(Thread.holdsLock(service)).isFalse();
            return null;
        });
        service.authorize(start.request(), null);
        verify(configurations, times(2)).find();
    }

    @Test
    void cancelledRequestsYieldCapacityWithoutEvictingActiveRequests() {
        var active = start(false, null);
        for (int i = 0; i < 128; i++) {
            var cancelled = start(false, null);
            var browser = service.authorize(cancelled.request(), null);
            service.callback(cancelled.request(), browser.browserProof(), null, "access_denied");
            assertThat(service.result(cancelled.request(), browser.browserProof()).error()).contains("取消");
        }
        ready(active);
        assertThat(start(false, null)).isNotNull();
    }

    @Test
    void authorizationTasksAreBoundedAndApplicationConfigurationRejectsArbitraryCallback() {
        for (int i = 0; i < 128; i++) start(false, null);
        assertThatThrownBy(() -> start(false, null)).isInstanceOf(AuthException.class).hasMessageContaining("请求较多");
        settings.setCallbackUrl("https://user:password@example.com/api/auth/qq/callback");
        assertThatThrownBy(() -> start(false, null)).isInstanceOf(AuthException.class).hasMessageContaining("配置尚未完成");
    }

    @Test
    void configurationChangeInvalidatesPendingAuthorizationBeforeIssuingSession() {
        var start = start(false, null);
        ready(start);
        settings.setAppKey("replacement-key");
        assertThatThrownBy(() -> service.exchange(start.request(), VERIFIER)).isInstanceOf(AuthException.class)
                .hasMessageContaining("配置已更新");
        verifyNoInteractions(sessions);
    }

    @Test
    void configurationIsRecheckedAfterTakingAccountMutationLock() {
        var start = start(false, null);
        ready(start);
        when(access.lockInitialization()).thenAnswer(invocation -> { settings.setEnabled(false); return true; });
        assertThatThrownBy(() -> service.exchange(start.request(), VERIFIER)).isInstanceOf(AuthException.class);
        verifyNoInteractions(sessions);
        verify(identities, never()).insert(anyString(), anyString(), any(), any(), anyString(), any());
    }
}
