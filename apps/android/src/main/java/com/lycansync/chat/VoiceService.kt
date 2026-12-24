package com.lycansync.chat

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Binder
import android.os.Build
import android.util.Log
import io.livekit.android.LiveKit
import io.livekit.android.room.Room
import io.livekit.android.room.track.VideoTrack
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * 通话归前台服务所有。切到后台不离房，划掉任务或注销时主动释放。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
class VoiceService : Service() {
    inner class Connection : Binder() {
        val service get() = this@VoiceService
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var call: VoiceCall? = null
    private var lastLeave: Job? = null
    private var starting: Job? = null
    private var hangupAction: String? = null
    private var group: UUID? = null
    private var phase = "idle"
    private var microphone = false
    internal var listener: ((String) -> Unit)? = null

    internal var videoListener: ((Room, Map<String, VideoTrack>) -> Unit)? = null

    internal fun connectedGroup() = group?.takeIf { phase == "connected" }?.toString()

    internal fun watch(groupId: String, targets: Set<String>, sound: String?) {
        if (group?.toString() == groupId) call?.watch(targets, sound)
    }

    override fun onBind(intent: Intent) = Connection()

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (hangupAction != null && intent?.action == hangupAction) leave()
        if (group == null) stopSelf(startId)
        return START_NOT_STICKY
    }

    internal fun join(id: UUID, login: String, openMicrophone: Boolean) {
        if (id == group) return
        leave()
        try {
            val session = VoiceSession(ChatOrigin.forPackage(packageName), login)
            group = id
            // 一条旧通知不能挂断下一次通话，登录凭据也不经 Intent 传递。
            hangupAction = "com.lycansync.chat.LEAVE." + UUID.randomUUID()
            startService(Intent(this, VoiceService::class.java))
            foreground(openMicrophone)
            changed("joining", false, "")
            starting = scope.launch {
                lastLeave?.join()
                try {
                    val room = LiveKit.create(applicationContext)
                    val next = VoiceCall(id, room, session, ::changed, ::updateMembers, { sync("画面连接失败，请重新选择。", screenFailed = true) },
                        { source, videos -> videoListener?.invoke(source, videos) }) { notice, cleanup ->
                        lastLeave = cleanup
                        finish(notice)
                    }
                    call = next
                    next.start(openMicrophone)
                } catch (failure: LinkageError) {
                    failed(failure)
                } catch (failure: RuntimeException) {
                    failed(failure)
                }
            }
        } catch (failure: RuntimeException) {
            failed(failure)
        }
    }

    private fun failed(failure: Throwable) {
        Log.w("LycanSyncVoice", "Voice start failed: ${failure.javaClass.simpleName}")
        finish("无法启动语音，请检查系统权限后重试。")
    }

    internal fun microphone(enabled: Boolean) {
        val current = call ?: return
        if (enabled) {
            try {
                foreground(true)
            } catch (failure: RuntimeException) {
                sync("未能启用麦克风，仍可收听。")
                return
            }
        }
        current.microphone(enabled)
    }

    private fun foreground(withMicrophone: Boolean) {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "语音通话", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(this, 0, Intent(this, ChatActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val leave = PendingIntent.getService(this, 0, Intent(this, VoiceService::class.java).setAction(hangupAction),
            PendingIntent.FLAG_IMMUTABLE)
        val notification = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.mipmap.launcher)
            .setContentTitle("LycanSync 语音通话")
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "离开语音", leave).build())
            .build()
        if (Build.VERSION.SDK_INT >= 29) {
            var types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            if (Build.VERSION.SDK_INT >= 30 && withMicrophone) {
                types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
            startForeground(NOTIFICATION, notification, types)
        } else {
            startForeground(NOTIFICATION, notification)
        }
    }

    private var lastMembers = emptyList<VoiceCall.Member>()
    private var lastMetadata = ""

    private fun updateMembers() {
        val next = call?.members().orEmpty()
        if (lastMembers == next && lastMetadata == call?.metadata) return
        lastMembers = next
        sync()
    }

    private fun changed(state: String, enabled: Boolean, notice: String) {
        lastMembers = call?.members().orEmpty()
        phase = state
        microphone = enabled
        sync(notice)
    }

    internal fun sync(notice: String = "", screenFailed: Boolean = false) {
        val send = listener ?: return
        val people = JSONArray()
        for (member in lastMembers) {
            people.put(JSONObject().put("identity", member.identity).put("name", member.name)
                .put("speaking", member.speaking).put("mic", member.mic).put("self", member.self)
                .put("screen", member.screen).put("audio", member.audio))
        }
        lastMetadata = call?.metadata.orEmpty()
        send(JSONObject().put("participantSid", call?.participantSid).put("voiceGroups", lastMetadata)
            .put("members", people).put("screenFailed", screenFailed)
            .put("phase", phase).put("groupId", group?.toString() ?: JSONObject.NULL)
            .put("microphone", microphone).put("notice", notice).toString())
    }

    internal fun leave() {
        if (group == null) return
        starting?.cancel()
        call?.stop() ?: finish("")
    }

    private fun finish(notice: String) {
        call = null
        starting = null
        group = null
        hangupAction = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        changed("idle", false, notice)
    }

    override fun onDestroy() {
        leave()
        scope.cancel()
        super.onDestroy()
    }

    private companion object {
        const val CHANNEL = "voice"
        const val NOTIFICATION = 1
    }
}
