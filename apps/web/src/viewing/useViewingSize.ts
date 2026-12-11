import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import type { Ref } from 'vue';

const DETACHED_CARDS_HEIGHT = 320;
const DETACHED_STAGE_HEIGHT = 344;
// 聚焦画面在完整成员卡片栏上方至少留约 240px，恢复时额外留出拖动余量。
const DETACHED_STAGE_WITH_MEMBERS_HEIGHT = 432;
const DETACHED_STAGE_WITH_MEMBERS_RESTORE_HEIGHT = 456;

interface ViewingSizeOptions {
  active(): boolean;
  detached(): boolean;
  expanded(): boolean;
  showMembers(): boolean;
  preferredHeight(): number | 'max' | null;
  setHeight(height: number): void;
}

export function useViewingSize(panel: Ref<HTMLElement | null>, options: ViewingSizeOptions) {
  const width = ref(600);
  const height = ref(300);
  const maximumHeight = ref(420);
  const shortDetached = ref(false);
  const detachedContentHeight = ref(420);
  const detachedMembersFit = ref(true);
  const detachedResizing = ref(false);
  const minimumHeight = computed(() => Math.min(64, maximumHeight.value));
  let observer: ResizeObserver | undefined;
  let stopObservation: (() => void) | undefined;

  function changeHeight(value: number) {
    height.value = Math.max(minimumHeight.value, Math.min(maximumHeight.value, value));
    options.setHeight(height.value);
  }

  onMounted(() => {
    const element = panel.value!;
    const viewport = element.querySelector<HTMLElement>('.viewing-stage .horizontal-viewport')!;
    const owner = element.ownerDocument.defaultView!;
    const container = element.closest<HTMLElement>('.group-main');
    const overlay = element.closest<HTMLElement>('.voice-panel');
    const watchingWindow = element.closest<HTMLElement>('.watching-window');
    const watchingTitlebar = watchingWindow?.querySelector<HTMLElement>('.watching-titlebar');
    const conversation = container?.querySelector<HTMLElement>('.group-conversation');
    const composer = container?.querySelector<HTMLElement>('.composer');
    const callbar = container?.querySelector<HTMLElement>('.callbar');
    const personal = container?.querySelector<HTMLElement>('.personal-card');
    const members = container?.querySelector<HTMLElement>('.members-directory');
    const memberHeader = members?.querySelector<HTMLElement>('.members-header');
    const memberList = members?.querySelector<HTMLElement>('.members-list');
    let observedMembers: HTMLElement | null = null;
    let frame: number | undefined;
    let detachedResizeEnd: ReturnType<typeof setTimeout> | undefined;
    let lastDetachedHeight: number | undefined;
    let lastDetachedWidth: number | undefined;
    function resize() {
      const measuredWidth = viewport.clientWidth;
      // 遮挡、最小化或暂时隐藏时保留最后的有效尺寸，避免恢复后从零斜向撑开视频。
      if (element.ownerDocument.visibilityState === 'hidden' || measuredWidth <= 0) return;
      // 读取成员内容的自然高度，不把折叠动画的中间高度写成用户偏好。
      width.value = measuredWidth;
      if (watchingWindow) {
        const usableHeight = watchingWindow.clientHeight - (watchingTitlebar?.offsetHeight ?? 0);
        detachedContentHeight.value = usableHeight;
        if (lastDetachedHeight !== undefined && (usableHeight !== lastDetachedHeight || measuredWidth !== lastDetachedWidth)) {
          detachedResizing.value = true;
          clearTimeout(detachedResizeEnd);
          detachedResizeEnd = setTimeout(() => { detachedResizing.value = false; }, 120);
        }
        lastDetachedHeight = usableHeight;
        lastDetachedWidth = measuredWidth;
        shortDetached.value = usableHeight < (shortDetached.value ? DETACHED_STAGE_HEIGHT : DETACHED_CARDS_HEIGHT);
        detachedMembersFit.value = usableHeight >= (detachedMembersFit.value
          ? DETACHED_STAGE_WITH_MEMBERS_HEIGHT : DETACHED_STAGE_WITH_MEMBERS_RESTORE_HEIGHT);
      }
      const memberPanel = options.showMembers() ? element.querySelector<HTMLElement>('.viewing-members-panel') : null;
      if (memberPanel !== observedMembers) {
        if (observedMembers) observer?.unobserve(observedMembers);
        if (memberPanel) observer?.observe(memberPanel);
        observedMembers = memberPanel;
      }
      // 最大吸附高度按布局锚点计算，外框动画的临时位移不能改变吸附落点。
      const anchor = overlay?.classList.contains('is-viewing') ? container : conversation;
      const top = (anchor ?? element).getBoundingClientRect().top;
      let availableHeight = Math.max(0, owner.innerHeight - top);
      if (options.expanded()) availableHeight = element.clientHeight;
      else if (!options.detached() && container) {
        availableHeight = Math.max(0, container.getBoundingClientRect().bottom - top);
        if (overlay) {
          const limit = owner.getComputedStyle(overlay).maxHeight;
          const numeric = Number.parseFloat(limit);
          if (Number.isFinite(numeric)) availableHeight = Math.min(availableHeight,
            limit.endsWith('%') ? container.clientHeight * numeric / 100 : numeric);
        }
        for (const operation of [composer, callbar]) {
          if (operation?.getClientRects().length) {
            availableHeight = Math.min(availableHeight, operation.getBoundingClientRect().top - top);
          }
        }
        if (personal?.getClientRects().length) {
          const firstMember = memberList?.querySelector<HTMLElement>('.group-member-row');
          const listStyle = memberList ? owner.getComputedStyle(memberList) : null;
          const memberSpace = (memberHeader?.offsetHeight ?? 0) + (firstMember?.offsetHeight ?? 0)
            + (Number.parseFloat(listStyle?.paddingTop ?? '0') || 0) + (Number.parseFloat(listStyle?.paddingBottom ?? '0') || 0);
          availableHeight = Math.min(availableHeight, personal.getBoundingClientRect().top - top - memberSpace);
        }
      }
      const memberHeight = options.detached() ? memberPanel?.offsetHeight ?? 0
        : memberPanel?.parentElement?.scrollHeight ?? memberPanel?.offsetHeight ?? 0;
      const handleHeight = overlay?.querySelector<HTMLElement>('.viewing-fold')?.offsetHeight ?? 0;
      maximumHeight.value = Math.max(0, Math.floor(availableHeight - memberHeight - handleHeight));
      const preferredHeight = options.preferredHeight();
      const requestedHeight = options.expanded() || options.detached() || preferredHeight === 'max' ? maximumHeight.value : preferredHeight ?? 480;
      height.value = Math.max(minimumHeight.value, Math.min(maximumHeight.value, requestedHeight));
    }
    observer = new owner.ResizeObserver(() => {
      if (frame !== undefined) return;
      frame = owner.requestAnimationFrame(() => { frame = undefined; resize(); });
    });
    const stopMembers = watch(() => [options.active(), options.showMembers(), options.expanded(), options.preferredHeight()], resize, { flush: 'post' });
    element.ownerDocument.addEventListener('visibilitychange', resize);
    stopObservation = () => {
      stopMembers();
      clearTimeout(detachedResizeEnd);
      element.ownerDocument.removeEventListener('visibilitychange', resize);
      if (frame !== undefined) owner.cancelAnimationFrame(frame);
    };
    observer.observe(element);
    observer.observe(viewport);
    observer.observe(element.ownerDocument.documentElement);
    for (const boundary of [container, composer, callbar, personal, memberHeader, memberList]) {
      if (boundary) observer.observe(boundary);
    }
    resize();
  });
  onScopeDispose(() => { observer?.disconnect(); stopObservation?.(); });

  return { width, height, minimumHeight, maximumHeight, shortDetached, detachedContentHeight, detachedMembersFit, detachedResizing, changeHeight };
}
