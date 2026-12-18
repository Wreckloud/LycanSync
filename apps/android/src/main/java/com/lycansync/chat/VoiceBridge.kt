package com.lycansync.chat

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.graphics.RectF
import android.os.IBinder
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONException
import java.util.UUID

/**
 * 只接收随包页面的显式操作。系统授权返回时，原操作和本次登录仍须有效。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
internal class VoiceBridge(private val activity: Activity, private val chat: WebView) : ServiceConnection {
    private var service: VoiceService? = null
    private val screens = ScreenViews(chat)
    private var watching: String? = null
    private var visible = false
    private var pending: ((Boolean) -> Unit)? = null
    private var requesting = false
    private var closed = false
    private val bound = activity.bindService(Intent(activity, VoiceService::class.java), this, Context.BIND_AUTO_CREATE)

    override fun onServiceConnected(name: ComponentName, binder: IBinder) {
        if (closed) return
        service = (binder as VoiceService.Connection).service.also {
            it.listener = ::publish
            it.videoListener = { room, tracks ->
                try {
                    screens.render(room, tracks)
                } catch (failure: RuntimeException) {
                    Log.w("LycanSyncVoice", "Video display failed: ${failure.javaClass.simpleName}")
                    stopWatching()
                    service?.sync("画面显示失败，请重新选择。", screenFailed = true)
                }
            }
            it.sync()
        }
    }

    override fun onServiceDisconnected(name: ComponentName) {
        service = null
        stopWatching()
        pending = null
        unavailable()
    }

    private fun publish(state: String) {
        if (!closed) chat.evaluateJavascript("window.dispatchEvent(new CustomEvent('lycan:voice',{detail:$state}))", null)
    }

    private fun unavailable() {
        publish("""{"phase":"idle","microphone":false,"groupId":null,"notice":"语音服务未就绪，请稍后重试。"}""")
    }

    @JavascriptInterface
    fun sync() = activity.runOnUiThread { service?.sync() }

    @JavascriptInterface
    fun join(groupId: String, login: String) = activity.runOnUiThread {
        val id = runCatching { UUID.fromString(groupId) }.getOrNull() ?: return@runOnUiThread
        val current = service ?: return@runOnUiThread unavailable()
        withPermission { granted ->
            current.join(id, login, granted)
            if (!granted) current.sync("未授权麦克风，已选择仅收听。")
        }
    }

    @JavascriptInterface
    fun microphone(enabled: Boolean) = activity.runOnUiThread {
        val current = service ?: return@runOnUiThread unavailable()
        if (!enabled) current.microphone(false)
        else withPermission { granted ->
            if (granted) current.microphone(true) else current.sync("未授权麦克风，仍可收听。")
        }
    }

    private fun withPermission(action: (Boolean) -> Unit) {
        if (closed || requesting || !activity.hasWindowFocus()) return
        if (granted()) action(true)
        else {
            requesting = true
            pending = action
            activity.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), REQUEST_MICROPHONE)
        }
    }

    private fun granted() = activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    fun permissionResult(code: Int, answered: Boolean) {
        if (code != REQUEST_MICROPHONE) return
        requesting = false
        val action = pending
        pending = null
        if (answered && !closed && !activity.isFinishing) action?.invoke(granted())
    }

    fun resume() {
        visible = true
        chat.evaluateJavascript("window.dispatchEvent(new Event('lycan:resume'))", null)
    }

    fun pause() {
        visible = false
        stopWatching()
    }

    private fun stopWatching() {
        val group = watching
        watching = null
        screens.clear()
        if (group != null) service?.watch(group, emptySet(), null)
    }

    @JavascriptInterface
    fun fullscreen(enabled: Boolean) = activity.runOnUiThread {
        if (closed || enabled && (!visible || service?.connectedGroup() == null)) return@runOnUiThread
        activity.requestedOrientation = when {
            activity.isInMultiWindowMode -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            enabled -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            activity.resources.configuration.smallestScreenWidthDp < 600 -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
            else -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
    }

    @JavascriptInterface
    fun watch(group: String, layout: String, audio: String, covered: Boolean) = activity.runOnUiThread {
        if (closed || !visible) return@runOnUiThread
        val next = mutableMapOf<String, RectF>()
        try {
            val list = JSONArray(layout)
            for (index in 0 until list.length()) {
                val item = list.getJSONArray(index)
                val rect = RectF(item.getDouble(1).toFloat(), item.getDouble(2).toFloat(),
                    item.getDouble(3).toFloat(), item.getDouble(4).toFloat())
                if (rect.isEmpty || rect.left < 0 || rect.top < 0 || rect.right > 1 || rect.bottom > 1) continue
                next[item.getString(0)] = rect
            }
        } catch (failure: JSONException) {
            stopWatching()
            service?.sync("无法确定观看位置。", screenFailed = true)
            return@runOnUiThread
        }
        if (next.isEmpty()) {
            if (watching == group) stopWatching()
            return@runOnUiThread
        }
        if (service?.connectedGroup() != group) return@runOnUiThread
        watching = group
        screens.layout(next, covered)
        service?.watch(group, next.keys, audio.takeIf { it in next })
    }

    @JavascriptInterface
    fun leave() = activity.runOnUiThread {
        pending = null
        service?.leave()
    }

    fun close() {
        closed = true
        pending = null
        stopWatching()
        service?.videoListener = null
        service?.listener = null
        service?.leave()
        service = null
        if (bound) activity.unbindService(this)
    }

    private companion object {
        const val REQUEST_MICROPHONE = 100
    }
}
