export const SHARE_BASE = 'https://ftoers.web.app/virtual/';
export const SHORT_LINK_PATH = /^\/s\/([a-f0-9]{32})\/?$/;

const productionPreviewOrigin = 'https://solve-replay.ftoers-fto-simulator.workers.dev';
const previewOrigin = import.meta.env?.VITE_REPLAY_PREVIEW_ORIGIN ?? productionPreviewOrigin;

export function shortLinkURL(code) {
  return previewOrigin ? new URL('/s/' + code, previewOrigin).href : SHARE_BASE + '#short=' + code;
}

export function previewLinkCode(url) {
  if (
    url.origin !== productionPreviewOrigin &&
    (!previewOrigin || url.origin !== new URL(previewOrigin).origin)
  )
    return null;
  return SHORT_LINK_PATH.exec(url.pathname)?.[1] ?? null;
}
