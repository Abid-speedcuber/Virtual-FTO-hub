import { test, expect } from './fixtures.js';
import { waitForApp, openSettings, scramble, freezeClock } from './helpers.js';

test.setTimeout(60000);
const snapshot = (page) => page.evaluate(() => window.fto.snapshot());
async function setup(page, preferences = {}) {
  await page.addInitScript((preferences) => {
    if (window.name === 'buffer-settings-saved') return;
    localStorage.setItem(
      'master-fto-settings-v1',
      JSON.stringify({
        animate: false,
        animateScrambling: false,
        follow: false,
        disableSounds: true,
        ...preferences,
      }),
    );
  }, preferences);
  await page.clock.install();
  await page.goto('/');
  await waitForApp(page);
}
// Solve the actual generated scramble in the current hold rather than assuming
// restored inspection data or a particular physical face mapping.
async function finishSolve(page, { holdLast = false } = {}) {
  await scramble(page);
  const keys = await page.evaluate(async () => {
    const { FACES } = await import('/src/puzzle.js');
    const { parseTrigger } = await import('/src/keyboard-engine.js');
    const s = window.fto.snapshot(),
      mode = s.keyboard.config.modes.find((m) => m.id === s.keyboard.config.activeMode);
    return [...s.history].reverse().map((move) => {
      const index = FACES.findIndex((_, i) =>
        s.frame.slice(i * 3, i * 3 + 3).every((v, j) => v === move.normal[j]),
      );
      const binding = mode.bindings.find(
        (b) =>
          b.action.type === 'move' &&
          b.action.face === FACES[index].name &&
          b.action.dir === -move.dir &&
          b.action.kind === 'outer' &&
          parseTrigger(b.trigger).length === 1 &&
          parseTrigger(b.trigger)[0].length === 1,
      );
      return parseTrigger(binding.trigger)[0][0];
    });
  });
  await freezeClock(page);
  for (const [i, code] of keys.entries()) {
    if (holdLast && i === keys.length - 1) await page.keyboard.down(code);
    else await page.keyboard.press(code);
    await page.clock.runFor(10);
  }
  await page.waitForFunction(() => {
    const s = window.fto.snapshot();
    return (
      s.timer.times.length === 1 && s.timer.status === 'ready' && !s.generatingScramble && !s.busy
    );
  });
  return keys.at(-1);
}

test('Buffer time follows automatic advancement, defaults to 3 seconds and persists edits', async ({
  page,
}) => {
  await setup(page);
  await openSettings(page);
  const field = page.getByRole('spinbutton', { name: 'Buffer time in seconds' });
  await expect(field).toHaveValue('3');
  await expect(field).toBeDisabled();
  expect(
    await page
      .locator('#buffer-time-setting')
      .evaluate((row) => !!row.previousElementSibling.querySelector('#auto-next-solve')),
  ).toBe(true);
  await page.locator('#auto-next-solve').check();
  await expect(field).toBeEnabled();
  await field.fill('5');
  await field.press('Tab');
  await page.locator('#auto-next-solve').uncheck();
  await expect(field).toBeDisabled();
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem('master-fto-settings-v1')).bufferTime,
    ),
  ).toBe(5);
  // Remove setup's init script effect by checking a second page load through the
  // same app after disabling that seed for subsequent navigation.
  await page.evaluate(() => {
    window.name = 'buffer-settings-saved';
  });
  await page.reload();
  await waitForApp(page);
  await openSettings(page);
  await expect(field).toHaveValue('5');
  await expect(field).toBeDisabled();
});

for (const seconds of [3, 5])
  test(`${seconds}-second buffer rejects physical and virtual input, then accepts a fresh key`, async ({
    page,
  }) => {
    await setup(page, { autoNextSolve: true, ...(seconds === 3 ? {} : { bufferTime: seconds }) });
    const heldCode = await finishSolve(page, { holdLast: true });
    const before = await snapshot(page);
    expect(before.keyboardBufferRemainingMs).toBeGreaterThan(seconds * 1000 - 100);
    await expect(page.locator('#keyboard-svg')).toHaveCSS('opacity', '0.65');
    const other = heldCode === 'KeyJ' ? 'KeyF' : 'KeyJ';
    await page.keyboard.press(other);
    await page.keyboard.press('Digit2');
    await page.keyboard.press('Tab');
    for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
    await page.locator('#keyboard-svg [data-code="KeyJ"]').click();
    let state = await snapshot(page);
    expect(state.history).toEqual(before.history);
    expect(state.timer.status).toBe('ready');
    expect(state.timer.times).toHaveLength(1);
    expect(state.keyboard.modeName).toBe(before.keyboard.modeName);
    expect(state.keyboard.pending).toBe(null);
    await page.clock.runFor(Math.floor(state.keyboardBufferRemainingMs) - 1);
    await page.keyboard.press(other);
    expect((await snapshot(page)).history).toEqual(before.history);
    await page.clock.runFor(2);
    await expect(page.locator('#keyboard-svg')).toHaveCSS('opacity', '1');
    // Holding the previous solve's last key must not turn the new puzzle when
    // the buffer ends; release it before a fresh keypress can start the solve.
    await page.keyboard.down(heldCode);
    expect((await snapshot(page)).history).toEqual(before.history);
    await page.keyboard.up(heldCode);
    await page.keyboard.press(other);
    state = await snapshot(page);
    expect(state.timer.status).toBe('running');
    expect(state.history.length).toBe(before.history.length + 1);
  });

test('zero buffer allows immediate input after automatic advancement', async ({ page }) => {
  await setup(page, { autoNextSolve: true, bufferTime: 0 });
  await finishSolve(page);
  expect((await snapshot(page)).keyboardBufferRemainingMs).toBe(0);
  await page.keyboard.press('KeyJ');
  expect((await snapshot(page)).timer.status).toBe('running');
});
