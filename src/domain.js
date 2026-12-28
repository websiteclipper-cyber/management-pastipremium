export const minute = 60_000;
export const dayLength = 24 * 60 * minute;
const offset = 7 * 60 * minute;
export const defaultSettings = {
  name: 'Ruang Kerja',
  minutes: 480,
  target: 20,
  rate: 500,
  days: [1, 2, 3, 4, 5],
  cutoff: '',
};

export function workday(time = Date.now()) {
  return new Date(time + offset).toISOString().slice(0, 10);
}

export function timestamp(day, time = '00:00') {
  return Date.parse(day + 'T' + time + ':00+07:00');
}

export function validDay(day) {
  return typeof day === 'string' && /^\d{4}-\d\d-\d\d$/.test(day)
    && Number.isFinite(timestamp(day)) && workday(timestamp(day)) === day;
}

export function isWorkday(day, settings) {
  return settings.days.includes(new Date(day + 'T00:00:00Z').getUTCDay());
}

export function parseLocal(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) || !validDay(value.slice(0, 10))) {
    return NaN;
  }
  return Date.parse(value + ':00+07:00');
}

export function elapsed(shift, now = Date.now()) {
  const recordedEnd = shift.end_at ?? shift.detached_at;
  const end = recordedEnd ?? now;
  // Preserve historical breaks and stop counting any open pause from the previous version.
  const breakMs = shift.corrected_break == null
    ? shift.break_ms + (recordedEnd == null || shift.pause_at == null ? 0 : Math.max(0, recordedEnd - shift.pause_at))
    : shift.corrected_break * minute;
  return {
    effective: Math.max(0, end - shift.start_at - breakMs),
    breakMs,
    end,
  };
}

const isHost = (host, base) => host === base || host.endsWith('.' + base);
const tracking = /^(utm_.+|fbclid|gclid|igshid|_ga)$/i;

export function videoLink(input) {
  if (typeof input !== 'string' || input.length > 1600) return null;
  let parsed;
  try { parsed = new URL(input.trim()); } catch { return null; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || !parsed.hostname.includes('.')) return null;
  const host = parsed.hostname.toLowerCase();
  let platform = 'Lainnya';
  let id;
  if (isHost(host, 'tiktok.com')) {
    platform = 'TikTok';
    id = parsed.pathname.match(/\/video\/(\d+)(?:\/|$)/)?.[1];
  } else if (isHost(host, 'instagram.com')) {
    platform = 'Instagram';
    id = parsed.pathname.match(/\/(?:reels?|p|tv)\/([A-Za-z0-9_-]+)(?:\/|$)/)?.[1];
  } else if (isHost(host, 'youtube.com') || host === 'youtu.be') {
    platform = 'YouTube';
    if (host === 'youtu.be') id = parsed.pathname.split('/')[1];
    else id = parsed.searchParams.get('v') || parsed.pathname.match(/\/(?:shorts|live|embed)\/([A-Za-z0-9_-]+)/)?.[1];
    if (!/^[A-Za-z0-9_-]{11}$/.test(id ?? '')) id = undefined;
  } else if (isHost(host, 'shopee.co.id') || isHost(host, 'shope.ee')) {
    platform = 'Shopee';
  }
  const url = parsed.href;
  parsed.hash = '';
  for (const name of [...parsed.searchParams.keys()]) {
    if (tracking.test(name)) parsed.searchParams.delete(name);
  }
  parsed.searchParams.sort();
  const key = id ? platform.toLowerCase() + ':' + id
    : parsed.host + parsed.pathname.replace(/\/+$/, '') + parsed.search;
  return { url, platform, key };
}

export function reminderDayKey(shift, event) {
  return 'shift:' + shift.id + ':' + event;
}
