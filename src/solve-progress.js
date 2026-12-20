import { validateUserData } from './user-data.js';
export const PROGRESS_FORMAT = 'fto-solve-progress-v1';
export function validateProgress(data) {
  const solve = data?.solve;
  if (
    data?.format !== PROGRESS_FORMAT ||
    !Number.isInteger(data.size) ||
    data.size < 4 ||
    data.size > 20
  )
    throw Error('Choose a 4×4 or larger FTO progress file.');
  if (
    !solve ||
    !['paused', 'running'].includes(solve.timer?.status) ||
    !Number.isFinite(solve.timer.elapsedMs) ||
    solve.timer.elapsedMs < 0
  )
    throw Error('This file does not contain a paused solve.');
  if (
    !Array.isArray(solve.history) ||
    !Array.isArray(solve.redo) ||
    solve.history.length + solve.redo.length > 100000
  )
    throw Error('Invalid progress history.');
  if (
    !Number.isInteger(solve.undoFloor) ||
    solve.undoFloor < 0 ||
    solve.undoFloor > solve.history.length ||
    (solve.pending?.length ?? 0) !== 0
  )
    throw Error('Invalid progress boundary.');
  if (solve.view && (solve.view.radius <= 0 || solve.view.radius > 1000))
    throw Error('Invalid saved view.');
  validateUserData({
    format: 'fto-user-data-v1',
    entries: {
      'master-fto-v1': JSON.stringify({ size: data.size, solves: { [data.size]: solve } }),
    },
  });
  const result = structuredClone(data);
  result.solve.timer.status = 'paused';
  result.solve.manualPaused = true;
  return result;
}
export function createProgress(size, solve, pointerMode) {
  const progress = {
    format: PROGRESS_FORMAT,
    createdAt: new Date().toISOString(),
    size,
    pointerMode,
    solve: {
      history: structuredClone(solve.history),
      redo: structuredClone(solve.redo),
      undoFloor: solve.undoFloor,
      timer: {
        status: 'paused',
        elapsedMs: solve.timer.elapsedMs,
        scrambleText: solve.timer.scrambleText,
      },
      recordings: { attempt: structuredClone(solve.recordings?.attempt ?? null) },
      splits: structuredClone(solve.splits),
      view: structuredClone(solve.view),
      pending: [],
      manualPaused: true,
    },
  };
  return validateProgress(progress);
}
