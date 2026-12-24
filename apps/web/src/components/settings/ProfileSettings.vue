<script setup lang="ts">
import { computed, nextTick, ref, toRef } from 'vue';
import { Pencil, UserRound } from '@lucide/vue';
import type { AuthUser, ProfileUpdate } from '../../auth/authApi';
import AvatarCropDialog from '../AvatarCropDialog.vue';
import DialogTransition from '../DialogTransition.vue';
import InlineFeedback from '../InlineFeedback.vue';
import { useAvatarCrop } from '../../profile/useAvatarCrop';
import { useProfileDraft } from '../../profile/useProfileDraft';
import { formatRegistrationDate } from '../../profile/registrationDate';

const props = defineProps<{
  user: AuthUser;
  saveProfile: (profile: ProfileUpdate) => Promise<AuthUser>;
}>();
const { nickname, nicknameError, avatar, signature, busy, error, errorField, dirty, save: saveDraft, resetDraft } = useProfileDraft(toRef(props, 'user'), props.saveProfile);
const avatarInput = ref<HTMLInputElement | null>(null);
const nicknameInput = ref<HTMLInputElement | null>(null);
const nicknameButton = ref<HTMLButtonElement | null>(null);
const editingNickname = ref(false);
const savingAvatar = ref(false);
const avatarError = ref('');
const { cropSource, picking, pickAvatar, editAvatar, clearCrop } = useAvatarCrop(avatarError);
const registrationDate = computed(() => formatRegistrationDate(props.user.createdAt));
const cropping = computed(() => !!cropSource.value);

async function finishEditing(field: 'avatar' | 'nickname' | 'signature' | null = null) {
  if (picking.value || cropSource.value) return false;
  if (field === 'nickname' && nicknameError.value) return false;
  // 返回值只表示可以结束编辑；保存失败回退资料，保留错误，不阻断离开设置。
  if (busy.value || dirty.value) {
    if (!await saveDraft(field)) resetDraft();
  }
  editingNickname.value = false;
  return true;
}

async function editNickname() {
  if (busy.value) return;
  editingNickname.value = true;
  await nextTick();
  nicknameInput.value?.focus();
  nicknameInput.value?.select();
}

async function applyAvatar(value: string) {
  avatar.value = value;
  clearCrop();
  savingAvatar.value = true;
  try { await finishEditing('avatar'); }
  finally { savingAvatar.value = false; }
}

async function submitNickname(event: KeyboardEvent) {
  if (event.isComposing) return;
  event.preventDefault();
  if (await finishEditing('nickname')) {
    await nextTick();
    nicknameButton.value?.focus();
  }
}

defineExpose({ finishEditing, cropping });
</script>

<template>
  <section class="settings-section profile-settings" :inert="!!user.restrictionReason">
    <div class="profile-details">
      <div class="profile-identity">
        <div class="profile-avatar-area"><button type="button" class="profile-avatar-preview" aria-label="修改头像" :aria-busy="savingAvatar" :disabled="busy || picking" @click="avatar ? editAvatar(avatar) : avatarInput?.click()">
          <img v-if="avatar" :src="avatar" class="profile-avatar" alt="头像预览" referrerpolicy="no-referrer" />
          <UserRound v-else :size="42" />
          <span class="profile-avatar-overlay" aria-hidden="true"><Pencil :size="20" /><span>编辑</span></span>
        </button><div class="avatar-actions">
          <button type="button" class="avatar-action" :disabled="busy || picking" @click="avatarInput?.click()">更换头像</button>
        </div></div>
        <input ref="avatarInput" type="file" hidden aria-label="上传头像" accept="image/png,image/jpeg" @change="pickAvatar" />
        <div class="profile-nickname">
          <input v-if="editingNickname" ref="nicknameInput" v-model="nickname" aria-label="昵称" maxlength="32"
            :readonly="busy" :aria-invalid="!nickname.trim() || !!nicknameError" aria-describedby="profile-nickname-feedback" @blur="finishEditing('nickname')" @keydown.enter="submitNickname" />
          <button v-else ref="nicknameButton" type="button" :aria-label="`修改昵称，${nickname}`" :disabled="busy" @click="editNickname">
            <span>{{ nickname }}</span><Pencil :size="15" aria-hidden="true" />
          </button>
          <span class="profile-registration">注册于 <time v-if="registrationDate" :datetime="user.createdAt">{{ registrationDate }}</time><span v-else>暂不可用</span></span>
          <InlineFeedback id="profile-nickname-feedback" :message="nicknameError || (errorField === 'nickname' ? error : '')" />
        </div>
        <InlineFeedback class="profile-avatar-feedback" :message="avatarError || (errorField === 'avatar' ? error : '')" />
      </div>
      <div class="profile-signature">
        <div class="profile-signature-heading"><label for="profile-signature">个性签名 <span>选填</span></label>
          <span class="profile-signature-count">{{ signature.length }} / 40</span></div>
        <textarea id="profile-signature" v-model="signature" aria-label="个性签名" maxlength="40" rows="2"
          :readonly="busy" aria-describedby="profile-signature-feedback" placeholder="写一句想让朋友看到的话" @blur="finishEditing('signature')" />
        <InlineFeedback id="profile-signature-feedback" :message="errorField === 'signature' ? error : ''" />
      </div>
    </div>
    <InlineFeedback class="profile-save-feedback" :class="{ 'is-pending': errorField !== null || !error }"
      :message="errorField === null ? error : ''" :pending="picking ? '正在读取图片…' : busy ? '正在保存…' : ''" />
    <DialogTransition>
    <AvatarCropDialog v-if="cropSource" :key="cropSource.previewUrl" :source="cropSource" title="调整头像"
      @apply="applyAvatar" @replace="pickAvatar" @cancel="clearCrop" />
    </DialogTransition>
  </section>
