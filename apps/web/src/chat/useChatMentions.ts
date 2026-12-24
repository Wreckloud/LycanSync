import { computed, nextTick, ref, watch, type Ref } from 'vue';
import type { GroupMember } from '../group/groupApi';
import type { ChatMentions } from './chatApi';

type Option = Pick<GroupMember, 'userId' | 'nickname' | 'avatar'>;
interface Selected { start: number; end: number; userId: string }

export function useChatMentions(text: Ref<string>, input: Ref<HTMLTextAreaElement | null>,
  members: () => GroupMember[], ownId: string, owner: () => boolean, editing: () => boolean) {
  const query = ref<{ start: number; end: number; term: string }>();
  const active = ref(0);
  let selected: Selected[] = [];
  const options = computed<Option[]>(() => {
    if (!query.value || editing()) return [];
    const term = query.value.term.toLowerCase();
    const matches: Option[] = members().filter(member => member.userId !== ownId && member.nickname.toLowerCase().includes(term));
    if (owner() && '所有人'.includes(term)) matches.push({ userId: 'all', nickname: '所有人', avatar: '' });
    return matches;
  });

  function close() { query.value = undefined; }
  watch(text, (next, previous) => {
    close();
    // 修改原消息期间输入框临时借给编辑器，退出时会原样恢复草稿。
    if (editing() || !selected.length) return;
    // 只保留改动区间以外的选择，不能因粘贴同名文字把提醒转给其他人。
    let start = 0, end = previous.length;
    const delta = next.length - previous.length;
    while (start < Math.min(next.length, previous.length) && next[start] === previous[start]) start++;
    while (end > start && end + delta > start && previous[end - 1] === next[end + delta - 1]) end--;
    selected = selected.filter(item => {
      if (item.end <= start) return true;
      if (item.start < end) return false;
      item.start += delta;
      item.end += delta;
      return true;
    });
  }, { flush: 'sync' });

  function search(event: Event) {
    const el = input.value;
    if (!el || editing() || (event as InputEvent).isComposing || (event as InputEvent).inputType === 'insertFromPaste'
        || el.selectionStart !== el.selectionEnd) return close();
    const end = el.selectionStart;
    const match = /(?:^|[^a-zA-Z0-9_.@])@([^@\s]{0,32})$/u.exec(el.value.slice(0, end));
    if (!match) return close();
    active.value = 0;
    query.value = { start: end - match[1].length - 1, end, term: match[1] };
  }

  async function choose(member: Option) {
    if (!query.value || !input.value) return;
    const { start, end } = query.value;
    const label = '@' + member.nickname;
    const updated = text.value.slice(0, start) + label + ' ' + text.value.slice(end);
    if (updated.length > input.value.maxLength) {
      input.value.setCustomValidity('消息太长，无法插入提及。请先缩短正文。');
      input.value.reportValidity();
      input.value.setCustomValidity('');
      close();
      return;
    }
    text.value = updated;
    selected.push({ start, end: start + label.length, userId: member.userId });
    close();
    await nextTick();
    const caret = start + label.length + 1;
    input.value?.focus({ preventScroll: true });
    input.value?.setSelectionRange(caret, caret);
  }

  function navigate(event: KeyboardEvent) {
    if (!options.value.length || event.shiftKey || !['Escape', 'ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return false;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') close();
    else if (event.key === 'Enter') void choose(options.value[active.value] ?? options.value[0]);
    else {
      const size = options.value.length;
      active.value = (active.value + (event.key === 'ArrowDown' ? 1 : -1) + size) % size;
      document.getElementById('chat-mention-' + active.value)?.scrollIntoView({ block: 'nearest' });
    }
    return true;
  }

  function targets(): ChatMentions | undefined {
    if (!selected.length) return;
    const ids = new Set(selected.map(item => item.userId));
    const all = ids.delete('all');
    return { userIds: [...ids], all };
  }

  return { options, active, search, choose, close, navigate, targets };
}
