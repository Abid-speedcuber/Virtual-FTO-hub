import { SolveRecorder } from '../src/solve-recording.js';
import { defaultConfig } from '../src/keyboard-engine.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProgress, validateProgress } from '../src/solve-progress.js';
import { applyMove, solvedState } from '../src/puzzle.js';
const move = { normal: [1, 1, 1], name: 'U', layer: 'slice', depth: 1, count: 1, dir: 1 };
const solve = () => ({
  history: [move, { ...move, depth: 3 }],
  redo: [{ ...move, dir: -1 }],
  undoFloor: 1,
  timer: { status: 'paused', elapsedMs: 8765432, scrambleText: 'U', times: [{ ms: 1234 }] },
  recordings: {},
  splits: null,
  view: { rotation: [0, 0, 0, 1], radius: 10 },
  pending: [],
});
test('progress round-trips puzzle state, elapsed time, scramble boundary, redo and view', () => {
  const original = solve(),
    saved = createProgress(7, original, 'swipe');
  const restored = validateProgress(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(
    restored.solve.history.reduce(applyMove, solvedState(7)),
    original.history.reduce(applyMove, solvedState(7)),
  );
  assert.deepEqual(restored.solve.redo, original.redo);
  assert.equal(restored.solve.timer.elapsedMs, original.timer.elapsedMs);
  assert.equal(restored.solve.undoFloor, 1);
  assert.deepEqual(restored.solve.view, original.view);
  assert.equal(restored.solve.timer.status, 'paused');
  assert.equal(restored.solve.timer.times, undefined);
  restored.solve.history[0].dir = -1;
  assert.equal(original.history[0].dir, 1);
});
test('malformed progress is rejected before replacing a solve', () => {
  const saved = createProgress(7, solve(), 'swipe');
  for (const change of [
    (d) => {
      d.size = 3;
    },
    (d) => {
      d.format = 'wrong';
    },
    (d) => {
      d.solve.timer.elapsedMs = Infinity;
    },
    (d) => {
      d.solve.undoFloor = 99;
    },
    (d) => {
      d.solve.history[0].normal = [9, 9, 9];
    },
    (d) => {
      d.solve.view.rotation = [0, 0, 0, 0];
    },
    (d) => {
      d.solve.history[1].depth = 8;
    },
  ]) {
    const damaged = structuredClone(saved);
    change(damaged);
    assert.throws(() => validateProgress(damaged));
  }
});

test('a progress file retains the in-progress recording without counting time spent away', () => {
  let now = 1000;
  const view = { rotation: [0, 0, 0, 1], radius: 10 };
  const recorder = new SolveRecorder({}, () => now);
  recorder.arm({ size: 4, scramble: [move], view, keyboard: defaultConfig(4), colors: {} });
  recorder.begin(view, defaultConfig(4));
  now += 8765432;
  recorder.event('pause');
  const current = solve();
  current.recordings = recorder.serialize();
  const exported = createProgress(4, current, 'swipe');
  now += 600000;
  const restored = new SolveRecorder(
    JSON.parse(JSON.stringify(exported.solve.recordings)),
    () => now,
    { elapsedMs: 8765432 },
  );
  assert.ok(restored.attempt);
  assert.equal(restored.time(), 8765432);
  assert.deepEqual(restored.attempt.initial.scramble, [move]);
});
