import { effectScope, ref } from 'vue';
import { expect, it } from 'vitest';
import { useChatMentions } from './useChatMentions';

it('提及跟随草稿位置，同名按账号区分，编辑原消息或粘贴普通文本不增加提醒', async () => {
  const scope = effectScope();
  const text = ref('');
  const input = ref({ value: '', selectionStart: 0, selectionEnd: 0, maxLength: 2000,
    focus() {}, setSelectionRange() {} } as unknown as HTMLTextAreaElement);
  const editing = ref(false);
  const members = ['a', 'b', 'self'].map(userId => ({ userId, role: 'MEMBER' as const, nickname: '小鹿', avatar: '', joinedAt: '' }));
  const mentions = scope.run(() => useChatMentions(text, input, () => members, 'self', () => false, () => editing.value))!;
  function type(value: string, inputType = 'insertText') {
    text.value = input.value.value = value;
    input.value.selectionStart = input.value.selectionEnd = value.length;
    mentions.search({ inputType } as InputEvent);
  }
  try {
    type('me@example');
    expect(mentions.options.value).toHaveLength(0);
    type('@小鹿', 'insertFromPaste');
    expect(mentions.options.value).toHaveLength(0);
    expect(mentions.targets()).toBeUndefined();
    type('@');
    expect(mentions.options.value.map(member => member.userId)).toEqual(['a', 'b']);
    await mentions.choose(mentions.options.value[1]);
    text.value = '今晚 ' + text.value;
    const draft = text.value;
    editing.value = true;
    text.value = '修改上一条消息';
    text.value = draft;
    editing.value = false;
    expect(mentions.targets()).toEqual({ userIds: ['b'], all: false });
    text.value = '今晚 @小狼 ';
    expect(mentions.targets()).toBeUndefined();
  } finally { scope.stop(); }
});
