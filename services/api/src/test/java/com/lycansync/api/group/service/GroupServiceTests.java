package com.lycansync.api.group.service;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.service.ChatSystemNoticeService;
import com.lycansync.api.group.dto.CreateGroupRequest;
import com.lycansync.api.group.dto.GroupMemberProfileResponse;
import com.lycansync.api.group.dto.UpdateGroupRequest;
import com.lycansync.api.group.event.GroupChangedEvent;
import com.lycansync.api.group.event.GroupDetailsChangedEvent;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.group.model.ChatGroup;
import com.lycansync.api.group.model.GroupRole;
import com.lycansync.api.group.model.GroupView;
import com.lycansync.api.rtc.service.GroupRtcAccessService;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.context.ApplicationEventPublisher;

import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.time.Clock;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import javax.imageio.ImageIO;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.inOrder;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.when;

/**
 * 群组头像规范化保存与失败不写入测试。
 *
 * @author Wreckloud
 * @since 2026-10-11
 */
class GroupServiceTests {

    @Test
    void onlyActualProfileChangesWriteOneChatNotice() {
        GroupMapper mapper = mock(GroupMapper.class);
        var events = mock(ApplicationEventPublisher.class);
        var notices = mock(ChatSystemNoticeService.class);
        var service = new GroupService(mapper, Clock.systemUTC(), events, mock(GroupRtcAccessService.class), notices);
        var owner = new AuthenticatedUser(UUID.randomUUID(), "群主", false);
        UUID id = UUID.randomUUID();
        when(mapper.lockAccountState()).thenReturn(1L);
        when(mapper.activeUser(owner.id())).thenReturn(true);
        when(mapper.lockOwner(id)).thenReturn(owner.id().toString());
        when(mapper.memberExists(id, owner.id())).thenReturn(true);
        when(mapper.findGroup(id, owner.id())).thenReturn(new GroupView(id, "小队", "", "",
                GroupRole.OWNER, 1, null, null, null, null, false, true));

        service.updateGroup(id, owner, new UpdateGroupRequest(" 小队 ", null, ""));
        service.setMemberInvitations(id, owner, true);
        service.setMemberProfileEditing(id, owner, false);
        verify(events, times(2)).publishEvent(new GroupDetailsChangedEvent(id));
        verify(events, never()).publishEvent(any(GroupChangedEvent.class));

        service.updateGroup(id, owner, new UpdateGroupRequest("周末小队", "新简介", null));
        verify(notices).groupProfileChanged(eq(id), eq(owner.id()), eq("将群名改为“周末小队”，修改了群描述"), any());
        verify(events).publishEvent(new GroupChangedEvent(id, false));
    }

    @Test
    void shouldReadLockedRoomAndThenCheckMembership() {
        GroupMapper mapper = mock(GroupMapper.class);
        GroupService service = new GroupService(mapper, Clock.systemUTC(), mock(ApplicationEventPublisher.class),
                mock(GroupRtcAccessService.class), mock(ChatSystemNoticeService.class));
        AuthenticatedUser user = new AuthenticatedUser(UUID.randomUUID(), "成员", false);
        UUID groupId = UUID.randomUUID();
        UUID roomKey = UUID.randomUUID();
        when(mapper.lockRtcGroupForIssuance(groupId)).thenReturn(new GroupMapper.LockedRtcGroup(roomKey.toString(), false));
        when(mapper.memberExists(groupId, user.id())).thenReturn(true);

        assertThat(service.lockMemberRoomKey(groupId, user)).isEqualTo(roomKey);
        var queries = inOrder(mapper);
        queries.verify(mapper).lockRtcGroupForIssuance(groupId);
        queries.verify(mapper).memberExists(groupId, user.id());
        queries.verify(mapper).restricted(user.id());
        queries.verifyNoMoreInteractions();
    }

    @Test
    void shouldCheckMembershipBeforeDisclosingRoomSuspension() {
        GroupMapper mapper = mock(GroupMapper.class);
        GroupService service = new GroupService(mapper, Clock.systemUTC(), mock(ApplicationEventPublisher.class),
                mock(GroupRtcAccessService.class), mock(ChatSystemNoticeService.class));
        AuthenticatedUser user = new AuthenticatedUser(UUID.randomUUID(), "成员", false);
        UUID groupId = UUID.randomUUID();
        when(mapper.lockRtcGroupForIssuance(groupId)).thenReturn(new GroupMapper.LockedRtcGroup(UUID.randomUUID().toString(), true));

        assertThatThrownBy(() -> service.lockMemberRoomKey(groupId, user))
                .isInstanceOf(GroupException.class).hasMessage("群组不存在或你已不在此群");
        when(mapper.memberExists(groupId, user.id())).thenReturn(true);
        assertThatThrownBy(() -> service.lockMemberRoomKey(groupId, user))
                .isInstanceOf(GroupException.class).hasMessage("群组已停用，暂时只能查看历史消息");
    }

