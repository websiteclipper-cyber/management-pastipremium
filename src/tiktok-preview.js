import { tiktokPreviewSource } from '../public/tiktok.js';

export async function resolveTikTokVideoId(input, request = fetch) {
  let source = tiktokPreviewSource(input);
  const visited = new Set();
  const signal = AbortSignal.timeout(5000);
  for (let hop = 0; source?.shortUrl && hop < 4; hop++) {
    const { shortUrl } = source;
    if (visited.has(shortUrl)) return null;
    visited.add(shortUrl);
    try {
      const response = await request(shortUrl, { redirect: 'manual', signal });
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) return null;
      const target = new URL(location, shortUrl);
      if (target.protocol !== 'https:') return null;
      source = tiktokPreviewSource(target);
    } catch {
      return null;
    }
  }
  return source?.id ?? null;
}
