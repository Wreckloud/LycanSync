package com.lycansync.api.auth.service;

import com.lycansync.api.auth.config.QqLoginProperties;
import com.lycansync.api.auth.mapper.QqConfigurationMapper;
import com.lycansync.api.auth.model.QqConfiguration;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;

import java.time.Instant;

/**
 * 设置页保存后以数据库配置为准；未保存的部署继续沿用环境配置。
 *
 * @author Wreckloud
 * @since 2026-11-13
 */
@Service
@RequiredArgsConstructor
public class QqConfigurationService {
    private final QqLoginProperties defaults;
    private final QqConfigurationMapper configurations;
    private long revision;
    private Authorization lastAuthorization;

    public record Authorization(boolean successful, Instant at) { }

    synchronized long revision() {
        return revision;
    }

    synchronized Authorization lastAuthorization() {
        return lastAuthorization;
    }

    synchronized void resetAuthorization() {
        revision++;
        lastAuthorization = null;
    }

    synchronized void recordAuthorization(long requestRevision, boolean successful, Instant at) {
        // 旧应用的回调可能在保存新凭证之后才完成。
        if (requestRevision == revision && (lastAuthorization == null || !at.isBefore(lastAuthorization.at()))) {
            lastAuthorization = new Authorization(successful, at);
        }
    }

    public QqConfiguration current() {
        QqConfiguration saved = configurations.find();
        return saved == null ? new QqConfiguration(defaults.isEnabled(), defaults.getAppId(),
                defaults.getAppKey(), defaults.getCallbackUrl()) : saved;
    }

    public record LoginMethods(boolean website, String androidAppId) { }

    public LoginMethods loginMethods() {
        QqConfiguration configuration = current();
        // QQ 配置不完整只关闭可选入口，服主仍可登录并修正配置。
        boolean enabled = configuration.enabled() && configuration.validationError().isEmpty();
        return new LoginMethods(enabled, enabled ? androidAppId(configuration) : "");
    }

    String androidAppId(QqConfiguration website) {
        String id = defaults.getAndroidAppId();
        return id.matches("[0-9]{5,20}") && !id.equals(website.appId()) ? id : "";
    }

    public boolean isEnabled() {
        return loginMethods().website();
    }
}
