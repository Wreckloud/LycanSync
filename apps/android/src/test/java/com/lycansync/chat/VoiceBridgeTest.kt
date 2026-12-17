package com.lycansync.chat

import android.Manifest
import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.webkit.WebView
import org.junit.Test
import org.mockito.Mockito.*
import java.util.UUID

/** 模拟授权弹窗期间离开、拒绝和重复回调，不调用系统麦克风。 */
class VoiceBridgeTest {
    private val activity = mock(Activity::class.java)
    private val service = mock(VoiceService::class.java)
    private val group = UUID.randomUUID()
    private val login = "t".repeat(43)
    private var request = -1

    private fun requestJoin(): VoiceBridge {
        val binder = mock(VoiceService.Connection::class.java)
        `when`(binder.service).thenReturn(service)
        `when`(activity.hasWindowFocus()).thenReturn(true)
        `when`(activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO)).thenReturn(PackageManager.PERMISSION_DENIED)
        doAnswer { it.getArgument<Runnable>(0).run() }.`when`(activity).runOnUiThread(any())
        doAnswer { request = it.getArgument(1); null }.`when`(activity).requestPermissions(any(), anyInt())
        val bridge = mockConstruction(Intent::class.java).use { VoiceBridge(activity, mock(WebView::class.java)) }
        bridge.onServiceConnected(mock(ComponentName::class.java), binder)
        bridge.join(group.toString(), login)
        verify(service, never()).join(group, login, true)
        return bridge
    }

    @Test
    fun deniedJoinsOnceForListening() {
        val bridge = requestJoin()
        repeat(2) { bridge.permissionResult(request, true) }
        verify(service).join(group, login, false)
    }

    @Test
    fun grantedOpensMicrophone() {
        val bridge = requestJoin()
        `when`(activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO)).thenReturn(PackageManager.PERMISSION_GRANTED)
        bridge.permissionResult(request, true)
        verify(service).join(group, login, true)
    }

    @Test
    fun logoutInvalidatesDelayedGrant() {
        val bridge = requestJoin()
        bridge.leave()
        `when`(activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO)).thenReturn(PackageManager.PERMISSION_GRANTED)
        bridge.permissionResult(request, true)
        verify(service).leave()
        verify(service, never()).join(group, login, true)
        verify(service, never()).join(group, login, false)
    }
}
