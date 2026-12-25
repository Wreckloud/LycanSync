/** 原生控件等待保存时仍拦截操作，只有本来可用的控件保留亮度。 */
export function pendingControl(busy = false, disabled = false) {
  return { disabled: busy || disabled, 'data-pending': busy && !disabled ? '' : undefined };
}
