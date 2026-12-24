package com.lycansync.api.group.mapper;

import com.lycansync.api.group.dto.ServerManagement;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * 服主配置、全服列表及管理记录的数据访问。
 * @author Wreckloud
 * @since 2026-12-06
 */
@Mapper
public interface ServerManagementMapper {
    void setFreeSlots(@Param("id") UUID id, @Param("available") int available);
    void setGroupCreation(@Param("allowed") boolean allowed);
    List<ServerManagement.Group> groups(@Param("search") String search, @Param("offset") int offset, @Param("limit") int limit);
    ServerManagement.Group group(@Param("id") UUID id);
    List<ServerManagement.Member> members(@Param("search") String search, @Param("offset") int offset, @Param("limit") int limit);
    ServerManagement.Member member(@Param("id") UUID id);
    void suspend(@Param("id") UUID id, @Param("now") Instant now, @Param("reason") ServerManagement.SuspensionReason reason);
    void resume(@Param("id") UUID id, @Param("now") Instant now);
    void restrict(@Param("id") UUID id, @Param("reason") String reason, @Param("blocked") boolean blocked);
    void ban(@Param("id") UUID id, @Param("now") Instant now);
    void unban(@Param("id") UUID id);
    ServerManagement.Totals totals();
    List<ServerManagement.Daily> daily();
    List<ServerManagement.Activity> history(@Param("offset") int offset, @Param("limit") int limit);
    void appendEvent(@Param("actor") UUID actor, @Param("target") UUID target, @Param("action") String action,
                     @Param("reason") String reason, @Param("related") UUID related, @Param("now") Instant now);
    List<ServerManagement.Event> events(@Param("target") UUID target);
}
