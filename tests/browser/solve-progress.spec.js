import { readFile } from 'node:fs/promises';
import { test, expect } from './fixtures.js';
import { waitForApp, openSettings, selectSize } from './helpers.js';
test.setTimeout(60000);
const snap = (page) => page.evaluate(() => window.fto.snapshot());
async function setup(page, size = 7) {
  await page.addInitScript((size) => {
    if (sessionStorage.getItem('progress-seeded')) return;
    sessionStorage.setItem('progress-seeded', 'true');
    localStorage.setItem(
      'master-fto-settings-v1',
      JSON.stringify({ animate: false, animateScrambling: false, disableSounds: true }),
    );
    localStorage.setItem(
      'master-fto-v1',
      JSON.stringify({
        size,
        solves: {
          [size]: {
            history: [{ normal: [1, 1, 1], name: 'U', layer: 'slice', depth: 1, count: 1, dir: 1 }],
            redo: [],
            undoFloor: 1,
            timer: {
              status: 'paused',
              elapsedMs: 8765432,
              scrambleText: 'U',
              times: [{ ms: 4321, at: '2026-12-01T00:00:00Z' }],
            },
          },
        },
      }),
    );
  }, size);
  await page.goto('/');
  await waitForApp(page);
}
test('paused large FTO progress can be downloaded, cancelled, imported and resumed', async ({
  page,
}) => {
  await setup(page);
  const original = await snap(page);
  await expect(page.locator('#export-solve-progress')).toBeVisible();
  const waiting = page.waitForEvent('download');
  await page.locator('#export-solve-progress').click();
  const download = await waiting,
    bytes = await readFile(await download.path());
  const progress = JSON.parse(bytes.toString());
  expect(progress.size).toBe(7);
  expect(progress.solve.timer.elapsedMs).toBe(8765432);
  await page.keyboard.press('KeyJ'); // Resume without turning.
  await page.keyboard.press('KeyJ');
  await page.locator('#mobile-pause').click();
  const changed = await snap(page);
  expect(changed.history.length).toBe(original.history.length + 1);
  await openSettings(page);
  await page.locator('#open-progress-import').click();
  const upload = { name: 'my-progress.txt', mimeType: 'text/plain', buffer: bytes };
  await page.locator('#import-solve-progress').setInputFiles(upload);
  await expect(page.locator('#confirm-message')).toContainText('current solve will be replaced');
  await page.locator('#confirm-cancel').click();
  expect((await snap(page)).history).toEqual(changed.history);
  await page.locator('#import-solve-progress').setInputFiles(upload);
  await page.locator('#confirm-accept').click();
  await expect(page.locator('#progress-import-dialog')).toBeHidden();
  let restored = await snap(page);
  expect(restored.history).toEqual(original.history);
  expect(restored.timer.elapsedMs).toBe(8765432);
  expect(restored.timer.times).toEqual(original.timer.times);
  expect(restored.timer.status).toBe('paused');
  await page.reload();
  await waitForApp(page);
  restored = await snap(page);
  expect(restored.history).toEqual(original.history);
  expect(restored.timer.elapsedMs).toBe(8765432);
  await page.keyboard.press('KeyJ');
  expect((await snap(page)).timer.status).toBe('running');
});
test('backend notices are restricted to 3×3 and progress downloads to larger puzzles', async ({
  page,
}) => {
  await setup(page);
  await page.evaluate(async () => {
    const { network } = await import('/src/network.js');
    network.offline();
  });
  await expect(page.locator('#online-pb-notices')).toBeHidden();
  await expect(page.locator('#leaderboard-status')).toHaveText('');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('#mobile-export-solve-progress')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  await selectSize(page, '3');
  await page.evaluate(async () => {
    const { network } = await import('/src/network.js');
    network.connection.online();
    network.offline();
  });
  await expect(page.locator('#online-pb-notices')).toBeVisible();
  await expect(page.locator('#leaderboard-status')).toContainText('15 seconds');
  await expect(page.locator('#export-solve-progress')).toBeHidden();
  await selectSize(page, '7');
  await expect(page.locator('#online-pb-notices')).toBeHidden();
});
