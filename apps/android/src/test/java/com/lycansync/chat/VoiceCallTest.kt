package com.lycansync.chat

import android.util.Log
import io.livekit.android.events.EventListenable
import io.livekit.android.events.RoomEvent
import io.livekit.android.room.Room
import io.livekit.android.room.participant.LocalParticipant
import io.livekit.android.room.participant.Participant
import io.livekit.android.room.participant.ParticipantPermission
import io.livekit.android.room.participant.RemoteParticipant
import io.livekit.android.room.track.LocalTrackPublication
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.Track
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Test
import org.mockito.Mockito.*
import java.io.IOException
import java.util.UUID
import kotlin.coroutines.ContinuationInterceptor

/**
 * 用真实调用顺序模拟 SDK 的异步回报，测试进程不打开麦克风或网络。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
@OptIn(ExperimentalCoroutinesApi::class)
class VoiceCallTest {
    private val group = UUID.randomUUID()
    private val session = mock(VoiceSession::class.java)
    private val room = mock(Room::class.java)
    private val local = mock(LocalParticipant::class.java)
    private val grants = ParticipantPermission(true, true, true, false, false, emptyList(), true, false)
    private val events = MutableSharedFlow<RoomEvent>()
    private val updates = Channel<Pair<String, Boolean>>(Channel.UNLIMITED)
    private val activated = Channel<String>(Channel.UNLIMITED)

    private fun checkCall(open: Boolean, check: suspend (VoiceCall) -> Unit) = runBlocking {
        Dispatchers.setMain(coroutineContext[ContinuationInterceptor] as CoroutineDispatcher)
        val call = VoiceCall(group, room, session, { phase, mic, _ -> updates.trySend(phase to mic) }, {}, {}, { _, _ -> },
            { _, _ -> updates.trySend("ended" to false) })
        try {
            `when`(session.join(group)).thenReturn(VoiceSession.Connection("ws://localhost", "fixture"))
            `when`(room.localParticipant).thenReturn(local)
            `when`(local.identity).thenReturn(Participant.Identity("me"))
            `when`(local.sid).thenReturn(Participant.Sid("first"))
            `when`(room.state).thenReturn(Room.State.CONNECTED)
            `when`(room.events).thenReturn(object : EventListenable<RoomEvent> {
                override val events = this@VoiceCallTest.events
            })
            `when`(local.setMicrophoneEnabled(true)).thenReturn(true)
            `when`(session.mediaReady(anyString(), eq(true), eq(true), eq(true))).thenReturn(true)
            doAnswer { activated.trySend(it.getArgument(1)); null }.`when`(session).activate(eq("me"), anyString())
            withTimeout(5000) {
                call.start(open)
                assertEquals("joining" to false, updates.receive())
                assertEquals("first", activated.receive())
                check(call)
            }
        } finally {
            call.stop().join()
            Dispatchers.resetMain()
        }
        verify(room).release()
        verify(session).cancel()
        verify(session).close()
    }

    private suspend fun allowMedia() {
        `when`(local.permissions).thenReturn(grants)
        events.emit(RoomEvent.ParticipantPermissionsChanged(room, local, grants, null))
        assertEquals("connected" to false, updates.receive())
    }

    @Test
    fun waitsForPermissionsAndReactivatesWithoutRejoiningOrReopeningMic() = checkCall(true) {
        val publication = mock(LocalTrackPublication::class.java)
        `when`(local.getTrackPublication(Track.Source.MICROPHONE)).thenReturn(publication, null)
        verify(local, never()).setMicrophoneEnabled(true)
        allowMedia()
        assertEquals("connected" to true, updates.receive())
        events.emit(RoomEvent.Reconnecting(room))
        assertEquals("reconnecting" to false, updates.receive())
        verify(publication).muted = true
        `when`(local.sid).thenReturn(Participant.Sid("next"))
        `when`(local.permissions).thenReturn(null)
        events.emit(RoomEvent.Reconnected(room))
        assertEquals("next", activated.receive())
        allowMedia()
        verify(session).join(group)
        verify(local).setMicrophoneEnabled(true)
    }

    @Test
    fun rejectedReconnectEndsCallEvenIfTheSdkStillReportsMediaGrants() = checkCall(true) { call ->
        allowMedia()
        assertEquals("connected" to true, updates.receive())
        events.emit(RoomEvent.Reconnecting(room))
        assertEquals("reconnecting" to false, updates.receive())
        // 离线期间另一台设备接管。原设备恢复网络时仍可能读到缓存的媒体授权。
        `when`(local.sid).thenReturn(Participant.Sid("old-device"))
        doThrow(IOException("409")).`when`(session).activate("me", "old-device")
        mockStatic(Log::class.java).use {
            events.emit(RoomEvent.Reconnected(room))
            assertEquals("ended" to false, updates.receive())
        }
        call.microphone(true)
        verify(session).activate("me", "old-device")
        verify(session).join(group)
        verify(local).setMicrophoneEnabled(true)
    }

    @Test
    fun membersAreOnlyVisibleDuringActiveCall() = checkCall(false) { call ->
        val friend = mock(RemoteParticipant::class.java)
        val identity = Participant.Identity("friend")
        `when`(friend.identity).thenReturn(identity)
        `when`(friend.isSpeaking).thenReturn(true)
        `when`(room.remoteParticipants).thenReturn(mapOf(identity to friend))
        assertEquals(emptyList<VoiceCall.Member>(), call.members())
        allowMedia()
        assertEquals(listOf("friend", "me"), call.members().map { it.identity })
        assertEquals(true, call.members().first().speaking)
        assertEquals(true, call.members().last().self)
        events.emit(RoomEvent.Reconnecting(room))
        assertEquals("reconnecting" to false, updates.receive())
        assertEquals(emptyList<VoiceCall.Member>(), call.members())
    }

    @Test
    fun leavingBeforePermissionArrivesDoesNotPublishOrReleaseTwice() = checkCall(true) { call ->
        call.stop()
        assertEquals("ended" to false, updates.receive())
        `when`(local.permissions).thenReturn(grants)
        events.emit(RoomEvent.ParticipantPermissionsChanged(room, local, grants, null))
        call.microphone(true)
        verify(local, never()).setMicrophoneEnabled(true)
    }

    @Test
    fun participantArrivingWithMicrophoneDoesNotNeedAnotherPublishEvent() = checkCall(false) {
        val friend = mock(RemoteParticipant::class.java)
        `when`(friend.identity).thenReturn(Participant.Identity("friend"))
        val voice = mock(RemoteTrackPublication::class.java)
        val screen = mock(RemoteTrackPublication::class.java)
        `when`(voice.source).thenReturn(Track.Source.MICROPHONE)
        `when`(screen.source).thenReturn(Track.Source.SCREEN_SHARE)
        `when`(friend.trackPublications).thenReturn(mapOf("voice" to voice, "screen" to screen))
        allowMedia()
        `when`(room.remoteParticipants).thenReturn(mapOf(Participant.Identity("friend") to friend))
        events.emit(RoomEvent.ParticipantConnected(room, friend))
        yield()
        verify(voice).setSubscribed(true)
        verify(screen, never()).setSubscribed(true)
        `when`(voice.isDesired).thenReturn(true)
        events.emit(RoomEvent.TrackPublished(room, voice, friend))
        yield()
        verify(voice).setSubscribed(true)
    }

    @Test
    fun listeningOnlySubscribesToMicrophonesAndRevocationStopsTheRoom() = checkCall(false) {
        val friend = mock(RemoteParticipant::class.java)
        `when`(friend.identity).thenReturn(Participant.Identity("friend"))
        val voice = mock(RemoteTrackPublication::class.java)
        val screen = mock(RemoteTrackPublication::class.java)
        val sound = mock(RemoteTrackPublication::class.java)
        `when`(voice.source).thenReturn(Track.Source.MICROPHONE)
        `when`(screen.source).thenReturn(Track.Source.SCREEN_SHARE)
        `when`(sound.source).thenReturn(Track.Source.SCREEN_SHARE_AUDIO)
        allowMedia()
        for (track in listOf(screen, sound, voice)) events.emit(RoomEvent.TrackPublished(room, track, friend))
        `when`(local.permissions).thenReturn(null)
        events.emit(RoomEvent.ParticipantPermissionsChanged(room, local, null, grants))
        assertEquals("ended" to false, updates.receive())
        verify(voice).setSubscribed(true)
        verify(screen, never()).setSubscribed(true)
        verify(sound, never()).setSubscribed(true)
        verify(local, never()).setMicrophoneEnabled(true)
    }
}
