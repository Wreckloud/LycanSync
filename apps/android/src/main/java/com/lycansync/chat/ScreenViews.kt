package com.lycansync.chat

import android.graphics.RectF
import android.util.Log
import android.webkit.WebView
import android.widget.FrameLayout
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.Room
import io.livekit.android.room.track.VideoTrack
import livekit.org.webrtc.RendererCommon
import kotlin.math.roundToInt

/** 页面只交付目标位置。解码和绘制都在原生层，不经 JS 传输视频帧。 */
internal class ScreenViews(private val chat: WebView) {
    private class Tile(val track: VideoTrack, val view: TextureViewRenderer)
    private val tiles = mutableMapOf<String, Tile>()
    var bounds = emptyMap<String, RectF>()
        private set

    fun layout(next: Map<String, RectF>) {
        bounds = next
        for ((sid, tile) in tiles) next[sid]?.let { position(tile.view, it) }
    }

    private fun position(view: TextureViewRenderer, rect: RectF) {
        val params = FrameLayout.LayoutParams((chat.width * rect.width()).roundToInt(), (chat.height * rect.height()).roundToInt())
        params.leftMargin = (chat.width * rect.left).roundToInt()
        params.topMargin = (chat.height * rect.top).roundToInt()
        view.layoutParams = params
    }

    fun render(room: Room, videos: Map<String, VideoTrack>) {
        for (sid in tiles.keys.toList()) {
            if (videos[sid] !== tiles[sid]?.track || sid !in bounds) remove(sid)
        }
        for ((sid, track) in videos) {
            val rect = bounds[sid] ?: continue
            if (tiles.containsKey(sid)) continue
            val view = TextureViewRenderer(chat.context)
            tiles[sid] = Tile(track, view)
            room.initVideoRenderer(view)
            view.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
            position(view, rect)
            (chat.parent as FrameLayout).addView(view)
            track.addRenderer(view)
        }
    }

    private fun remove(sid: String) {
        val tile = tiles.remove(sid) ?: return
        (tile.view.parent as? FrameLayout)?.removeView(tile.view)
        try {
            tile.track.removeRenderer(tile.view)
        } catch (failure: RuntimeException) {
            Log.w("LycanSyncVoice", "Video detach failed: ${failure.javaClass.simpleName}")
        } finally {
            try {
                tile.view.release()
            } catch (failure: RuntimeException) {
                Log.w("LycanSyncVoice", "Video release failed: ${failure.javaClass.simpleName}")
            }
        }
    }

    fun clear() {
        bounds = emptyMap()
        tiles.keys.toList().forEach(::remove)
    }
}