</template>

<style scoped>
.profile-settings { position: relative; max-width: 820px; gap: 4px; padding-bottom: 24px; border-bottom: 1px solid var(--border-soft); }
/* 进度使用资料区已有的底部留白，不因慢请求增加一行。 */
.profile-save-feedback.is-pending { position: absolute; left: 0; right: 0; bottom: 4px; }
.profile-details { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 24px; align-items: center; padding-top: 4px; }
.profile-identity { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; min-width: 0; }
.profile-avatar-feedback { flex-basis: 100%; }
.profile-avatar-area { position: relative; flex-shrink: 0; padding-bottom: 20px; }
.profile-avatar-area > .avatar-actions { top: auto; bottom: 0; }
.profile-avatar-preview { position: relative; flex-shrink: 0; width: 76px; height: 76px; display: grid; place-items: center; overflow: hidden; padding: 0; border: 0; border-radius: 50%; background: var(--panel-raised); color: var(--muted); cursor: pointer; }
.profile-avatar { width: 100%; height: 100%; object-fit: cover; border-radius: inherit; }
.profile-avatar-overlay { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; background: #0009; color: white; font-size: 12px; opacity: 0; transition: opacity var(--motion-surface-duration) ease; }
.profile-avatar-preview:hover .profile-avatar-overlay, .profile-avatar-preview:focus-visible .profile-avatar-overlay { opacity: 1; }
.profile-avatar-preview:disabled { opacity: 1; }
.profile-nickname { display: grid; grid-template-rows: 40px 20px; gap: 4px; min-width: 0; flex: 1; }
.profile-nickname button { display: flex; align-items: center; justify-content: flex-start; gap: 12px; min-width: 0; min-height: 40px; padding: 6px 9px; border: 0; border-radius: 6px; background: transparent; color: var(--text); text-align: left; cursor: pointer; }
.profile-nickname button span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 20px; font-weight: 600; line-height: 24px; }
.profile-nickname button svg { flex-shrink: 0; color: var(--muted); }
.profile-nickname input { width: 100%; min-height: 40px; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--panel); color: var(--text); font-size: 20px; font-weight: 600; line-height: 24px; }
.profile-registration { min-width: 0; overflow: hidden; padding-left: 9px; color: var(--muted); font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }
.profile-signature { display: grid; gap: 4px; min-width: 0; }
.profile-signature-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.profile-signature label { font-size: 14px; font-weight: 500; }
.profile-signature label span { padding-left: 6px; color: var(--muted); font-size: 12px; font-weight: 400; }
.profile-signature textarea { width: 100%; height: 64px; resize: none; padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--panel); color: var(--text); font: inherit; line-height: 22px; }
.profile-signature textarea:disabled { opacity: .5; }
.profile-signature-count { flex-shrink: 0; color: var(--muted); font-size: 12px; }
@media (max-width: 760px) { .profile-details { grid-template-columns: minmax(0, 1fr); gap: 16px; } }
@media (max-width: 520px) { .profile-identity { gap: 12px; } .profile-avatar-preview { width: 62px; height: 62px; } .profile-nickname button span, .profile-nickname input { font-size: 17px; } }
</style>
