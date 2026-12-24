package com.lycansync.api.chat.event;

/**
 * 原文件完成入库，供事务提交后统计。
 * @author Wreckloud
 * @since 2026-12-24
 */
public record ChatFileStored(long bytes) { }
