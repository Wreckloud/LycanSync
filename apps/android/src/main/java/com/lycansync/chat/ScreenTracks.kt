package com.lycansync.chat

import io.livekit.android.room.participant.RemoteParticipant
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoTrack

/** 只订阅本次可见的共享，网格也只跟随一位成员的共享声音。 */
internal class ScreenTracks {
    private var selected = emptySet<String>()
    private var sound: String? = null
    private var subscribed = emptySet<RemoteTrackPublication>()

    fun includes(sid: String) = sid in selected

    // 手柄拖动只改变显示尺寸，订阅集合不变时无需扫描房间。
    fun select(sids: Set<String>, audio: String?): Boolean {
        if (selected == sids && sound == audio) return false
        selected = sids
        sound = audio
        return true
    }

    fun refresh(people: Collection<RemoteParticipant>, groups: VoiceGroups = VoiceGroups()): Map<String, VideoTrack> {
        if (selected.isEmpty() && subscribed.isEmpty()) return emptyMap()
        val next = mutableSetOf<RemoteTrackPublication>()
        val videos = mutableMapOf<String, VideoTrack>()
        for (person in people) {
            val identity = person.identity?.value ?: continue
            if (!groups.canWatch(identity)) continue
            val screen = screen(person) ?: continue
            if (screen.sid !in selected) continue
            next.add(screen)
            val video = screen.track as? VideoTrack ?: continue
            videos[screen.sid] = video
            if (screen.sid == sound && groups.same(identity)) audio(person)?.let { next.add(it) }
        }
        // 取消的发布仍可能在 SDK 队列里，迟到的订阅不能重新挂上渲染器。
        (subscribed - next).forEach { it.setSubscribed(false) }
        (next - subscribed).forEach { it.setSubscribed(true) }
        subscribed = next
        return videos
    }

    companion object {
        fun screen(person: RemoteParticipant) = person.trackPublications.values.firstOrNull {
            it.source == Track.Source.SCREEN_SHARE && it is RemoteTrackPublication && it.subscriptionAllowed && !it.muted
        } as? RemoteTrackPublication

        // 伴奏与屏幕声音使用同一个 LiveKit 来源，按桌面端发布名排除伴奏。
        fun audio(person: RemoteParticipant) = person.trackPublications.values.firstOrNull {
            it.source == Track.Source.SCREEN_SHARE_AUDIO && it is RemoteTrackPublication && it.subscriptionAllowed &&
                !it.muted && !it.name.startsWith("application-audio:")
        } as? RemoteTrackPublication
    }
}
