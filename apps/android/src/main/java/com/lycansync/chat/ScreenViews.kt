package com.lycansync.chat

import android.graphics.RectF
import android.util.Log
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.WebView
import android.widget.FrameLayout
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.Room
import io.livekit.android.room.track.VideoTrack
import livekit.org.webrtc.RendererCommon
import kotlin.math.roundToInt

/** 页面只交付目标位置。解码和绘制都在原生层，不经 JS 传输视频帧。 */
internal class ScreenViews(private val chat: WebView) {
    private class Tile(val track: VideoTrack, val view: TextureViewRenderer, val frame: FrameLayout)
    private val tiles = mutableMapOf<String, Tile>()
    private var bounds = emptyMap<String, RectF>()
    private var covered = false

    fun layout(next: Map<String, RectF>, covered: Boolean) {
        this.covered = covered
        bounds = next
        for ((sid, tile) in tiles) next[sid]?.let { position(tile.frame, it) }
    }

    private fun position(view: FrameLayout, rect: RectF) {
        view.alpha = if (covered) 0f else 1f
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
            // 给视频精确宽高会强制裁切。只固定容器，让渲染器按旋转后的帧比例测量。
            val frame = FrameLayout(chat.context)
            frame.setBackgroundColor(0xff050608.toInt())
            frame.addView(view, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
            tiles[sid] = Tile(track, view, frame)
            room.initVideoRenderer(view)
            view.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
            position(frame, rect)
            (chat.parent as FrameLayout).addView(frame)
            track.addRenderer(view)
        }
    }

    private fun remove(sid: String) {
        val tile = tiles.remove(sid) ?: return
        (tile.frame.parent as? FrameLayout)?.removeView(tile.frame)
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
