package com.lycansync.chat

import io.livekit.android.room.participant.Participant
import io.livekit.android.room.participant.RemoteParticipant
import io.livekit.android.room.track.RemoteTrackPublication
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoTrack
import org.junit.Assert.assertEquals
import org.junit.Test
import org.mockito.Mockito.*

class ScreenTracksTest {
    private fun publication(sid: String, source: Track.Source): RemoteTrackPublication {
        val item = mock(RemoteTrackPublication::class.java)
        `when`(item.sid).thenReturn(sid)
        `when`(item.name).thenReturn(sid)
        `when`(item.source).thenReturn(source)
        `when`(item.subscriptionAllowed).thenReturn(true)
        return item
    }

    @Test
    fun resizingAndCoveringDoNotChangeSubscriptions() {
        val screens = ScreenTracks()
        assertEquals(true, screens.select(setOf("a", "b"), "a"))
        assertEquals(false, screens.select(setOf("b", "a"), "a"))
        assertEquals(true, screens.select(setOf("a", "b"), null))
        assertEquals(true, screens.select(emptySet(), null))
    }

    @Test
    fun movingBetweenTeamsRemovesSoundThenPrivateVideoWithoutReselecting() {
        val friend = mock(RemoteParticipant::class.java)
        `when`(friend.identity).thenReturn(Participant.Identity("friend"))
        val video = publication("video", Track.Source.SCREEN_SHARE)
        val audio = publication("audio", Track.Source.SCREEN_SHARE_AUDIO)
        val track = mock(VideoTrack::class.java)
        `when`(video.track).thenReturn(track)
        `when`(friend.trackPublications).thenReturn(mapOf("video" to video, "audio" to audio))
        val screens = ScreenTracks()
        screens.select(setOf("video"), "video")
        screens.refresh(listOf(friend))
        val membership = mapOf("friend" to 1L)
        assertEquals(track, screens.refresh(listOf(friend), VoiceGroups(0, membership))["video"])
        verify(audio).setSubscribed(false)
        verify(video, never()).setSubscribed(false)
        assertEquals(0, screens.refresh(listOf(friend), VoiceGroups(0, membership, setOf(1L))).size)
        verify(video).setSubscribed(false)
    }

    @Test
    fun waitsForVideoAndIgnoresAccompanimentAndLateFrames() {
        val friend = mock(RemoteParticipant::class.java)
        `when`(friend.identity).thenReturn(Participant.Identity("friend"))
        val video = publication("video", Track.Source.SCREEN_SHARE)
        val song = publication("application-audio:music", Track.Source.SCREEN_SHARE_AUDIO)
        val audio = publication("audio", Track.Source.SCREEN_SHARE_AUDIO)
        val publications = listOf(video, song, audio).associateBy { it.sid }
        `when`(friend.trackPublications).thenReturn(publications)
        val screens = ScreenTracks()
        val people = listOf(friend)
        screens.refresh(people)
        verify(video, never()).setSubscribed(true)
        screens.select(setOf("video"), "video")
        screens.refresh(people)
        verify(audio, never()).setSubscribed(true)
        val track = mock(VideoTrack::class.java)
        `when`(video.track).thenReturn(track)
        repeat(3) { assertEquals(track, screens.refresh(people)["video"]) }
        verify(video).setSubscribed(true)
        verify(audio).setSubscribed(true)
        verify(song, never()).setSubscribed(true)
        screens.select(emptySet(), null)
        repeat(2) { assertEquals(0, screens.refresh(people).size) }
        verify(video).setSubscribed(false)
        verify(audio).setSubscribed(false)
    }

    @Test
    fun rejectsReplacementAndRevokedPublications() {
        val friend = mock(RemoteParticipant::class.java)
        `when`(friend.identity).thenReturn(Participant.Identity("friend"))
        val video = publication("new", Track.Source.SCREEN_SHARE)
        `when`(friend.trackPublications).thenReturn(mapOf("new" to video))
        val screens = ScreenTracks()
        screens.select(setOf("old"), null)
        screens.refresh(listOf(friend))
        verify(video, never()).setSubscribed(true)
        screens.select(setOf("new"), null)
        screens.refresh(listOf(friend))
        verify(video).setSubscribed(true)
        `when`(video.subscriptionAllowed).thenReturn(false)
        screens.refresh(listOf(friend))
        verify(video).setSubscribed(false)
        assertEquals(null, ScreenTracks.screen(friend))
    }
}
