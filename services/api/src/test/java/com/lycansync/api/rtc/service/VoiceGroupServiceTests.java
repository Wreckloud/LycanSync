package com.lycansync.api.rtc.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.rtc.dto.VoiceGroupRequest;
import com.lycansync.api.rtc.dto.VoiceGroupState;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.UUID;

import static com.lycansync.api.rtc.dto.VoiceGroupRequest.Action.*;
import static org.assertj.core.api.Assertions.*;

/**
 * 校验房间临时分组的归属与生命周期。
 *
 * @author Wreckloud
 * @since 2026-12-23
 */
class VoiceGroupServiceTests {
    private VoiceGroupState state = new VoiceGroupState(0, new ArrayList<>(), new HashMap<>());

    private void change(String who, VoiceGroupRequest.Action action, long team, String name) {
        state = VoiceGroupService.apply(state, who, new VoiceGroupRequest(
                UUID.randomUUID(), "PA_" + who, action, team, name, true));
    }

    @Test
    void membersManageTheirOwnTeamAndDisbandTogether() throws Exception {
        change("a", CREATE, 0, "怪猎");
        var json = new ObjectMapper();
        state = json.readValue(json.writeValueAsBytes(state), VoiceGroupState.class);
        assertThatThrownBy(() -> change("b", DISBAND, 1, null)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> change("b", CREATE, 0, "怪猎 ")).isInstanceOf(AuthException.class);
        change("b", JOIN, 1, null);
        change("b", EDIT, 1, "打牌");
        assertThat(state.groups()).containsExactly(new VoiceGroupState.Team(1, "打牌", true));
        change("b", DISBAND, 1, null);
        assertThat(state.groups()).isEmpty();
        assertThat(state.membership()).isEmpty();
        assertThat(state.version()).isEqualTo(4);
    }

    @Test
    void movingRemovesEmptyTeamAndDoesNotReuseItsId() {
        change("a", CREATE, 0, "一");
        change("b", CREATE, 0, "二");
        change("a", JOIN, 2, null);
        assertThat(state.groups()).hasSize(1);
        change("a", JOIN, 0, null);
        assertThat(state.membership()).containsOnly(entry("b", 2L));
        change("b", JOIN, 0, null);
        change("a", CREATE, 0, "一");
        assertThat(state.groups().get(0).id()).isGreaterThan(2);
        assertThatThrownBy(() -> change("b", JOIN, 1, null)).isInstanceOf(AuthException.class);
    }
}
