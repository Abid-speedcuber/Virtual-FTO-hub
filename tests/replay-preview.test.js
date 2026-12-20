import assert from 'node:assert/strict';
import test from 'node:test';
import { previewLinkCode, shortLinkURL } from '../src/share-links.js';
import worker from '../workers/replay-preview.js';

const code = '6ca4184d71597ef4469ad88b1a9a91c2';
const url = 'https://ftoers-replay.example.test/s/' + code;
const env = { SUPABASE_URL: 'https://database.example.test', SUPABASE_PUBLIC_KEY: 'public' };

test('temporary shares use the deployed preview endpoint by default', () => {
  const link = shortLinkURL(code);
  assert.equal(link, 'https://solve-replay.ftoers-fto-simulator.workers.dev/s/' + code);
  assert.equal(previewLinkCode(new URL(link)), code);
  assert.equal(previewLinkCode(new URL(url)), null);
});

test('serves solve metadata in the first response and opens the existing replay', async (t) => {
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    assert.equal(target.href, env.SUPABASE_URL + '/rest/v1/rpc/get_short_link');
    assert.deepEqual(JSON.parse(options.body), { code });
    return Response.json({
      size: 3,
      solveMs: 27679,
      solver: { username: 'Abid', id: 'private-id' },
    });
  });
  const response = await worker.fetch(new Request(url), env);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Type'), /^text\/html/);
  const body = await response.text();
  assert.match(body, /property="og:title" content="27\.67 FTO single by Abid"/);
  assert.match(
    body,
    /property="og:description" content="Watch the replay on FTOers FTO simulator"/,
  );
  assert.ok(body.includes('https://ftoers.web.app/virtual/#short=' + code));
  assert.ok(!body.includes('private-id'));
});

test('browser navigation redirects directly without rendering a page or fetching the recording', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected lookup'));
  const request = new Request(url, {
    headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' },
  });
  const response = await worker.fetch(request, env);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), 'https://ftoers.web.app/virtual/#short=' + code);
  assert.equal(await response.text(), '');
  assert.equal(fetch.mock.callCount(), 0);
});

test('handles DNF and omits an unknown or invalid solver name', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ size: 3, solveMs: 27670, dnf: true, solver: { username: '"><script>' } }),
  );
  const response = await worker.fetch(new Request(url), env);
  assert.match(await response.text(), /property="og:title" content="DNF FTO single"/);
});

test('distinguishes expired links from a backend outage', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      { code: 'P0001', message: 'This link has expired or does not exist' },
      { status: 400 },
    ),
  );
  assert.equal((await worker.fetch(new Request(url), env)).status, 404);
  fetch.mock.mockImplementation(async () => Response.json({}, { status: 503 }));
  const response = await worker.fetch(new Request(url), env);
  assert.equal(response.status, 503);
  assert.ok((await response.text()).includes('#short=' + code));
});

test('serves an image of the original scramble at the URL advertised in the embed', async (t) => {
  const replay = {
    size: 3,
    solveMs: 27670,
    initial: { scramble: [{ normal: [1, 1, 1], dir: 1, layer: 'outer' }] },
  };
  t.mock.method(globalThis, 'fetch', async () => Response.json(replay));
  const imageURL = url + '/scramble.png';
  const html = await (await worker.fetch(new Request(url), env)).text();
  assert.ok(html.includes(`property="og:image" content="${imageURL}"`));
  const image = await worker.fetch(new Request(imageURL), env);
  assert.equal(image.headers.get('Content-Type'), 'image/png');
  const scrambled = Buffer.from(await image.arrayBuffer());
  assert.equal(scrambled.subarray(1, 4).toString(), 'PNG');
  assert.equal(scrambled.readUInt32BE(16), 1200);
  assert.equal(scrambled.readUInt32BE(20), 630);

  replay.initial.scramble = [];
  const solved = await worker.fetch(new Request(imageURL), env);
  assert.notDeepEqual(scrambled, Buffer.from(await solved.arrayBuffer()));
});
