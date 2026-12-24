package com.lycansync.api.group.controller;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AccessLinkService;
import com.lycansync.api.group.dto.GroupSummaryResponse;
import com.lycansync.api.group.model.GroupRole;
import com.lycansync.api.group.service.GroupMemberPresenceService;
import com.lycansync.api.group.service.GroupPresenceChangeService;
import com.lycansync.api.group.service.GroupService;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.method.annotation.AuthenticationPrincipalArgumentResolver;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 验证群组列表的条件请求仍按本次成员资格返回。
 *
 * @author Wreckloud
 * @since 2026-12-12
 */
class GroupControllerTests {

    @AfterEach
    void tearDown() {
        SecurityContextHolder.clearContext();
    }

    @Test
    void skipsUnchangedAvatarsButRefreshesMemberCountAndRevocation() throws Exception {
        AuthenticatedUser user = new AuthenticatedUser(UUID.randomUUID(), "测试成员", false);
        SecurityContextHolder.getContext().setAuthentication(new UsernamePasswordAuthenticationToken(user, null, List.of()));
        GroupService service = mock(GroupService.class);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(new GroupController(service,
                mock(AccessLinkService.class), mock(GroupMemberPresenceService.class),
                mock(GroupPresenceChangeService.class), new ObjectMapper().findAndRegisterModules()))
                .setCustomArgumentResolvers(new AuthenticationPrincipalArgumentResolver()).build();
        UUID id = UUID.randomUUID();
        String avatar = "data:image/jpeg;base64," + "a".repeat(353_140);
        var group = new GroupSummaryResponse(id, "小队", "", avatar, GroupRole.MEMBER, 2,
                Instant.EPOCH, Instant.EPOCH, null, null, false, true);
        var changed = new GroupSummaryResponse(id, "小队", "", avatar, GroupRole.MEMBER, 3,
                Instant.EPOCH, Instant.EPOCH, null, null, false, true);
        when(service.findGroups(user)).thenReturn(List.of(group)).thenReturn(List.of(group))
                .thenReturn(List.of(changed)).thenReturn(List.of());

        String tag = mvc.perform(get("/api/groups")).andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andExpect(jsonPath("$[0].avatar").value(avatar))
                .andReturn().getResponse().getHeader(HttpHeaders.ETAG);
        mvc.perform(get("/api/groups").header(HttpHeaders.IF_NONE_MATCH, tag))
                .andExpect(status().isNotModified()).andExpect(content().bytes(new byte[0]));
        String nextTag = mvc.perform(get("/api/groups").header(HttpHeaders.IF_NONE_MATCH, tag))
                .andExpect(status().isOk()).andExpect(jsonPath("$[0].memberCount").value(3))
                .andReturn().getResponse().getHeader(HttpHeaders.ETAG);
        mvc.perform(get("/api/groups").header(HttpHeaders.IF_NONE_MATCH, nextTag))
                .andExpect(status().isOk()).andExpect(content().json("[]"));
    }
}
