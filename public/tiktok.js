export const tiktokPlayerOrigin = 'https://www.tiktok.com';
const tiktokHosts = new Set(['tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com']);
const shortHosts = new Set(['vm.tiktok.com', 'vt.tiktok.com']);

export function tiktokPreviewSource(input) {
  let url;
  try { url = new URL(input); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || !tiktokHosts.has(url.hostname)
      || url.port || url.username || url.password) return null;

  const id = url.pathname.match(/^\/@[\w.-]+\/video\/(\d{1,24})\/?$/)?.[1]
    ?? url.pathname.match(/^\/v\/(\d{1,24})\.html$/)?.[1];
  if (id) return { id };

  const shortPath = shortHosts.has(url.hostname) ? /^\/[a-z0-9]{1,64}\/?$/i : /^\/t\/[a-z0-9]{1,64}\/?$/i;
  if (shortPath.test(url.pathname)) return { shortUrl: 'https://' + url.hostname + url.pathname };
  return null;
}
