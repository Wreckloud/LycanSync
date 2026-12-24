<script setup lang="ts">
import type { GroupSummary } from '../group/groupApi';

defineProps<{ group: GroupSummary; restricted?: boolean }>();
defineEmits<{ submit: [] }>();
</script>

<template>
  <div class="composer-shell">
    <p v-if="restricted" class="chat-suspended" role="status">账号已限制使用，仍可阅读历史。前往账号设置查看原因或申诉。</p>
    <p v-else-if="group.suspendedAt" class="chat-suspended" role="status">{{ group.suspensionReason === 'SERVICE_ENDED' ? '群组服务已到期' : '群组已由服主停用' }}，暂时无法发消息。</p>
    <!-- 草稿在这个组件的插槽内渲染，逐字输入无需重新遍历整段聊天记录。 -->
    <template v-else>
      <slot name="suggestions" />
      <form class="composer" @submit.prevent="$emit('submit')">
        <slot />
      </form>
    </template>
  </div>
</template>
