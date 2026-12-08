// Admin review totals share the existing paginated queue RPC.
export function mountAvatarReviews(host, { rpc, getProfile }) {
  if (!host) return { refresh: async () => {} };
  let count = 0,
    owner = null,
    revision = 0,
    inFlight = null;
  function render() {
    const button = host.querySelector('#ft-account-trigger');
    if (!button) return;
    let badge = button.querySelector('.avatar-review-count');
    const profile = getProfile();
    const show =
      profile?.admin && profile.id === owner && button.dataset.signedIn === 'true' && count > 0;
    const descriptions = new Set(
      (button.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean),
    );
    if (!show) {
      badge?.remove();
      descriptions.delete('avatar-review-count');
    } else {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'avatar-review-count';
        badge.id = 'avatar-review-count';
        badge.setAttribute('role', 'img');
        button.append(badge);
      }
      const label = `${count} pending ${count === 1 ? 'review' : 'reviews'}`;
      if (badge.textContent !== String(count)) badge.textContent = String(count);
      if (badge.getAttribute('aria-label') !== label) {
        badge.setAttribute('aria-label', label);
        badge.title = label;
      }
      descriptions.add(badge.id);
    }
    if (descriptions.size) button.setAttribute('aria-describedby', [...descriptions].join(' '));
    else button.removeAttribute('aria-describedby');
  }
  async function refresh() {
    const profile = getProfile();
    if (owner !== profile?.id || !profile?.admin) {
      owner = profile?.id;
      count = 0;
      revision++;
      render();
    }
    if (!profile?.admin || !navigator.onLine) return;
    if (inFlight?.owner === profile.id) return inFlight.promise;
    const version = ++revision;
    const request = { owner: profile.id };
    request.promise = (async () => {
      try {
        const page = await rpc('review_queue_page', {
          review_state: 'active',
          category: 'all',
          after_cursor: null,
        });
        if (version !== revision || profile.id !== getProfile()?.id || !getProfile()?.admin) return;
        const pending = page?.counts?.pending;
        if (!Number.isSafeInteger(pending) || pending < 0) return;
        count = pending;
        render();
      } catch {
        // Keep the last known total through a temporary connection failure.
      } finally {
        if (inFlight === request) inFlight = null;
      }
    })();
    inFlight = request;
    return request.promise;
  }
  new MutationObserver(render).observe(host, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-signed-in'],
  });
  document.addEventListener('ftoers-submission-reviewed', () => {
    revision++;
    inFlight = null;
    refresh();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  window.addEventListener('focus', refresh);
  window.addEventListener('online', refresh);
  const timer = setInterval(() => {
    if (!document.hidden) refresh();
  }, 60000);
  window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
  render();
  return { refresh };
}
