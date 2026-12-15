package com.lycansync.api.rtc.service;

import java.util.UUID;
import java.util.regex.Pattern;

/**
 * 私密群组当前凭证范围与 LiveKit Room 的命名规则。
 *
 * @author Wreckloud
 * @since 2026-09-04
 */
final class GroupRtcRooms {

    static final String ROOM_PREFIX = "lycan-sync-group-";
    private static final String UUID_TEXT = "[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}";
    private static final Pattern MEDIA_ID = Pattern.compile("user-(" + UUID_TEXT + ")(?::" + UUID_TEXT + ")?");

    static UUID userId(String identity) {
        if (identity == null) return null;
        var match = MEDIA_ID.matcher(identity);
        return match.matches() ? UUID.fromString(match.group(1)) : null;
    }

    private GroupRtcRooms() {
    }

    static String roomName(UUID roomKey) {
        return ROOM_PREFIX + roomKey;
    }
}
