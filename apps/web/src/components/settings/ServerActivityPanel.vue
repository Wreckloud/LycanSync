<script setup lang="ts">
import { onMounted, onScopeDispose, ref } from 'vue';
import { ApiRequestError } from '../../auth/authApi';
import { formatAttachmentSize } from '../../chat/chatMedia';
import { eventLabel, eventReason, managementRequest, type ManagementPage, type ServerActivity, type ServerOverview } from '../../settings/serverManagement';
import InlineFeedback from '../InlineFeedback.vue';

const props = defineProps<{ mode: 'overview' | 'history' }>();
const emit = defineEmits<{ denied: [message: string] }>();
const overview = ref<ServerOverview>();
const events = ref<ServerActivity[]>([]);
const more = ref(false);
const busy = ref(false);
const error = ref('');
const lifetime = new AbortController();

async function read(append = false) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    if (props.mode === 'overview') {
      overview.value = await managementRequest<ServerOverview>('overview', 'GET', undefined, lifetime.signal);
    } else {
      const result = await managementRequest<ManagementPage<ServerActivity>>(
        'history?offset=' + (append ? events.value.length : 0), 'GET', undefined, lifetime.signal);
      events.value = append ? events.value.concat(result.items) : result.items;
      more.value = result.hasMore;
    }
  } catch (cause) {
    if (lifetime.signal.aborted) return;
    if (cause instanceof ApiRequestError && [401, 403].includes(cause.status)) emit('denied', cause.message);
    else error.value = '未能读取最新数据，请刷新重试。';
  } finally {
    busy.value = false;
  }
}

function date(value: string) {
  return new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23' });
}

onMounted(() => read());
onScopeDispose(() => lifetime.abort());
</script>

<template>
  <div class="settings-action-row">
    <small>北京时间 · {{ mode === 'overview' ? '按日汇总' : '最近操作在前' }}</small>
    <button class="settings-button" type="button" :disabled="busy" @click="read()">刷新</button>
  </div>
  <InlineFeedback :pending="busy ? '正在读取…' : ''" :message="error" />
  <div class="report-body">
    <template v-if="overview">
      <p v-if="overview.pendingRetry" role="status">本次汇总未写入，正在显示已保存的数据，稍后将自动重试。</p>
      <div class="report-row"><strong>{{ overview.totals.groups }} 个群组 · {{ overview.totals.accounts }} 个账号</strong>
        <span>附件占用 {{ formatAttachmentSize(overview.totals.storedBytes) }}</span></div>
      <div v-if="overview.media" class="report-row">
        <strong>语音 {{ overview.media.voice }} 人 · 共享 {{ overview.media.shares }} 人</strong>
        <small>{{ date(overview.media.sampledAt) }} 采样</small>
      </div>
      <p v-else>暂无近期语音和共享采样。</p>
      <table>
        <thead><tr><th>日期</th><th>活跃</th><th>上传</th><th>下载</th><th>语音峰值</th><th>共享峰值</th></tr></thead>
        <tbody><tr v-for="day in overview.days" :key="day.day">
          <td :title="day.day">{{ day.day.slice(5) }}</td><td>{{ day.activeAccounts }}</td>
          <td>{{ formatAttachmentSize(day.uploadedBytes) }}</td><td>{{ formatAttachmentSize(day.downloadedBytes) }}</td>
          <td>{{ day.peakVoice ?? '—' }}</td><td>{{ day.peakShares ?? '—' }}</td>
        </tr></tbody>
      </table>
      <p v-if="!overview.days.length">暂无每日记录。</p>
      <small>活跃按已登录请求去重。附件含图片和文件。上传统计入库原文件，下载统计原文件响应，含分段播放。</small>
      <small>语音和共享每 15 秒采样，短时峰值可能遗漏。横线表示缺少采样。媒体出口流量未接入。</small>
    </template>
    <template v-if="mode === 'history'">
      <p v-if="!events.length && !error && !busy">暂无管理记录。</p>
      <article v-for="(item, i) in events" :key="i">
        <div class="report-row"><strong>{{ eventLabel[item.action] ?? item.action }}</strong><small>{{ date(item.createdAt) }}</small></div>
        <span :title="item.actorId ?? undefined">{{ item.actor ?? (item.action === 'REDEEM_FAILED' ? '未确认身份' : '系统') }}</span>
        <span v-if="item.targetId" :title="item.targetId"> · {{ item.target ?? item.targetId }}</span>
        <span v-if="item.relatedId && item.relatedId !== item.actorId" :title="item.relatedId"> · {{ item.action === 'JOIN_GROUP' ? '邀请人 ' : '' }}{{ item.related ?? item.relatedId }}</span>
        <small v-if="item.reason"> · {{ eventReason(item.reason) }}</small>
      </article>
      <button v-if="more" class="settings-button" type="button" :disabled="busy" @click="read(true)">查看更多</button>
    </template>
  </div>
</template>

<style scoped>
.report-body { display: grid; align-content: start; gap: 12px; min-height: 0; overflow: auto; overflow-wrap: anywhere; }
.report-row { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 4px; }
.report-body small, th { color: var(--muted); font-size: 12px; font-weight: 400; line-height: 1.6; }
article { font-size: 13px; line-height: 1.65; padding-bottom: 8px; border-bottom: 1px solid var(--border-soft); }
table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
th, td { padding: 8px 1px; text-align: right; border-bottom: 1px solid var(--border-soft); }
th:first-child, td:first-child { text-align: left; white-space: nowrap; }
</style>
