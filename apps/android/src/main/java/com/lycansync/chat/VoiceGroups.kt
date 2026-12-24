package com.lycansync.chat

import org.json.JSONObject

/** 前台服务独立执行收发规则，切换观看页签不影响通话。 */
internal class VoiceGroups(
    private val joined: Long = 0,
    private val membership: Map<String, Long> = emptyMap(),
    private val restricted: Set<Long> = emptySet()
) {
    fun same(identity: String) = (membership[identity] ?: 0L) == joined

    fun canWatch(identity: String) = same(identity) || membership[identity] !in restricted

    companion object {
        fun read(metadata: String, self: String): VoiceGroups {
            if (metadata.isBlank()) return VoiceGroups()
            val state = JSONObject(metadata)
            val members = state.getJSONObject("membership")
            val membership = members.keys().asSequence().associateWith { members.getLong(it) }
            val teams = state.getJSONArray("groups")
            val restricted = mutableSetOf<Long>()
            for (index in 0 until teams.length()) {
                val team = teams.getJSONObject(index)
                if (team.getBoolean("restricted")) restricted.add(team.getLong("id"))
            }
            return VoiceGroups(membership[self] ?: 0L, membership, restricted)
        }
    }
}
