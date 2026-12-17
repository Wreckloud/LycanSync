const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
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

function formatSeconds(date: Date) {
  return ':' + String(date.getSeconds()).padStart(2, '0');
}

export function formatEditTime(value: string) {
  const date = new Date(value);
  return timeFormatter.format(date) + formatSeconds(date);
}

export function formatMessageTime(value: string, now: Date) {
  const date = new Date(value);
  // 按本地日历日比较，跨午夜及夏令时切换不能用相差 24 小时判断。
  const days = (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
    - Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())) / 86_400_000;
  const weekday = weekdayFormatter.format(date);
  const monthDay = `${date.getMonth() + 1}月${date.getDate()}日`;
  const year = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}年`;
  const calendarDate = year + monthDay;
  let label = `${calendarDate} ${weekday}`;
  let detail = '';
  if (days === 0 || days === 1) {
    detail = label;
    label = days === 0 ? '今天' : '昨天';
  } else if (days > 1 && days < 7) {
    detail = calendarDate;
    label = weekday;
  }
  return {
    short: `${label} ${timeFormatter.format(date)}`,
    seconds: formatSeconds(date),
    detail,
    full: fullFormatter.format(date),
  };
}

export function formatMessageDateDivider(value: string) {
  return dateFormatter.format(new Date(value));
}

export function formatFullMessageTime(value: string) {
  return fullFormatter.format(new Date(value));
}
