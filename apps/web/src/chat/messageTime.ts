const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const clockFormatter = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const weekdayFormatter = new Intl.DateTimeFormat('zh-CN', { weekday: 'short' });
const dateFormatter = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
const fullFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: 'long', day: 'numeric', weekday: 'short',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function localDateKey(value: string) {
  const date = new Date(value);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function formatMessageTime(value: string, now: Date) {
  const date = new Date(value);
  // 按本地日历日比较，跨午夜及夏令时切换不能用相差 24 小时判断。
  const days = (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
    - Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())) / 86_400_000;
  const time = timeFormatter.format(date);
  const full = fullFormatter.format(date);
  if (days === 0) return { short: time, full };
  if (days === 1) return { short: `昨天 ${time}`, full };
  const weekday = weekdayFormatter.format(date);
  if (days > 1 && days < 7) return { short: `${weekday} ${time}`, full };
  const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`;
  const year = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}年`;
  return { short: `${year}${monthDay} ${weekday} ${time}`, full };
}

export function formatMessageClock(value: string) {
  return clockFormatter.format(new Date(value));
}

export function formatMessageDivider(value: string, now: Date, showDate: boolean) {
  const date = new Date(value);
  const time = timeFormatter.format(date);
  if (!showDate) return time;
  const label = date.toDateString() === now.toDateString() ? '今天' : dateFormatter.format(date);
  return label + ' ' + time;
}

export function formatFullMessageTime(value: string) {
  return fullFormatter.format(new Date(value));
}
