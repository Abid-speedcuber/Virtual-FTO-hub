import { changeKeyRole } from '../src/key-roles.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KeyboardEngine,
  defaultConfig,
  validateConfig,
  triggerKey,
} from '../src/keyboard-engine.js';
import { migrateLiteralBindings } from '../src/keyboard-migration.js';
import { encodeKeyboardStorage, decodeKeyboardStorage } from '../src/keyboard-storage.js';
const move = (face = 'U', dir = 1, kind = 'outer', depth = 1) => ({
  type: 'move',
  face,
  dir,
  kind,
  depth,
});
const config = (literal = false) => ({
  version: 1,
  ...(literal ? { literalVersion: 1 } : {}),
  modes: [
    {
      id: 'custom',
      name: 'Custom',
      bindings: [
        ['F', move()],
        ['J', move('R')],
        ['Shift', { type: 'hold-slice' }],
        ['Ctrl', { type: 'hold-wide' }],
        ['Alt', { type: 'hold-reverse' }],
        ['Space', { type: 'depth', depth: 2 }],
        ['2', { type: 'depth', depth: 2 }],
        ['6', { type: 'depth', depth: 6 }],
        ['Shift+6', { type: 'depth', depth: 16 }],
        ['Quote', { type: 'suffix-slice' }],
        ['Shift+J', move('R', -1)],
      ].map(([trigger, action], i) => ({ id: `custom-${i}`, trigger, action })),
    },
  ],
});
const tap = (e, code, now = 10) => {
  const r = e.keyDown(code, { now });
  e.keyUp(code, { now: now + 1 });
  return r;
};
const turn = (e, code = 'KeyF') => {
  const r = tap(e, code);
  return r.action ? e.resolve(r.action, { size: 20 }, r.binding) : null;
};

test('literal profiles require explicitly assigned special-key chords', () => {
  for (const code of [
    'ShiftLeft',
    'ShiftRight',
    'ControlLeft',
    'ControlRight',
    'AltLeft',
    'MetaRight',
    'Space',
    'Digit2',
    'Digit6',
    'Quote',
  ]) {
    const e = new KeyboardEngine(config(true));
    e.keyDown(code, { now: 0 });
    assert.equal(turn(e), null, code);
    e.activateSuffixes(250);
    assert.equal(e.label('KeyF', { size: 20 }), '', code);
  }
  const c = config(true);
  c.modes[0].bindings.push({
    id: 'literal-chord',
    trigger: 'Space+F',
    action: move('B', -1, 'wide', 3),
  });
  const e = new KeyboardEngine(c);
  e.keyDown('Space', { now: 0 });
  assert.equal(turn(e).label, '3Bw′');
});

test('legacy migration preserves held modifiers, numbers, Space, selected prefixes and stacking', () => {
  const cases = [
    [[], [], 'U'],
    [['ShiftLeft'], [], '2U'],
    [['ControlLeft'], [], 'Uw'],
    [['AltLeft'], [], 'U′'],
    [['ShiftRight', 'AltRight'], [], '2U′'],
    [['ControlLeft', 'ShiftLeft', 'AltLeft'], [], '2U′'],
    [['Space'], [], 'Uw'],
    [['Digit6'], [], '6Uw'],
    [['ShiftLeft', 'Digit6'], [], '16U'],
    [[], ['Space'], 'Uw'],
    [[], ['Digit6'], '6Uw'],
    [['ShiftLeft'], ['Digit6'], '6U'],
    [[], ['Digit6', 'Quote'], '6U'],
    [[], ['Quote', 'Digit6'], '6U'],
    [['Quote', 'Digit6'], [], '6U'],
    [['Digit6', 'Quote'], [], '6U'],
  ];
  const c = migrateLiteralBindings(config(), 20);
  validateConfig(c);
  assert.equal(c.literalVersion, 1);
  assert.ok(c.modes[0].bindings.length > 100);
  for (const [held, selected, expected] of cases) {
    const e = new KeyboardEngine(c);
    let at = 0;
    for (const code of selected) tap(e, code, (at += 2));
    for (const code of held) e.keyDown(code, { now: (at += 2) });
    assert.equal(turn(e)?.label, expected, JSON.stringify({ held, selected }));
  }
  const e = new KeyboardEngine(c);
  e.keyDown('ShiftLeft');
  assert.equal(turn(e, 'KeyJ').label, 'R′');
});

test('shifted held suffix keeps its depth after releasing Shift', () => {
  const e = new KeyboardEngine(config());
  e.keyDown('ShiftLeft', { now: 0 });
  e.keyDown('Digit6', { now: 1 });
  e.keyUp('ShiftLeft', { now: 2 });
  assert.equal(turn(e)?.label, '16Uw');
});

test('migration is idempotent and never restores deleted chords or selected-prefix bindings', () => {
  const c = migrateLiteralBindings(config(), 20);
  const original = JSON.stringify(c);
  const independent = migrateLiteralBindings(config(), 20);
  independent.modes[0].bindings.at(-1).action.dir *= -1;
  assert.equal(JSON.stringify(migrateLiteralBindings(config(), 20)), original);
  assert.equal(JSON.stringify(migrateLiteralBindings(c, 20)), original);
  for (const trigger of ['Shift+F', '6 F', 'Space+F']) {
    const saved = structuredClone(c);
    saved.modes[0].bindings = saved.modes[0].bindings.filter(
      (b) => triggerKey(b.trigger) !== triggerKey(trigger),
    );
    const reloaded = JSON.parse(JSON.stringify(saved));
    migrateLiteralBindings(reloaded, 20);
    const e = new KeyboardEngine(reloaded);
    if (trigger === '6 F') tap(e, 'Digit6');
    else e.keyDown(trigger.startsWith('Shift') ? 'ShiftLeft' : 'Space');
    assert.equal(turn(e), null, trigger);
  }
});

test('expanded profiles for every puzzle size round-trip compact storage within localStorage quota', () => {
  const saved = { version: 2, profiles: {}, display: defaultConfig().display };
  for (let size = 2; size <= 20; size++)
    saved.profiles[size] = migrateLiteralBindings(defaultConfig(size), size);
  const encoded = encodeKeyboardStorage(saved);
  assert.ok(encoded.length * 2 < 5 * 1024 * 1024, `${encoded.length * 2} bytes`);
  const decoded = decodeKeyboardStorage(JSON.parse(encoded));
  assert.deepEqual(decoded, saved);
  for (const c of Object.values(decoded.profiles)) validateConfig(c);
});

test('the editor accepts a literal modifier chord after its binding is removed', () => {
  const c = config(true);
  changeKeyRole(c.modes[0], 'Digit2', 'move', null, 'Shift+F', 20, c);
  validateConfig(c);
  assert.ok(
    c.modes[0].bindings.some((binding) => triggerKey(binding.trigger) === triggerKey('Shift+F')),
  );
});

test('migration does not copy another mode’s modifier rules into a custom mode', () => {
  const c = config();
  c.modes.push({
    id: 'plain',
    name: 'Plain',
    bindings: [{ id: 'plain-f', trigger: 'F', action: move() }],
  });
  c.activeMode = 'plain';
  const e = new KeyboardEngine(c);
  e.keyDown('ShiftLeft');
  assert.equal(turn(e), null);
});