    @Test
    void shouldReadOnlySameGroupMemberProfile() {
        GroupMapper mapper = mock(GroupMapper.class);
        when(mapper.lockAccountState()).thenReturn(1L);
        when(mapper.activeUser(any())).thenReturn(true);
        GroupService service = new GroupService(mapper, Clock.systemUTC(), mock(ApplicationEventPublisher.class),
                mock(GroupRtcAccessService.class), mock(ChatSystemNoticeService.class));
        AuthenticatedUser user = new AuthenticatedUser(UUID.randomUUID(), "成员", false);
        UUID groupId = UUID.randomUUID();
        UUID targetId = UUID.randomUUID();
        when(mapper.memberExists(groupId, user.id())).thenReturn(true);
        when(mapper.findMemberProfile(groupId, targetId, user.id()))
                .thenReturn(new GroupMemberProfileResponse(targetId, "今晚开黑", 0L));

        assertThat(service.findMemberProfile(groupId, targetId, user).signature()).isEqualTo("今晚开黑");
        assertThatThrownBy(() -> service.findMemberProfile(groupId, UUID.randomUUID(), user))
                .isInstanceOf(GroupException.class).hasMessage("成员资料不存在或已无法访问");
        AuthenticatedUser outsider = new AuthenticatedUser(UUID.randomUUID(), "其他用户", false);
        assertThatThrownBy(() -> service.findMemberProfile(groupId, targetId, outsider))
                .isInstanceOf(GroupException.class).hasMessage("群组不存在或你已不在此群");
    }

    @Test
    void shouldStoreAndReturnNormalizedAvatar() throws Exception {
        GroupMapper mapper = mock(GroupMapper.class);
        when(mapper.lockAccountState()).thenReturn(1L);
        when(mapper.activeUser(any())).thenReturn(true);
        when(mapper.membersCanCreateGroups()).thenReturn(true);
        AuthenticatedUser user = new AuthenticatedUser(UUID.randomUUID(), "群主", false);
        ArgumentCaptor<ChatGroup> inserted = ArgumentCaptor.forClass(ChatGroup.class);
        when(mapper.findGroup(any(UUID.class), eq(user.id()))).thenAnswer(invocation -> {
            ChatGroup group = inserted.getValue();
            return new GroupView(group.id(), group.name(), group.description(), group.avatar(),
                    GroupRole.OWNER, 1, group.createdAt(), group.updatedAt(), null, null, false, true);
        });
        when(mapper.findMembers(any(UUID.class))).thenReturn(List.of());
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(512, 512, BufferedImage.TYPE_INT_ARGB), "png", output);
        String avatar = "data:image/png;base64," + Base64.getEncoder().encodeToString(output.toByteArray());
        // 插入时捕获真正写入数据库的图片，再让查询返回同一份资料。
        when(mapper.insertGroup(inserted.capture(), eq(false))).thenReturn(1);

        var result = new GroupService(mapper, Clock.systemUTC(), mock(ApplicationEventPublisher.class),
                mock(GroupRtcAccessService.class), mock(ChatSystemNoticeService.class))
                .createGroup(user, new CreateGroupRequest(" 小队 ", " 描述 ", avatar));

        verify(mapper).insertGroup(any(ChatGroup.class), eq(false));
        assertThat(result.avatar()).isEqualTo(inserted.getValue().avatar()).isNotEqualTo(avatar);
        byte[] storedBytes = Base64.getDecoder().decode(result.avatar().substring(result.avatar().indexOf(',') + 1));
        BufferedImage stored = ImageIO.read(new ByteArrayInputStream(storedBytes));
        assertThat(stored.getWidth()).isEqualTo(256);
        assertThat(stored.getRGB(0, 0) >>> 24).isZero();
    }

    @Test
    void shouldRejectDamagedAvatarBeforeWritingGroup() {
        GroupMapper mapper = mock(GroupMapper.class);
        when(mapper.lockAccountState()).thenReturn(1L);
        when(mapper.activeUser(any())).thenReturn(true);
        when(mapper.membersCanCreateGroups()).thenReturn(true);
        GroupService service = new GroupService(mapper, Clock.systemUTC(), mock(ApplicationEventPublisher.class),
                mock(GroupRtcAccessService.class), mock(ChatSystemNoticeService.class));
        AuthenticatedUser user = new AuthenticatedUser(UUID.randomUUID(), "群主", false);

        assertThatThrownBy(() -> service.createGroup(user,
                new CreateGroupRequest("小队", "", "data:image/png;base64,YWJj")))
                .isInstanceOf(GroupException.class).hasMessage("头像文件无效");
        verify(mapper, never()).insertGroup(any(), eq(false));
    }
}
