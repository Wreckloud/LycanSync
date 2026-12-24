package com.lycansync.api.group.mapper;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.LocalDate;
import java.util.Set;
import java.util.UUID;

/**
 * 服务器每日汇总，活跃账号标识只用于当天去重。
 * @author Wreckloud
 * @since 2026-12-24
 */
@Mapper
public interface ServerUsageMapper {
    void active(@Param("day") LocalDate day, @Param("users") Set<UUID> users);
    void accumulate(@Param("day") LocalDate day, @Param("uploads") long uploads, @Param("downloads") long downloads,
                    @Param("voice") Integer voice, @Param("shares") Integer shares);
    void forgetBefore(@Param("day") LocalDate day);
}
