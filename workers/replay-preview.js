import { SHARE_BASE, SHORT_LINK_PATH } from '../src/share-links.js';
import { formatTime } from '../src/solve-timer.js';
import { hasScramble, IMAGE_HEIGHT, IMAGE_WIDTH, scrambleImage } from './scramble-image.js';

const DEFAULT_IMAGE = SHARE_BASE + 'social-preview.png';
const escapeHTML = (value) =>
  value.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );

function page(request, status, title, description, target, imagePath) {
  const url = new URL(request.url);
  const version = url.searchParams.get('v');
  const revision = /^\d{1,4}$/.test(version ?? '') ? '?v=' + version : '';
  const canonical = url.origin + url.pathname + revision;
  const heading = escapeHTML(title);
  const summary = escapeHTML(description);
  const image = imagePath ? url.origin + imagePath + revision : DEFAULT_IMAGE;
  const body = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${heading}</title>
<meta property="og:type" content="website">
<meta property="og:site_name" content="FTOers">
<meta property="og:title" content="${heading}">
<meta property="og:description" content="${summary}">
<meta property="og:url" content="${escapeHTML(canonical)}">
<meta property="og:image" content="${escapeHTML(image)}">
<meta property="og:image:width" content="${imagePath ? IMAGE_WIDTH : 1200}">
<meta property="og:image:height" content="${imagePath ? IMAGE_HEIGHT : 630}">
${imagePath ? '<meta property="og:image:alt" content="All eight faces of the scrambled FTO">' : ''}
<meta name="twitter:card" content="summary_large_image">
</head><body>
<h1>${heading}</h1><p>${summary}</p>
<a href="${escapeHTML(target ?? SHARE_BASE)}">${target ? 'Watch replay' : 'Open FTO Simulator'}</a>
${target ? "<script>location.replace(document.querySelector('a').href)</script>" : ''}
</body></html>`;
  return new Response(request.method === 'HEAD' ? null : body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      Vary: 'Sec-Fetch-Mode, Sec-Fetch-Dest',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'sha256-51Zd7VuTFDr1lLbcLWgBPh/84t+FEDEOZUgU6z1Y+IA='; base-uri 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    const path = new URL(request.url).pathname;
    const image = path.endsWith('/scramble.png');
    const code = SHORT_LINK_PATH.exec(image ? path.slice(0, -'/scramble.png'.length) : path)?.[1];
    const unavailable = () =>
      page(request, 404, 'Replay unavailable', 'This replay link has expired or does not exist.');
    if (!code) return unavailable();

    const target = SHARE_BASE + '#short=' + code;
    if (
      !image &&
      request.method === 'GET' &&
      request.headers.get('Sec-Fetch-Mode') === 'navigate' &&
      request.headers.get('Sec-Fetch-Dest') === 'document'
    ) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: target,
          'Cache-Control': 'no-store',
          Vary: 'Sec-Fetch-Mode, Sec-Fetch-Dest',
          'Referrer-Policy': 'no-referrer',
        },
      });
    }
    try {
      const response = await fetch(new URL('/rest/v1/rpc/get_short_link', env.SUPABASE_URL), {
        method: 'POST',
        headers: { apikey: env.SUPABASE_PUBLIC_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(4000),
      });
      const data = await response.json();
      if (
        response.status === 400 &&
        data?.code === 'P0001' &&
        data.message === 'This link has expired or does not exist'
      )
        return unavailable();
      if (
        !response.ok ||
        !Number.isInteger(data?.size) ||
        data.size < 2 ||
        !Number.isFinite(data.solveMs) ||
        data.solveMs < 0
      )
        throw Error('Invalid replay response');

      if (image) {
        if (!hasScramble(data)) return Response.redirect(DEFAULT_IMAGE);
        const png = await scrambleImage(data);
        return new Response(request.method === 'HEAD' ? null : png, {
          headers: {
            'Content-Type': png.type,
            'Content-Length': String(png.size),
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }
      const time = data.dnf ? 'DNF' : formatTime(data.solveMs);
      const username = data.solver?.username;
      const solver =
        typeof username === 'string' && /^[A-Za-z0-9_]{3,24}$/.test(username)
          ? ' by ' + username
          : '';
      return page(
        request,
        200,
        `${time} FTO single${solver}`,
        'Watch the replay on FTOers FTO simulator',
        target,
        hasScramble(data) ? `/s/${code}/scramble.png` : undefined,
      );
    } catch {
      if (image) return Response.redirect(DEFAULT_IMAGE);
      return page(
        request,
        503,
        'FTO Simulator replay',
        'The preview is temporarily unavailable.',
        target,
      );
    }
  },
};
