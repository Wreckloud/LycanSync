package com.lycansync.api.auth.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

/**
 * 账号限制期间向服主提交的申诉。
 * @author Wreckloud
 * @since 2026-12-24
 */
public record AppealRequest(@Schema(description = "替换本次限制的上一条留言")
                            @NotBlank @Size(max = 300) String message) { }
