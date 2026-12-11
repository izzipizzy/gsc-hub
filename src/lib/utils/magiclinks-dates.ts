// The order table, date inputs and weekly exports use the same Moscow civil day.
const moscowClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

export function orderTime(iso: string | null): string {
  const ms = Date.parse(iso ?? '');
  return Number.isFinite(ms) ? moscowClock.format(ms) : '';
}

export function inOrderPeriod(iso: string | null, from: string, to: string): boolean {
  if (!from && !to) return true;
  const day = orderTime(iso).slice(0, 10);
  return !!day && (!from || day >= from) && (!to || day <= to);
}

export function lastOrderWeek(now = new Date()) {
  const to = orderTime(now.toISOString()).slice(0, 10);
  const first = new Date(to + 'T00:00:00Z');
  first.setUTCDate(first.getUTCDate() - 6);
  return { from: first.toISOString().slice(0, 10), to };
}
