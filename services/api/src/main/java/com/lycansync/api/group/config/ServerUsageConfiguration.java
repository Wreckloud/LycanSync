package com.lycansync.api.group.config;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.group.service.ServerUsageService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.core.Authentication;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.HandlerMapping;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/**
 * 仅汇总已认证请求与成功的文件原件响应，不取正文、文件名或请求凭据。
 * @author Wreckloud
 * @since 2026-12-24
 */
@Configuration
public class ServerUsageConfiguration {
    private static final String FILE = "/api/groups/{groupId}/files/{attachmentId}";

    @Bean
    WebMvcConfigurer usageCounters(ServerUsageService usage) {
        return new WebMvcConfigurer() {
            @Override
            public void addInterceptors(InterceptorRegistry registry) {
                registry.addInterceptor(new UsageInterceptor(usage)).addPathPatterns("/api/**");
            }
        };
    }

    private record UsageInterceptor(ServerUsageService usage) implements HandlerInterceptor {
        @Override
        public void afterCompletion(HttpServletRequest request, HttpServletResponse response,
                                    Object handler, Exception exception) {
            if (exception != null || response.getStatus() / 100 != 2
                    || !(request.getUserPrincipal() instanceof Authentication auth)
                    || !(auth.getPrincipal() instanceof AuthenticatedUser user)) return;
            usage.active(user.id());
            if (!"GET".equals(request.getMethod())) return;
            Object path = request.getAttribute(HandlerMapping.BEST_MATCHING_PATTERN_ATTRIBUTE);
            if (!FILE.equals(path) && !(FILE + "/media").equals(path)) return;
            // 206 按本次响应的字节数计，不能用整个文件大小替代范围请求。
            String length = response.getHeader("Content-Length");
            if (length != null) usage.downloaded(Long.parseLong(length));
        }
    }
}
