package com.lycansync.chat

import android.util.Log
import io.livekit.android.ConnectOptions
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.room.Room
import io.livekit.android.room.participant.RemoteParticipant
import io.livekit.android.room.track.LocalTrackPublication
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoTrack
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.util.UUID

/**
 * 每次主动加入独占一个房间。只在主线程处理 SDK 事件，HTTP 请求在工作线程执行。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
internal class VoiceCall(
    val groupId: UUID,
    private val room: Room,
    private val session: VoiceSession,
    private val changed: (phase: String, microphone: Boolean, notice: String) -> Unit,
    private val membersChanged: () -> Unit,
    private val screenFailed: () -> Unit,
    private val videosChanged: (Room, Map<String, VideoTrack>) -> Unit,
    private val ended: (String, Job) -> Unit
) {
    private val lifetime = SupervisorJob()
    private val scope = CoroutineScope(lifetime + Dispatchers.Main.immediate)
    private val connectionChanged = Channel<Unit>(Channel.CONFLATED)
    private val local get() = room.localParticipant
    private var activeSid: String? = null
    private var microphone = false
    private var publishedMic: LocalTrackPublication? = null
    private var microphoneJob: Job? = null
    private var cleanup: Job? = null
    private val closed get() = !lifetime.isActive

    private val screens = ScreenTracks()
    data class Member(val identity: String, val name: String, val speaking: Boolean, val mic: Boolean,
                      val self: Boolean, val screen: String?, val audio: Boolean)

    fun watch(sids: Set<String>, audio: String?) {
        if (closed || activeSid == null || !authorized()) return
        screens.select(sids, audio)
        refreshVideos()
    }

    private fun refreshVideos() {
        val active = !closed && activeSid != null && authorized()
        val people = if (active) room.remoteParticipants.values else emptyList()
        videosChanged(room, screens.refresh(people))
    }

    private fun stopViewing() {
        screens.select(emptySet(), null)
        videosChanged(room, screens.refresh(emptyList()))
    }

    fun members(): List<Member> {
        if (closed || activeSid == null || !authorized()) return emptyList()
        return (room.remoteParticipants.values + local).mapNotNull { person ->
            val identity = person.identity?.value ?: return@mapNotNull null
            val remote = person as? RemoteParticipant
            val screen = remote?.let(ScreenTracks::screen)
            Member(identity, person.name.orEmpty(), person.isSpeaking,
                if (person === local) microphone else person.isMicrophoneEnabled, person === local, screen?.sid,
                screen != null && ScreenTracks.audio(remote) != null)
        }
    }

    fun start(openMicrophone: Boolean) {
        changed("joining", false, "")
        scope.launch {
            try {
                val credential = withContext(Dispatchers.IO) { session.join(groupId) }
                connect(credential, openMicrophone)
            } catch (cancelled: CancellationException) {
                if (!closed) stop("语音连接已中断。")
                throw cancelled
            } catch (failure: Exception) {
                Log.w(TAG, "Voice connection failed: ${failure.javaClass.simpleName}")
                stop("未能连接语音，请重新加入。")
            }
        }
    }

    private suspend fun connect(credential: VoiceSession.Connection, openMicrophone: Boolean) = coroutineScope {
        launch(start = CoroutineStart.UNDISPATCHED) {
            room.events.collect { event ->
                when (event) {
                    is RoomEvent.Connected -> connectionChanged.trySend(Unit)
                    is RoomEvent.ParticipantPermissionsChanged -> {
                        connectionChanged.trySend(Unit)
                        if (activeSid != null && !authorized()) stop("语音授权已失效，请重新加入。")
                    }
                    // 新成员可能已带着轨道进入，不能只等后续发布事件。
                    is RoomEvent.ParticipantConnected -> subscribeMicrophones(event.participant)
                    is RoomEvent.TrackPublished -> subscribe(event.publication as? RemoteTrackPublication)
                    is RoomEvent.Reconnecting -> reconnecting()
                    // 激活需要继续收权限事件，不能在事件循环里等待激活完成。
                    is RoomEvent.Reconnected -> launch { authorize(false) }
                    is RoomEvent.Disconnected -> stop("语音已断开。")
                    else -> Unit
                }
                if (closed || activeSid == null) return@collect
                if (event is RoomEvent.TrackSubscriptionFailed && screens.includes(event.sid)) {
                    stopViewing()
                    screenFailed()
                }
                val tracksChanged = event is RoomEvent.TrackSubscriptionPermissionChanged ||
                    event is RoomEvent.TrackSubscribed || event is RoomEvent.TrackUnsubscribed ||
                    event is RoomEvent.ParticipantConnected || event is RoomEvent.ParticipantDisconnected ||
                    event is RoomEvent.TrackPublished || event is RoomEvent.TrackUnpublished ||
                    event is RoomEvent.TrackMuted || event is RoomEvent.TrackUnmuted
                if (tracksChanged) refreshVideos()
                if (tracksChanged || event is RoomEvent.ParticipantNameChanged || event is RoomEvent.ActiveSpeakersChanged) {
                    membersChanged()
                }
            }
        }
        val connected = withTimeoutOrNull(25000) {
            room.connect(credential.serverUrl, credential.token, ConnectOptions(autoSubscribe = false))
            while (room.state != Room.State.CONNECTED) connectionChanged.receive()
            true
        }
        if (connected == true) authorize(openMicrophone) else stop("语音连接超时，请重新加入。")
    }

    private fun authorized(): Boolean {
        val grants = local.permissions ?: return false
        return room.state == Room.State.CONNECTED && session.mediaReady(
            local.sid.value, grants.canPublish, grants.canSubscribe, grants.canPublishData
        )
    }

    private suspend fun authorize(openMicrophone: Boolean) {
        val sid = local.sid.value
        val identity = local.identity?.value ?: throw IOException("缺少本机语音身份")
        withContext(Dispatchers.IO) { session.activate(identity, sid) }
        val ready = withTimeoutOrNull(5000) {
            while (local.sid.value == sid && !authorized()) connectionChanged.receive()
            local.sid.value == sid && authorized()
        }
        if (closed) return
        if (ready != true) {
            stop("未能确认语音权限，请重新加入。")
            return
        }
        activeSid = sid
        room.remoteParticipants.values.forEach(::subscribeMicrophones)
        changed("connected", false, "")
        if (openMicrophone) microphone(true)
    }

    private fun subscribeMicrophones(participant: RemoteParticipant) {
        participant.trackPublications.values.forEach { subscribe(it as? RemoteTrackPublication) }
    }

    private fun subscribe(track: RemoteTrackPublication?) {
        // 语音不需要拉取未点开的画面和共享声音。
        if (track?.source == Track.Source.MICROPHONE && !track.isDesired && activeSid != null && authorized()) {
            track.setSubscribed(true)
        }
    }

    fun microphone(enabled: Boolean) {
        val sid = activeSid ?: return
        if (closed || microphoneJob?.isActive == true || !authorized()) return
        microphoneJob = scope.launch {
            try {
                val success = local.setMicrophoneEnabled(enabled)
                ensureActive()
                if (activeSid != sid || !authorized()) return@launch
                if (!success && !enabled) {
                    stop("无法关闭麦克风，已退出语音。")
                    return@launch
                }
                if (success) {
                    microphone = enabled
                    publishedMic = local.getTrackPublication(Track.Source.MICROPHONE)
                }
                changed("connected", microphone, if (success) "" else "麦克风切换失败，请重试。")
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                Log.w(TAG, "Microphone update failed: ${failure.javaClass.simpleName}")
                if (!enabled) stop("无法关闭麦克风，已退出语音。")
                else changed("connected", false, "麦克风不可用，仍可收听。")
            }
        }
    }

    private fun reconnecting() {
        if (activeSid == null) {
            stop("语音连接中断，请重新加入。")
            return
        }
        stopViewing()
        activeSid = null
        microphoneJob?.cancel()
        // 完整重连时 SDK 会尝试重新发布未静音轨道，不能自动带回旧麦克风。
        // SDK 可能已从当前列表移走待重发的轨道，此时仍需静音原发布。
        (local.getTrackPublication(Track.Source.MICROPHONE) ?: publishedMic)?.muted = true
        publishedMic = null
        microphone = false
        changed("reconnecting", false, "")
    }

    fun stop(notice: String = ""): Job {
        cleanup?.let { return it }
        stopViewing()
        session.cancel()
        lifetime.cancel()
        try {
            room.release()
        } catch (failure: RuntimeException) {
            Log.w(TAG, "Room release failed: ${failure.javaClass.simpleName}")
        }
        // 本地立即停采集。只有要在本机切换群时，才需要等待上一轮离房。
        val job = CoroutineScope(Dispatchers.IO).launch {
            try {
                session.close()
            } catch (failure: IOException) {
                Log.w(TAG, "Voice leave failed: ${failure.javaClass.simpleName}")
            }
            lifetime.join()
        }
        cleanup = job
        ended(notice, job)
        return job
    }

    private companion object {
        const val TAG = "LycanSyncVoice"
    }
}
