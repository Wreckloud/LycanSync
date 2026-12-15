package com.lycansync.api.rtc.exception;

/**
 * 业务权限已撤销，旧媒体连接仍需后台核对。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
public class RtcRevocationPendingException extends RtcServiceUnavailableException {

    public RtcRevocationPendingException(Throwable cause) {
        super("权限变更已生效，语音断开尚未确认，服务器将继续重试。", cause);
    }
}
