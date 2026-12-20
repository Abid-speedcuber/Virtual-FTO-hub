import { createProgress, validateProgress } from './solve-progress.js';
import { SolveStorage, LEGACY_KEY, recoverLegacy } from './solve-storage.js';
import { renderTimeHistory } from './time-history-ui.js';
import { LeaderboardRecovery } from './leaderboard-recovery.js';
import { SolveReview } from './solve-review.js';
import {
  network,
  currentSolver,
  initNetwork,
  networkRPC,
  accountIsAdmin,
  setNetworkPuzzleSize,
} from './network.js';
import { rotationPairForMove } from './rotation-actions.js';
import { AverageRecordingUI } from './recording-average-ui.js';
import { StatisticsUI } from './statistics-ui.js';
import { scrambleText, resultText, averageWindow, statisticsCache } from './solve-statistics.js';
import * as THREE from 'three';
import { icon, puzzleIcon } from './icons.js';
import { PuzzleSounds } from './sounds.js';
import { randomStateFtoScramble, prepareFtoScramble, ftoScrambleStatus } from './fto-scramble.js';
import { TurnPacing } from './turn-pacing.js';
import { TURN_ANIMATION_MS, parallelMoves, bandAngle } from './parallel-turns.js';
import { SolveTimer, formatTime, averageOf5 } from './solve-timer.js';
import { PhaseTracker, phaseProfile, profileKey } from './solve-phases.js';
import { SolveRecorder } from './solve-recording.js';
import { RecordingAlbum, validateAlbumBackup, newlyBestAverages } from './recording-album.js';
import { clearRecordingLink, recordingPayload } from './recording-codec.js';
import { CIF_COLOR_FACES, faceColorLabel, ColorSchemeReference } from './color-scheme.js';
import { HomeReplay } from './home-replay.js';
import { migrateMethods, migrateCustomTrace } from './split-methods.js';
import { exportUserData, validateUserData, restoreUserData } from './user-data.js';
import { downloadJSON, RecordingUI } from './recording-ui.js';
import { PhaseUI } from './phase-ui.js';
import { KeyboardUI } from './keyboard-ui.js';
import { ViewControls } from './view-controls.js';
import { PuzzleMeshes } from './puzzle-meshes.js';
import {
  InspectionProjection,
  projectionDistance,
  clampProjectionOpacity,
  PROJECTION_OFFSET,
  PROJECTION_BACK_OFFSET,
} from './inspection-projection.js';
import { swipeCandidates, chooseSwipeMove } from './swipe.js';
import { pickSurface, pickFaceNormal } from './picking.js';
import {
  FACES,
  solvedState,
  applyMove,
  inverse,
  isSolved,
  scrambleMoves,
  signature,
} from './puzzle.js';
import {
  HOME_POSITION,
  frameForRotationPair,
  DEFAULT_CIF_FRAME,
  frameForCamera,
  transformedNormal,
  DEFAULT_LABEL_SWITCH_ANGLE,
  snappedViewRotation,
  defaultCifRotation,
} from './orientation.js';
const $ = (id) => document.getElementById(id);
const storageKey = LEGACY_KEY;
const album = new RecordingAlbum();
let homeReplay = null,
  replayActive = false;
let keyboard,
  phaseUI,
  statisticsUI,
  averageUI,
  initialized = false,
  renderedMoves = 0,
  manualPaused = false,
  scrambleRequest = null;
const isScrambling = () => !!scrambleRequest || session.status === 'scrambling';
function cancelScrambleRequest() {
  const request = scrambleRequest;
  scrambleRequest = null;
  request?.abort();
}
const pacing = new TurnPacing();
let size = 3,
  solves = {},
  pointerMode = 'swipe',
  undoFloor = 0,
  solveEnd = null;
let state = solvedState(size),
  history = [],
  redo = [],
  queue = [],
  active = null,
  frame,
  scheduled = false;
let storageOK = true,
  solveWasStored = false,
  storageCleared = false,
  storageConflict = false,
  storageFailure = '';
function showStorageIssue(message, conflict = false) {
  storageFailure = message;
  storageConflict ||= conflict;
  $('storage-recovery-message').textContent = message;
  $('storage-recovery').hidden = false;
  if (conflict && initialized) {
    network.invalidate();
    pauseSession();
  }
}
const persistence = new SolveStorage({
  onError: (error) => {
    storageOK = false;
    showStorageIssue(`Saving is unavailable: ${error.message}. Export your data before leaving.`);
  },
  onConflict: (message) => showStorageIssue(message, true),
  getRecovery: () =>
    initialized ? { size, solves: { ...solves, [size]: currentSolve() }, pointerMode } : null,
});
const restored = await persistence.load();
// A restored inspection has already exposed its scramble. Never reuse it in
// a reloaded or duplicated tab, including a partially animated scramble.
const restoredInspections = new Map(
  Object.entries(restored.solves)
    .filter(([, solve]) => ['ready', 'scrambling'].includes(solve.timer?.status))
    .map(([n, solve]) => [
      +n,
      signature(
        [
          ...solve.history,
          ...(solve.pending ?? [])
            .filter((a) => a.source === 'scramble' && a.type === 'move')
            .map((a) => a.move),
        ].reduce(applyMove, solvedState(+n)),
      ),
    ]),
);
size = restored.size;
solves = restored.solves;
pointerMode = restored.pointerMode;
storageOK = persistence.available;
solveWasStored = Object.keys(solves).length > 0;
if (restored.errors.length) showStorageIssue(restored.errors.join(' '));
history = structuredClone(solves[size]?.history ?? []);
redo = structuredClone(solves[size]?.redo ?? []);
undoFloor = solves[size]?.undoFloor ?? 0;
solveEnd = solves[size]?.solveEnd ?? null;
state = history.reduce(applyMove, solvedState(size));
let recorder = new SolveRecorder(solves[size]?.recordings, () => Date.now(), {
  elapsedMs: solves[size]?.timer?.elapsedMs,
});
let session = new SolveTimer(solves[size]?.timer);
manualPaused = session.status === 'paused';
queue = structuredClone(solves[size]?.pending ?? []);
if (session.status === 'scrambling' && !queue.length) session.reset();
const startupInspection = discardRestoredInspection();
const settingsKey = 'master-fto-settings-v1';
let preferences = {},
  settingsOK = true,
  settingsTimer;
try {
  const value = JSON.parse(localStorage.getItem(settingsKey) || '{}');
  if (value && typeof value === 'object') preferences = value;
} catch {
  settingsOK = false;
}
let phaseProfiles =
  preferences.phaseProfiles && typeof preferences.phaseProfiles === 'object'
    ? preferences.phaseProfiles
    : {};
let phaseMethods =
  preferences.phaseMethods && typeof preferences.phaseMethods === 'object'
    ? preferences.phaseMethods
    : {};
migrateMethods(phaseProfiles, phaseMethods);
for (const [n, saved] of Object.entries(solves)) {
  saved.splits = migrateCustomTrace(saved.splits, +n);
  for (const time of saved.timer?.times ?? [])
    time.splitData = migrateCustomTrace(time.splitData, +n);
  for (const record of [saved.recordings?.last, saved.recordings?.pb])
    if (record) {
      record.splitData = migrateCustomTrace(record.splitData, +n);
      if (record.previousBest)
        record.previousBest.splitData = migrateCustomTrace(record.previousBest.splitData, +n);
    }
}
const profileForSave = (saved) =>
  saved?.splits?.profile ??
  phaseProfile(
    size,
    ['running', 'paused', 'finished'].includes(saved?.timer?.status)
      ? { method: 'off' }
      : phaseProfiles[size],
  );
let phaseTracker = new PhaseTracker(size, profileForSave(solves[size]), solves[size]?.splits);
if (session.status === 'ready' && !solves[size]?.splits)
  phaseTracker.arm(state, session.times, { historyFloor: undoFloor });
let outerTurnBias = Number.isFinite(preferences.outerTurnBias)
  ? THREE.MathUtils.clamp(preferences.outerTurnBias, 0, 100)
  : 60;
let uTurnBias = Number.isFinite(preferences.uTurnBias)
  ? THREE.MathUtils.clamp(preferences.uTurnBias, 0, 100)
  : 60;
let eifUTurnBias = Number.isFinite(preferences.eifUTurnBias)
  ? THREE.MathUtils.clamp(preferences.eifUTurnBias, 0, 100)
  : 60;
let animationSpeed = Number.isFinite(preferences.animationSpeed)
  ? THREE.MathUtils.clamp(preferences.animationSpeed, 0.25, 3)
  : 1;
const animationDuration = (ms) => ms / animationSpeed;
function renderGestureSettings() {
  $('eif-u-turn-bias').value = String(eifUTurnBias);
  $('eif-u-turn-bias-value').value = `${eifUTurnBias}%`;
  $('u-turn-bias').value = String(uTurnBias);
  $('u-turn-bias-value').value = `${uTurnBias}%`;
  $('outer-turn-bias').value = String(outerTurnBias);
  $('outer-turn-bias-value').value = `${outerTurnBias}%`;
  $('animation-speed').value = String(animationSpeed);
  $('animation-speed-value').value = `${animationSpeed}×`;
}
renderGestureSettings();
$('outer-turn-bias').oninput = () => {
  outerTurnBias = Number($('outer-turn-bias').value);
  renderGestureSettings();
  queueSettingsSave();
};
$('u-turn-bias').oninput = () => {
  uTurnBias = Number($('u-turn-bias').value);
  renderGestureSettings();
  queueSettingsSave();
};
$('eif-u-turn-bias').oninput = () => {
  eifUTurnBias = Number($('eif-u-turn-bias').value);
  renderGestureSettings();
  queueSettingsSave();
};
$('animation-speed').oninput = () => {
  animationSpeed = Number($('animation-speed').value);
  renderGestureSettings();
  queueSettingsSave();
};
let faceColors = Object.fromEntries(
  FACES.map((face) => {
    const saved = preferences.faceColors?.[face.name];
    return [
      face.name,
      typeof saved === 'string' && /^#[0-9a-f]{6}$/i.test(saved) ? saved.toLowerCase() : face.color,
    ];
  }),
);
for (const [id, key, fallback] of [
  ['disable-sounds', 'disableSounds', false],
  ['follow', 'follow', true],
  ['animate', 'animate', true],
  ['animate-scrambling', 'animateScrambling', true],
  ['show-labels', 'showLabels', true],
  ['show-inspection-faces', 'showInspectionFaces', false],
  ['auto-default-mode', 'autoDefaultMode', true],
  ['auto-next-solve', 'autoNextSolve', false],
  ['show-statistics', 'showStatistics', true],
  ['print-stat-scrambles', 'printStatScrambles', true],
]) {
  $(id).checked = typeof preferences[key] === 'boolean' ? preferences[key] : fallback;
}
const bufferSeconds = (value) => (Number.isFinite(value) ? THREE.MathUtils.clamp(value, 0, 60) : 3);
let bufferTime = bufferSeconds(preferences.bufferTime),
  keyboardBufferUntil = 0,
  keyboardBufferTimer = null;
function keyboardBuffered() {
  return !replayActive && $('auto-next-solve').checked && performance.now() < keyboardBufferUntil;
}
function clearKeyboardBuffer() {
  clearTimeout(keyboardBufferTimer);
  keyboardBufferTimer = null;
  keyboardBufferUntil = 0;
  document.documentElement.classList.remove('keyboard-buffered');
}
function startKeyboardBuffer() {
  clearKeyboardBuffer();
  if (!$('auto-next-solve').checked || bufferTime === 0) return;
  keyboardBufferUntil = performance.now() + bufferTime * 1000;
  keyboard?.clear({ selection: true });
  document.documentElement.classList.add('keyboard-buffered');
  keyboardBufferTimer = setTimeout(clearKeyboardBuffer, bufferTime * 1000);
}
function renderBufferSettings() {
  $('buffer-time').value = String(bufferTime);
  $('buffer-time').disabled = !$('auto-next-solve').checked;
  if (!$('auto-next-solve').checked) clearKeyboardBuffer();
}
renderBufferSettings();
$('buffer-time').onchange = () => {
  bufferTime = bufferSeconds($('buffer-time').valueAsNumber);
  renderBufferSettings();
  saveSettings();
};
const projectionSettings = {
  outward: projectionDistance(preferences.inspectionProjectionOutward, PROJECTION_OFFSET),
  backward: projectionDistance(preferences.inspectionProjectionBackward, PROJECTION_BACK_OFFSET),
  opacity: clampProjectionOpacity(preferences.inspectionProjectionOpacity),
};
function renderProjectionSettings() {
  $('inspection-projection-settings').disabled = !$('show-inspection-faces').checked;
  for (const key of ['outward', 'backward', 'opacity']) {
    const id = `inspection-projection-${key}`,
      percent = Math.round(projectionSettings[key] * 100);
    $(id).value = String(percent);
    $(`${id}-value`).value = `${percent}%`;
  }
}
renderProjectionSettings();
let labelSwitchAngle = Number.isFinite(preferences.labelSwitchAngle)
  ? THREE.MathUtils.clamp(preferences.labelSwitchAngle, 0, 40)
  : DEFAULT_LABEL_SWITCH_ANGLE;
for (const id of ['label-switch-angle', 'label-switch-angle-value'])
  $(id).value = String(labelSwitchAngle);
function renderSaveStatus() {
  const ok = storageOK && settingsOK && keyboard?.storageOK !== false;
  $('save-status').hidden = ok;
  $('save-status').textContent = ok ? '' : storageFailure || 'Local storage unavailable';
}
function saveSettings() {
  if (detectClearedSolve()) return;
  clearTimeout(settingsTimer);
  try {
    localStorage.setItem(
      settingsKey,
      JSON.stringify({
        phaseProfiles,
        phaseMethods,
        outerTurnBias,
        uTurnBias,
        eifUTurnBias,
        animationSpeed,
        disableSounds: $('disable-sounds').checked,
        follow: $('follow').checked,
        labelSwitchAngle,
        animate: $('animate').checked,
        animateScrambling: $('animate-scrambling').checked,
        showLabels: $('show-labels').checked,
        showInspectionFaces: $('show-inspection-faces').checked,
        inspectionProjectionOutward: projectionSettings.outward,
        inspectionProjectionBackward: projectionSettings.backward,
        inspectionProjectionOpacity: projectionSettings.opacity,
        autoDefaultMode: $('auto-default-mode').checked,
        autoNextSolve: $('auto-next-solve').checked,
        bufferTime,
        showStatistics: $('show-statistics').checked,
        printStatScrambles: $('print-stat-scrambles').checked,
        faceColors,
        view: { rotation: controls.rotation.toArray(), radius: controls.radius },
      }),
    );
    settingsOK = true;
  } catch {
    settingsOK = false;
  }
  renderSaveStatus();
}
const sounds = new PuzzleSounds(() => $('disable-sounds').checked);
function playSound(kind = 'move') {
  recorder.event('sound', { kind });
  sounds.play(kind);
}
$('disable-sounds').onchange = saveSettings;
for (const id of [
  'auto-default-mode',
  'auto-next-solve',
  'show-statistics',
  'print-stat-scrambles',
])
  $(id).onchange = () => {
    if (id === 'auto-next-solve') renderBufferSettings();
    saveSettings();
    renderTimer();
  };
statisticsUI = new StatisticsUI({
  getSession: () => session,
  save: (index) => {
    persistence.edit(size, index);
    timesKey = '';
    save();
    renderTimer();
  },
  settings: saveSettings,
  pause: pauseSession,
  share: (window) => averageUI.shareCurrent(window),
});
function queueSettingsSave() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(saveSettings, 150);
}
const viewport = $('viewport');
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 100);
camera.position.copy(HOME_POSITION);
camera.lookAt(0, 0, 0);
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setClearColor(0x000000, 0);
renderer.outputColorSpace = THREE.SRGBColorSpace;
viewport.prepend(renderer.domElement);
renderer.domElement.setAttribute(
  'aria-label',
  'Interactive FTO. Drag a sticker to turn a slice; drag the background to orbit.',
);
const controls = new ViewControls(camera, renderer.domElement);
controls.rotation.copy(defaultCifRotation());
controls.update();
const view = solves[size]?.view ?? preferences.view;
if (
  view &&
  Array.isArray(view.rotation) &&
  view.rotation.length === 4 &&
  view.rotation.every(Number.isFinite) &&
  Number.isFinite(Math.hypot(...view.rotation)) &&
  Math.hypot(...view.rotation) > 1e-9 &&
  Number.isFinite(view.radius)
) {
  controls.rotation.fromArray(view.rotation).normalize();
  controls.radius = THREE.MathUtils.clamp(view.radius, controls.minDistance, controls.maxDistance);
  controls.update();
}
const displayedCamera = camera.clone(),
  renderCamera = camera.clone();
let viewTween = null,
  viewFramePending = false;
const puzzle = new THREE.Group();
scene.add(puzzle);
const materials = FACES.map(
  (f) =>
    new THREE.MeshBasicMaterial({
      color: faceColors[f.name],
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    }),
);
const bodyMaterial = new THREE.MeshBasicMaterial({ color: '#080e11' });
const puzzleMeshes = new PuzzleMeshes(puzzle, materials, bodyMaterial);
const inspectionProjection = new InspectionProjection(puzzle, projectionSettings);
function syncInspection() {
  inspectionProjection.setVisible(
    $('show-inspection-faces').checked &&
      session.status === 'ready' &&
      !replayActive &&
      !isScrambling(),
  );
}

let animationGroups = [];
function build() {
  const turns = active?.turns ?? [];
  puzzleMeshes.update(
    size,
    state,
    turns.map((turn) => turn.move),
  );
  animationGroups = puzzleMeshes.bands.map((band, i) => ({ group: puzzleMeshes.groups[i], band }));
}

function renderTurns(now = performance.now()) {
  if (!active) return;
  const axis = new THREE.Vector3(...active.turns[0].move.normal).normalize();
  for (const { group, band } of animationGroups)
    group.quaternion.setFromAxisAngle(axis, bandAngle(band, active.turns, now));
}
build();
const labels = FACES.map((f) => {
  const el = document.createElement('span');
  el.className = 'face-label';
  el.textContent = f.name;
  $('labels').append(el);
  return el;
});
function currentFrame() {
  return $('follow').checked ? frameForCamera(camera, labelSwitchAngle) : DEFAULT_CIF_FRAME;
}
frame = currentFrame();
function draw() {
  scheduled = false;
  if (!active) frame = currentFrame();
  renderCamera.copy(camera);
  if (viewTween) {
    const now = performance.now(),
      progress =
        now >= viewTween.deadline
          ? 1
          : Math.max(0, (now - viewTween.started) / (viewTween.deadline - viewTween.started));
    const visible = viewTween.from
      .clone()
      .slerp(controls.rotation, progress * progress * (3 - 2 * progress))
      .invert();
    renderCamera.position.set(0, 0, controls.radius).applyQuaternion(visible);
    renderCamera.quaternion.copy(visible);
    renderCamera.up.set(0, 1, 0).applyQuaternion(visible);
    renderCamera.updateMatrixWorld();
    if (progress === 1) viewTween = null;
  }
  const { width, height } = viewport.getBoundingClientRect();
  labels.forEach((el, i) => {
    const n = new THREE.Vector3(...transformedNormal(FACES[i].normal, frame)).normalize();
    const position = n.clone().multiplyScalar(1.24);
    const visible = n.dot(renderCamera.position.clone().sub(position)) > 0.5;
    const p = position.project(renderCamera);
    el.hidden = !visible || p.z > 1;
    el.style.left = `${(p.x * 0.5 + 0.5) * width}px`;
    el.style.top = `${(-p.y * 0.5 + 0.5) * height}px`;
  });
  materials.forEach((material, i) =>
    material.color.set(session.status === 'paused' ? '#888888' : faceColors[FACES[i].name]),
  );
  syncInspection();
  inspectionProjection.render({ size, state, colors: faceColors, camera: renderCamera });
  renderer.render(scene, renderCamera);
  displayedCamera.copy(renderCamera);
  if (!replayActive)
    recorder.view(
      { rotation: renderCamera.quaternion.clone().invert().toArray(), radius: controls.radius },
      { up: frame.up, front: frame.front, notation: frame.notation },
    );
  renderedMoves = history.length;
  if (initialized && width > 0 && height > 0)
    document.documentElement.setAttribute('data-app-ready', '');
  if (viewTween && !viewFramePending) {
    viewFramePending = true;
    requestAnimationFrame(() => {
      viewFramePending = false;
      if (viewTween) draw();
    });
  }
}
function requestDraw() {
  if (!scheduled) {
    scheduled = true;
    requestAnimationFrame(draw);
  }
}
controls.addEventListener('change', () => {
  requestDraw();
  queueSettingsSave();
});
// A pointer grab takes over from the pose the user actually sees.
viewport.addEventListener(
  'pointerdown',
  (event) => {
    if (event.target !== renderer.domElement || !viewTween) return;
    viewTween = null;
    controls.rotation.copy(displayedCamera.quaternion).invert().normalize();
    controls.update();
    frame = currentFrame();
  },
  true,
);
function resizeViewport() {
  const { width, height } = viewport.getBoundingClientRect();
  if (!width || !height) return;
  camera.aspect = width / height;
  camera.fov = (360 / Math.PI) * Math.atan(Math.tan(Math.PI / 10) / Math.min(1, camera.aspect));
  camera.updateProjectionMatrix();
  renderer.setSize(width, height);
  requestDraw();
}
new ResizeObserver(resizeViewport).observe(viewport);
function currentSolve({ checkpoint = false } = {}) {
  return {
    recordings: recorder.serialize({ includeCompleted: !checkpoint }),
    splits: phaseTracker.serialize({ diagnostics: true }),
    history,
    redo,
    undoFloor,
    solveEnd,
    view: { rotation: controls.rotation.toArray(), radius: controls.radius },
    manualPaused,
    timer: session.serialize({ includeTimes: !checkpoint }),
    pending: [...(active?.turns.map((turn) => turn.action) ?? []), ...queue],
  };
}
function detectClearedSolve() {
  return storageCleared || storageConflict || persistence.frozen;
}
window.addEventListener('storage', (event) => {
  if (event.storageArea === localStorage && event.key === storageKey && event.newValue) {
    // Old releases write the legacy key. Preserve that branch instead of importing it over current data.
    pauseSession();
    persistence.frozen = true;
    persistence
      .archiveLegacy(event.newValue, 'Changes from an older simulator tab')
      .catch((error) => showStorageIssue(error.message));
    showStorageIssue(
      'An older simulator tab saved different data. A recovery copy was kept; reload to continue.',
      true,
    );
  }
});
// Coalesce rapid turns; explicit saves and pagehide/visibility handlers flush
// immediately, including completed solves and pending animation actions.
let solveSaveTimer = null;
function queueSolveSave() {
  if (!solveWasStored) {
    save();
    return;
  }
  if (solveSaveTimer === null)
    solveSaveTimer = setTimeout(() => {
      solveSaveTimer = null;
      save();
    }, 250);
}
function save() {
  clearTimeout(solveSaveTimer);
  solveSaveTimer = null;
  if (detectClearedSolve()) return;
  try {
    storageOK = persistence.save(
      size,
      currentSolve({ checkpoint: true }),
      { times: session.times, last: recorder.last, pb: recorder.pb },
      pointerMode,
    );
    solveWasStored = true;
  } catch (error) {
    storageOK = false;
    showStorageIssue(`Could not save: ${error.message}. Export your work before leaving.`);
  }
  renderSaveStatus();
}
let timesKey = '';
function renderTimes() {
  const key = `${size}:${session.times.length}:${session.completed}`;
  if (key === timesKey) return;
  timesKey = key;
  renderTimeHistory({
    size,
    session,
    openSingle: (index) => statisticsUI.openSingle(index),
    openAverage: (window, title) => statisticsUI.open(window, title),
  });
}

function renderMobileControls(status) {
  const compact = document.documentElement.classList.contains('compact-ui'),
    layout = `${compact ? 'compact' : 'desktop'}:${size}`;
  if (
    $('mobile-controls').dataset.status === status &&
    $('mobile-controls').dataset.layout === layout
  )
    return;
  $('mobile-controls').dataset.layout = layout;
  const running = status === 'running',
    paused = status === 'paused';
  $('mobile-controls').dataset.status = status;
  let visible = running
    ? ['pause', 'timer', 'undo', 'redo']
    : paused
      ? ['pause', 'timer', 'scramble', 'reset', 'history']
      : status === 'finished' || (['ready', 'scrambling'].includes(status) && session.times.length)
        ? ['timer', 'reset', 'scramble', 'history']
        : ['reset', 'scramble', 'history'];
  if (!compact)
    visible = [
      ...visible.filter((name) => !['history', 'timer', 'undo', 'redo'].includes(name)),
      'undo',
      'redo',
    ];
  for (const name of ['pause', 'timer', 'undo', 'redo', 'reset', 'scramble', 'history']) {
    const element = $(`mobile-${name}`);
    element.hidden = !visible.includes(name);
    element.style.order = String(visible.indexOf(name));
  }
  const label = paused ? 'Resume' : 'Pause';
  $('mobile-pause').setAttribute('aria-label', label);
  $('mobile-pause').title = label;
  if ($('mobile-pause').dataset.icon !== label) {
    $('mobile-pause').innerHTML = icon(paused ? 'resume' : 'pause');
    $('mobile-pause').dataset.icon = label;
  }
}
for (const name of ['undo', 'redo', 'reset', 'scramble', 'history'])
  $(`mobile-${name}`).innerHTML = icon(name);
$('mobile-pause').onclick = () => toggleManualPause();
for (const [name, target] of [
  ['undo', 'undo'],
  ['redo', 'redo'],
  ['reset', 'freeplay-reset'],
  ['scramble', 'scramble'],
])
  $(`mobile-${name}`).onclick = () => $(target).click();
function renderTimer() {
  syncInspection();
  if (replayActive) return;
  const status = session.status;
  const lastResult = session.times.at(-1),
    waiting = ['ready', 'scrambling'].includes(status);
  const text =
    waiting && lastResult
      ? resultText(lastResult)
      : status === 'idle'
        ? '00:00'
        : status === 'finished' && session.lastDnf
          ? 'DNF'
          : formatTime(session.elapsed());
  if ($('timer-value').textContent !== text) $('timer-value').textContent = text;
  $('history-pb').textContent = formatTime(session.bestMs);
  const canShareLast =
    ['finished', 'ready', 'scrambling'].includes(status) &&
    !!recorder.last &&
    !!recorder.last.dnf === !!lastResult?.dnf &&
    recorder.last.solveMs === lastResult?.ms;
  $('share-current').hidden = !canShareLast;
  $('share-pb').hidden = !recorder.pb;
  $('mobile-share-current').hidden = !canShareLast;
  $('mobile-share-current').style.order = '1';
  $('history-share-pb').hidden = !recorder.pb;
  $('mobile-timer').textContent = text;
  renderMobileControls(status);
  $('timer-ao5').textContent = formatTime(averageOf5(session.times));
  $('timer-pb').textContent = formatTime(session.bestMs);
  $('timer-result').textContent =
    waiting && lastResult
      ? 'Previous solve'
      : status === 'finished'
        ? session.newBest
          ? 'New PB'
          : `${statisticsCache(session.times).solved} solved`
        : '';
  if (status !== 'paused') manualPaused = false;
  $('pause').hidden = !['running', 'paused'].includes(status);
  $('pause').textContent = manualPaused ? 'Resume' : 'Pause';
  $('pause-message').hidden = !manualPaused;
  for (const id of ['export-solve-progress', 'mobile-export-solve-progress'])
    $(id).hidden = size <= 3 || !manualPaused || replayActive;
  $('mobile-export-solve-progress').style.order = '1';
  document.querySelector('.timer-panel').dataset.status = status;
  renderTimes();
  keyboard?.render();
  phaseUI?.render(phaseTracker, session.elapsed(), status);
  statisticsUI?.render(timesKey);
}
function pauseSession() {
  if (session.pause()) {
    network.markPause();
    recorder.event('pause');
  }
  if (session.status === 'paused') {
    manualPaused = true;
    keyboard?.clear({ selection: true });
    controls.cancelAll();
  }
  save();
  update();
  draw();
}
function resumeSession() {
  // Returning focus or closing a dialog only restores the paused screen.
  if (session.status === 'paused') manualPaused = true;
  update();
  draw();
}
function toggleManualPause() {
  if (manualPaused) {
    resumeManualPause();
    return;
  }
  if (session.status !== 'running') return;
  snapActive();
  while (queue.length) {
    const action = queue.shift(),
      move = actionMove(action);
    if (move) commitAction(action, move);
  }
  build();
  if (session.status === 'running') {
    manualPaused = true;
    keyboard?.clear({ selection: true });
    controls.cancelAll();
    pauseSession();
  } else {
    save();
    update();
    draw();
  }
}
function resumeManualPause() {
  if (
    detectClearedSolve() ||
    scrambleRequest ||
    session.status !== 'paused' ||
    document.hidden ||
    document.querySelector('dialog[open],.ft-menu:popover-open,#solve-review-panel:not([hidden])')
  )
    return;
  manualPaused = false;
  keyboard?.clear({ selection: true });
  session.resume();
  recorder.event('resume');
  save();
  update();
  draw();
}
$('pause').onclick = toggleManualPause;
// Catch solve shortcuts as well as move bindings, without blocking settings.
window.addEventListener(
  'keydown',
  (event) => {
    if (!keyboardBuffered() || keyboard?.blocked(event)) return;
    if (event.code !== 'Escape' && event.target?.closest?.('button,a')) return;
    if (event.code !== 'Tab') event.preventDefault();
    event.stopImmediatePropagation();
  },
  true,
);
// Consume the resume key so it cannot also turn a face or select a suffix.
window.addEventListener(
  'keydown',
  (event) => {
    if (
      replayActive ||
      !manualPaused ||
      event.code === 'Escape' ||
      document.querySelector(
        'dialog[open],.ft-menu:popover-open,#solve-review-panel:not([hidden])',
      ) ||
      event.repeat
    )
      return;
    recordKey('down', event);
    event.preventDefault();
    event.stopImmediatePropagation();
    resumeManualPause();
  },
  true,
);
function layoutSolveSpace() {
  const width = document.documentElement.clientWidth,
    height = window.innerHeight - document.querySelector('.topbar').getBoundingClientRect().height,
    side = Math.min(width, height),
    sidebarKeyboardFits = width >= 900 && width - side >= 360;
  const dockedReplay =
    !sidebarKeyboardFits &&
    document.documentElement.classList.contains('replaying') &&
    document.documentElement.classList.contains('replay-has-keyboard');
  document.documentElement.classList.toggle('docked-replay-keyboard', dockedReplay);
  const replayHost = $(dockedReplay ? 'keyboard-dock' : 'solve-panel');
  if ($('replay-keyboard').parentElement !== replayHost) replayHost.append($('replay-keyboard'));
  document
    .querySelector('.app')
    .style.setProperty(
      '--replay-controls-height',
      `${dockedReplay ? $('home-replay-dock').getBoundingClientRect().height : 0}px`,
    );
  document.documentElement.classList.toggle(
    'keyboard-unavailable',
    !(dockedReplay || sidebarKeyboardFits),
  );
  const compact = dockedReplay || width < 900 || width - side < 280;
  document.documentElement.classList.toggle('compact-ui', compact);
  const notices = $('online-pb-notices'),
    host = $(compact ? 'history-dialog' : 'solve-panel'),
    anchor = $(compact ? 'history-recordings' : 'keyboard-overlay');
  if (notices.parentElement !== host) host.insertBefore(notices, anchor);
  document.querySelector('.solve-layout').classList.toggle('panel-below', width - side < 280);
  renderMobileControls(session.status);
  syncInspection();
}
window.addEventListener('resize', layoutSolveSpace);
new ResizeObserver(layoutSolveSpace).observe(document.documentElement);
new ResizeObserver(layoutSolveSpace).observe($('home-replay-dock'));
layoutSolveSpace();
function update() {
  renderTimer();
  const scrambling = isScrambling();
  $('scramble').disabled = scrambling;
  $('scramble').textContent = scrambling ? 'Scrambling…' : 'Scramble';
  const locked = isScrambling() || session.status === 'paused';
  $('undo').disabled = locked || !actionMove({ type: 'undo' }, true);
  $('redo').disabled = locked || !actionMove({ type: 'redo' }, true);
  $('mobile-undo').disabled = $('undo').disabled;
  $('mobile-redo').disabled = $('redo').disabled;
  $('mobile-scramble').disabled = scrambling;
  $('mobile-history').disabled = scrambling;
}
function armRecording() {
  network.arm(size);
  if ($('auto-default-mode').checked) keyboard?.returnToDefault();
  recorder.arm({
    size,
    scramble: history.slice(0, undoFloor),
    view: { rotation: controls.rotation.toArray(), radius: controls.radius },
    keyboard: keyboard?.snapshot().config,
    colors: faceColors,
    previousBest:
      session.bestMs === null
        ? null
        : {
            ms: session.bestMs,
            splitData: session.times.find((t) => t.ms === session.bestMs)?.splitData ?? null,
          },
  });
}
function enqueue(action) {
  if (detectClearedSolve()) return false;
  if (action.type === 'undo' && ['ready', 'running', 'paused'].includes(session.status)) {
    network.markUndo();
    if (recorder.attempt) recorder.attempt.usedUndo = true;
  }
  if (
    replayActive ||
    queue.length + (active?.turns.length ?? 0) >= 500 ||
    isScrambling() ||
    session.status === 'paused'
  )
    return false;
  if (['undo', 'redo'].includes(action.type) && !actionMove(action, true)) return false;
  const now = performance.now();
  pacing.input(now);
  if (viewTween)
    viewTween.deadline = Math.min(viewTween.deadline, now + animationDuration(pacing.duration()));
  if (session.status === 'ready' && !session.scrambleText)
    session.scrambleText = scrambleText(history.slice(0, undoFloor));
  if (session.start()) {
    network.start();
    if (recorder.attempt && size === 3) recorder.attempt.solver = currentSolver();
    if (
      $('auto-default-mode').checked &&
      keyboard &&
      keyboard.engine.mode.id !== (keyboard.config.defaultMode ?? keyboard.config.modes[0].id)
    )
      keyboard.returnToDefault();
    const config = structuredClone(keyboard?.config);
    if (config) config.activeMode = keyboard.engine.mode.id;
    recorder.begin(
      { rotation: displayedCamera.quaternion.clone().invert().toArray(), radius: controls.radius },
      config,
      {
        pending: keyboard?.engine.pending,
        slicePending: keyboard?.engine.slicePending,
        pendingSource: keyboard?.engine.pendingSource,
        sliceSource: keyboard?.engine.sliceSource,
      },
    );
  }
  action.elapsedMs = session.elapsed();
  action.recordId = recorder.accept(action);
  queue.push(action);
  if (action.type === 'move') keyboard?.recordTurn();
  playSound(action.type === 'undo' ? 'undo' : 'move');
  pump();
  return true;
}
function pendingTimeline(prune = false) {
  const past = history.slice();
  let future = redo.slice();
  const valid = [];
  for (const turn of active?.turns ?? []) {
    if (turn.action.type === 'undo') {
      if (past.length <= undoFloor) continue;
      future.push(past.pop());
    } else if (turn.action.type === 'redo') {
      if (!future.length) continue;
      past.push(future.pop());
    } else {
      past.push(turn.move);
      future = [];
    }
    valid.push(turn);
  }
  if (prune && active) active.turns = valid;
  return { past, future };
}
function actionMove(action, includeActive = false) {
  const { past, future } =
    includeActive && active ? pendingTimeline() : { past: history, future: redo };
  if (action.type === 'undo') return past.length > undoFloor ? inverse(past.at(-1)) : null;
  if (action.type === 'redo') return future.length ? future.at(-1) : null;
  return action.move;
}
function commitAction(action, move) {
  if (['undo', 'redo'].includes(action.type)) {
    move = actionMove(action);
    if (!move) return;
  }
  state = applyMove(state, move);
  if (action.source !== 'scramble') recorder.event('turn', { id: action.recordId ?? 0, move });
  if (action.type === 'undo') redo.push(history.pop());
  else if (action.type === 'redo') history.push(redo.pop());
  else {
    history.push(move);
    redo = [];
  }
  if (action.source === 'scramble') {
    playSound();
    undoFloor = history.length;
    if (!queue.some((a) => a.source === 'scramble')) {
      session.arm();
      armRecording();
      phaseTracker.arm(state, session.times, { historyFloor: undoFloor });
    }
  } else if (['running', 'paused'].includes(session.status)) {
    const elapsed = Math.max(
        phaseTracker.groups.at(-1)?.ms ?? 0,
        Number.isFinite(action.elapsedMs) ? action.elapsedMs : session.elapsed(),
      ),
      solved = isSolved(state);
    if (action.type === 'undo')
      phaseTracker.rewind(state, elapsed, { turnIndex: history.length - undoFloor });
    else
      phaseTracker.observe(state, elapsed, {
        finished: solved,
        turnIndex: history.length - undoFloor,
      });
    if (solved && session.finish(phaseTracker.serialize(), elapsed)) {
      startKeyboardBuffer();
      const recording = recorder.finish(session.lastMs, session.newBest, phaseTracker.serialize());
      network.finish(recording, { localPB: session.newBest });
      archiveAttempt(recording);
      solveEnd = history.length;
      undoFloor = solveEnd;
      redo = [];
      if ($('auto-default-mode').checked) keyboard?.returnToDefault();
      const finishedSession = session,
        finishedEntry = session.times.at(-1);
      if ($('auto-next-solve').checked)
        setTimeout(() => {
          if (
            session === finishedSession &&
            session.status === 'finished' &&
            session.times.at(-1) === finishedEntry &&
            !replayActive &&
            !isScrambling()
          )
            startScramble({ skipConfirmation: true });
        }, 0);
    }
  }
}
function snapActive() {
  if (!active) return false;
  const turns = active.turns;
  active = null;
  for (const turn of turns) commitAction(turn.action, turn.move);
  return true;
}
function finishCompleted(now) {
  let changed = false;
  while (active?.turns.length && now - active.turns[0].started >= active.turns[0].duration) {
    const turn = active.turns.shift();
    commitAction(turn.action, turn.move);
    changed = true;
    if (session.status === 'finished') pendingTimeline(true);
  }
  if (active && !active.turns.length) active = null;
  return changed;
}
let turnFramePending = false;
function scheduleTurns() {
  if (active && !turnFramePending) {
    turnFramePending = true;
    requestAnimationFrame(tickTurns);
  }
}
function tickTurns(now) {
  turnFramePending = false;
  pump(finishCompleted(now));
  renderTurns(now);
  draw();
  scheduleTurns();
}
function pump(changed = false) {
  const now = performance.now();
  changed = finishCompleted(now) || changed;
  while (queue.length) {
    // Computer scrambling stays sequential and uses its own animation setting.
    if (active?.turns[0].action.source === 'scramble') break;
    const action = queue[0];
    let move = actionMove(action, true);
    if (!move) {
      queue.shift();
      changed = true;
      continue;
    }
    if (
      active &&
      (action.source === 'scramble' ||
        action.source === 'pointer' ||
        !parallelMoves(active.turns[0].move, move))
    ) {
      snapActive();
      changed = true;
      move = actionMove(action);
      if (!move) {
        queue.shift();
        continue;
      }
    }
    queue.shift();
    const animated =
      action.source === 'scramble' ? $('animate-scrambling').checked : $('animate').checked;
    if (!animated) {
      snapActive();
      commitAction(action, move);
      changed = true;
      continue;
    }
    if (!active) active = { turns: [] };
    const duration = animationDuration(action.source === 'scramble' ? 65 : TURN_ANIMATION_MS);
    if (action.source !== 'scramble')
      recorder.event('animate', { id: action.recordId ?? 0, move, duration });
    active.turns.push({ action, move, started: now, duration });
    changed = true;
    if (action.source === 'scramble') break;
  }
  if (changed) {
    build();
    renderTurns(now);
    if (['ready', 'finished'].includes(session.status)) save();
    else queueSolveSave();
    update();
    requestDraw();
  }
  scheduleTurns();
}
async function confirmPaused(message, label, title = 'Replace this solve?') {
  const dialog = $('confirm-dialog');
  if (dialog.open) return false;
  pauseSession();
  controls.cancelAll();
  keyboard?.clear({ selection: true });
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  $('confirm-accept').textContent = label;
  dialog.returnValue = 'cancel';
  dialog.dataset.pending = 'true';
  const result = new Promise((resolve) =>
    dialog.addEventListener(
      'close',
      () => {
        delete dialog.dataset.pending;
        resumeSession();
        resolve(dialog.returnValue === 'accept');
      },
      { once: true },
    ),
  );
  dialog.showModal();
  return result;
}
$('undo').onclick = () => enqueue({ type: 'undo' });
$('redo').onclick = () => enqueue({ type: 'redo' });
function abandonAttempt() {
  if (session.status === 'ready') {
    network.skip();
    return false;
  }
  if (!session.scrambleText) session.scrambleText = scrambleText(history.slice(0, undoFloor));
  if (!session.dnf()) return false;
  const recording = recorder.finish(session.lastMs, false, phaseTracker.serialize(), { dnf: true });
  network.finish(null);
  archiveAttempt(recording);
  recorder.discard();
  if ($('auto-default-mode').checked) keyboard?.returnToDefault();
  queue = [];
  active = null;
  viewTween = null;
  manualPaused = false;
  build();
  save();
  update();
  requestDraw();
  return true;
}
function discardRestoredInspection() {
  if (!restoredInspections.has(size)) return null;
  const previous = restoredInspections.get(size);
  restoredInspections.delete(size);
  if (!['ready', 'scrambling', 'idle'].includes(session.status)) return null;
  network.attempt = null;
  recorder.discard();
  queue = [];
  active = null;
  history = [];
  redo = [];
  undoFloor = 0;
  solveEnd = null;
  state = solvedState(size);
  session.status = 'idle';
  session.elapsedMs = 0;
  session.startedAt = null;
  session.scrambleText = '';
  manualPaused = false;
  return previous;
}
async function startScramble({
  skipConfirmation = false,
  animate = null,
  excludedState = null,
} = {}) {
  if (detectClearedSolve()) return;
  if (isScrambling()) return;
  const timed = ['ready', 'running', 'paused'].includes(session.status);
  const title = timed ? 'Replace this solve?' : 'Start a new timed solve?';
  const message = timed
    ? `Abandon this attempt (DNF if started) and scramble the ${size} × ${size} FTO for a new timed solve?`
    : `Scramble the ${size} × ${size} FTO and start a new timed solve?${history.length > (solveEnd ?? 0) || active ? ' This clears the current free-play moves.' : ''} Saved times are kept.`;
  if (!skipConfirmation && !(await confirmPaused(message, 'Scramble', title))) return;
  abandonAttempt();
  const scrambleSize = size,
    request = new AbortController();
  scrambleRequest = request;
  $('scramble-error').hidden = true;
  controls.cancelAll();
  keyboard?.clear({ selection: true });
  update();
  let moves;
  try {
    let attempts = 0;
    do {
      if (++attempts > 5) throw Error('Could not generate a different scramble');
      if (size === 3) moves = await randomStateFtoScramble(request.signal);
      else
        do {
          moves = scrambleMoves(Math.max(50, size * 10), Math.random, size);
        } while (isSolved(moves.reduce(applyMove, solvedState(size))));
    } while (
      excludedState !== null &&
      signature(moves.reduce(applyMove, solvedState(size))) === excludedState
    );
  } catch {
    if (scrambleRequest !== request) return;
    scrambleRequest = null;
    $('scramble-error').hidden = false;
    update();
    return;
  }
  if (scrambleRequest !== request || size !== scrambleSize) return;
  scrambleRequest = null;
  viewTween = null;
  controls.cancelAll();
  keyboard?.clear({ selection: true });
  queue = [];
  active = null;
  state = solvedState(size);
  history = [];
  redo = [];
  undoFloor = 0;
  solveEnd = null;
  manualPaused = false;
  pacing.reset();
  session.scramble();
  session.scrambleText = scrambleText(moves);
  phaseTracker = new PhaseTracker(size, phaseProfile(size, phaseProfiles[size]));
  if (animate ?? $('animate-scrambling').checked) {
    build();
    queue = moves.map((move) => ({ type: 'move', move, source: 'scramble' }));
    save();
    update();
    requestDraw();
    pump();
  } else {
    state = moves.reduce(applyMove, state);
    history = moves;
    undoFloor = history.length;
    build();
    session.arm();
    armRecording();
    phaseTracker.arm(state, session.times, { historyFloor: undoFloor });
    save();
    update();
    requestDraw();
  }
}
$('scramble').onclick = () => startScramble();
let scrambleEscapes = [];
window.addEventListener(
  'keydown',
  (event) => {
    const eligible =
      !replayActive &&
      !isScrambling() &&
      !document.querySelector(
        'dialog[open],.ft-menu:popover-open,#solve-review-panel:not([hidden])',
      ) &&
      !event.target?.closest?.('input,textarea,select,[contenteditable=true]');
    if (
      event.code !== 'Escape' ||
      !eligible ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    ) {
      scrambleEscapes = [];
      return;
    }
    if (event.repeat) return;
    const now = performance.now();
    if (scrambleEscapes.length && now - scrambleEscapes.at(-1) > 400) scrambleEscapes = [];
    scrambleEscapes = scrambleEscapes.filter((at) => now - at <= 800);
    scrambleEscapes.push(now);
    if (scrambleEscapes.length === 3) {
      scrambleEscapes = [];
      event.preventDefault();
      event.stopImmediatePropagation();
      startScramble({ skipConfirmation: true });
    }
  },
  true,
);
window.addEventListener('blur', () => {
  scrambleEscapes = [];
});
async function resetSolve() {
  if (detectClearedSolve()) return;
  const timed = ['ready', 'running', 'paused'].includes(session.status);
  if (
    (history.length || active || queue.length) &&
    !(await confirmPaused(
      timed
        ? 'Reset the puzzle to solved? A started, unfinished attempt will be recorded as DNF. Saved times are kept.'
        : 'Reset the puzzle to solved and clear free-play moves? Saved times are kept.',
      'Reset',
      'Reset puzzle?',
    ))
  )
    return;
  cancelScrambleRequest();
  $('scramble-error').hidden = true;
  abandonAttempt();
  viewTween = null;
  keyboard?.clear({ selection: true });
  queue = [];
  active = null;
  manualPaused = false;
  state = solvedState(size);
  history = [];
  redo = [];
  undoFloor = 0;
  solveEnd = null;
  pacing.reset();
  session.reset();
  recorder.discard();
  phaseTracker = new PhaseTracker(size, phaseProfile(size, phaseProfiles[size]));
  build();
  save();
  update();
  requestDraw();
}
$('freeplay-reset').onclick = resetSolve;
function snapView() {
  const hold = ['CIF', 'EIF'].includes(frame.notation)
    ? frame
    : frameForCamera(displayedCamera, labelSwitchAngle);
  viewTween = null;
  controls.cancelAll();
  controls.rotation.copy(snappedViewRotation(hold));
  controls.update();
  frame = currentFrame();
  draw();
  save();
  saveSettings();
}
$('follow').onchange = () => {
  requestDraw();
  saveSettings();
};
for (const id of ['label-switch-angle', 'label-switch-angle-value'])
  $(id).oninput = () => {
    const value = $(id).valueAsNumber;
    if (!Number.isFinite(value)) return;
    labelSwitchAngle = Math.round(THREE.MathUtils.clamp(value, 0, 40));
    for (const control of ['label-switch-angle', 'label-switch-angle-value'])
      if (control !== id) $(control).value = String(labelSwitchAngle);
    requestDraw();
    queueSettingsSave();
  };
for (const id of ['label-switch-angle', 'label-switch-angle-value'])
  $(id).onchange = () => {
    for (const control of ['label-switch-angle', 'label-switch-angle-value'])
      $(control).value = String(labelSwitchAngle);
    saveSettings();
  };
$('animate').onchange = () => {
  if (!$('animate').checked) viewTween = null;
  saveSettings();
  requestDraw();
};
$('animate-scrambling').onchange = saveSettings;
const puzzleName = (value) =>
  value === 2 ? 'Baby FTO (2x2)' : value === 4 ? 'Master FTO (4x4)' : `${value} × ${value} FTO`;
$('puzzles').innerHTML = puzzleIcon() + '<span class="puzzle-button-name"></span>';
for (let value = 2; value <= 20; value++) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.size = String(value);
  button.textContent = puzzleName(value);
  button.onclick = async () => {
    for (const choice of $('puzzle-choices').children) choice.disabled = true;
    try {
      await selectSize(value);
    } finally {
      for (const choice of $('puzzle-choices').children) choice.disabled = false;
      $('puzzle-dialog').close();
    }
  };
  $('puzzle-choices').append(button);
}
function renderSize() {
  setNetworkPuzzleSize(size);
  for (const button of $('puzzle-choices').children)
    button.setAttribute('aria-pressed', String(Number(button.dataset.size) === size));
  $('online-pb-notices').hidden = size !== 3;
  $('leaderboard-status').textContent = '';
  $('puzzles').title = `Choose puzzle · ${puzzleName(size)}`;
  $('puzzles').querySelector('.puzzle-button-name').textContent = puzzleName(size);
  keyboard?.render();
}
async function selectSize(nextSize) {
  if (detectClearedSolve()) return;
  network.invalidate();
  network.attempt = null;
  cancelScrambleRequest();
  $('scramble-error').hidden = true;
  // Save completed and pending turns before switching to another puzzle size.
  if (session.pause()) recorder.event('pause');
  manualPaused = session.status === 'paused';
  solves[size] = structuredClone(currentSolve());
  save();
  try {
    await persistence.flush();
    if (persistence.available) solves[nextSize] = await persistence.readSize(nextSize);
  } catch (error) {
    showStorageIssue(error.message);
    return;
  }

  queue = [];
  viewTween = null;
  pacing.reset();
  active = null;
  controls.cancelAll();
  keyboard?.clear({ selection: true });
  size = nextSize;
  keyboard?.setSize(size);
  const saved = structuredClone(solves[size] ?? {});
  history = saved.history ?? [];
  redo = saved.redo ?? [];
  undoFloor = saved.undoFloor ?? 0;
  solveEnd = saved.solveEnd ?? null;
  session = new SolveTimer(saved.timer);
  recorder = new SolveRecorder(saved.recordings, () => Date.now(), {
    elapsedMs: saved.timer?.elapsedMs,
  });
  phaseTracker = new PhaseTracker(size, profileForSave(saved), saved.splits);
  persistence.bind(size, { times: session.times, last: recorder.last, pb: recorder.pb });
  manualPaused = session.status === 'paused';
  queue = saved.pending ?? [];
  controls.rotation.copy(defaultCifRotation());
  controls.radius = HOME_POSITION.length();
  controls.update();
  const restoredInspection = discardRestoredInspection();
  if (session.status === 'scrambling' && !queue.length) session.reset();
  if (session.status === 'ready') network.arm(size);
  state = history.reduce(applyMove, solvedState(size));
  frame = currentFrame();
  build();
  renderSize();
  resumeSession();
  if (restoredInspection !== null) {
    saveSettings();
    await startScramble({
      skipConfirmation: true,
      animate: false,
      excludedState: restoredInspection,
    });
    return;
  }
  save();
  saveSettings();
  update();
  pump();
  draw();
}
function renderPointerMode() {
  controls.mode = pointerMode;
  $('pointer-mode').value = pointerMode;
  renderer.domElement.setAttribute(
    'aria-label',
    pointerMode === 'swipe'
      ? 'Interactive FTO. Drag a sticker to turn a slice; drag the background to orbit.'
      : 'Interactive FTO. Drag to orbit; click a face to turn.',
  );
}
$('pointer-mode').onchange = () => {
  controls.cancelAll();
  pointerMode = $('pointer-mode').value;
  renderPointerMode();
  save();
};
renderPointerMode();
renderSize();
$('labels').hidden = !$('show-labels').checked;
window.addEventListener('blur', () => {
  controls.cancelAll();
  pauseSession();
});
window.addEventListener('focus', resumeSession);
document.addEventListener('ftoers-account-open', () => {
  controls.cancelAll();
  keyboard?.clear({ selection: true });
  pauseSession();
});
document.addEventListener('ftoers-account-close', resumeSession);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    controls.cancelAll();
    saveSettings();
    pauseSession();
  } else resumeSession();
});
$('show-inspection-faces').onchange = () => {
  renderProjectionSettings();
  syncInspection();
  requestDraw();
  saveSettings();
};
for (const key of ['outward', 'backward', 'opacity']) {
  const input = $(`inspection-projection-${key}`);
  input.oninput = () => {
    projectionSettings[key] = Number(input.value) / 100;
    if (key === 'opacity') inspectionProjection.setOpacity(projectionSettings.opacity);
    else inspectionProjection.setDistances(projectionSettings.outward, projectionSettings.backward);
    renderProjectionSettings();
    requestDraw();
    queueSettingsSave();
  };
  input.onchange = saveSettings;
}
$('show-labels').onchange = () => {
  $('labels').hidden = !$('show-labels').checked;
  requestDraw();
  saveSettings();
};
document.addEventListener('ftoers-settings', () => {
  homeReplay?.stop();
  controls.cancelAll();
  $('settings-dialog').showModal();
  pauseSession();
});
$('close-settings').onclick = () => $('settings-dialog').close();
for (const [button, dialog, close] of [
  ['leaderboard', 'leaderboard-dialog', 'close-leaderboard'],
  ['notifications', 'notifications-dialog', 'close-notifications'],
  ['puzzles', 'puzzle-dialog', 'close-puzzles'],
  ['mobile-history', 'history-dialog', 'close-history'],
  ['touch-turn-bias', 'touch-bias-dialog', 'close-touch-bias'],
]) {
  $(button).onclick = () => {
    homeReplay?.stop();
    controls.cancelAll();
    $(dialog).showModal();
    pauseSession();
  };
  $(close).onclick = () => $(dialog).close();
}
$('leaderboard-rules').onclick = () => {
  homeReplay?.stop();
  controls.cancelAll();
  $('leaderboard-rules-dialog').showModal();
  pauseSession();
};
$('close-leaderboard-rules').onclick = () => $('leaderboard-rules-dialog').close();
$('touch-bias-dialog').addEventListener('close', saveSettings);
function markSplit() {
  if (
    session.status === 'running' &&
    phaseTracker.manual(session.elapsed(), pendingTimeline().past.length - undoFloor)
  ) {
    save();
    renderTimer();
  }
}
phaseUI = new PhaseUI({
  getSize: () => size,
  getConfig: (target) => phaseProfiles[target ?? size],
  getMethods: (target) => phaseMethods[target ?? size] ?? [],
  setMethods: (methods, target = size) => {
    phaseMethods[target] = methods;
    saveSettings();
  },
  setConfig: (config, target = size) => {
    phaseProfiles[target] = config;
    saveSettings();
    if (target === size && session.status === 'idle')
      phaseTracker = new PhaseTracker(size, phaseProfile(size, config));
    save();
    renderTimer();
  },
  mark: markSplit,
});
$('mobile-split').innerHTML = icon('split');
window.addEventListener(
  'keydown',
  (event) => {
    if (
      event.code !== 'Enter' ||
      event.repeat ||
      event.target?.closest?.('input,select,textarea,[contenteditable=true]') ||
      document.querySelector('dialog[open],.ft-menu:popover-open,#solve-review-panel:not([hidden])')
    )
      return;
    if (
      session.status === 'running' &&
      phaseTracker.profile.phases[phaseTracker.next]?.type === 'manual'
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      markSplit();
    }
  },
  true,
);
document.addEventListener('ftoers-about', () => {
  homeReplay?.stop();
  controls.cancelAll();
  $('about-dialog').showModal();
  pauseSession();
});
$('close-about').onclick = () => $('about-dialog').close();
let colorReference = null;
function renderColorSwatches() {
  const grid = $('face-color-swatches');
  grid.replaceChildren();
  for (const face of CIF_COLOR_FACES) {
    const label = document.createElement('label');
    label.className = 'face-color-swatch';
    label.dataset.face = face.name;
    const name = document.createElement('span');
    name.textContent = faceColorLabel(face.name, faceColors[face.physical.name]);
    const input = document.createElement('input');
    input.type = 'color';
    input.value = faceColors[face.physical.name];
    input.id = `face-color-${face.name}`;
    input.setAttribute('aria-label', `${face.name} face color`);
    const value = document.createElement('span');
    value.className = 'face-color-value';
    value.textContent = input.value;
    const update = () => {
      faceColors[face.physical.name] = input.value;
      value.textContent = input.value;
      name.textContent = faceColorLabel(face.name, input.value);
      colorReference?.update(faceColors);
      requestDraw();
      saveSettings();
    };
    input.addEventListener('input', update);
    input.addEventListener('change', update);
    label.append(name, input, value);
    grid.append(label);
  }
  colorReference?.update(faceColors);
}
$('customize-colors').onclick = () => {
  renderColorSwatches();
  $('color-scheme-dialog').showModal();
  pauseSession();
  colorReference = new ColorSchemeReference($('color-reference'), (name) => {
    const input = $(`face-color-${name}`);
    input.focus();
    input.click();
  });
  colorReference.update(faceColors);
  colorReference.viewer.resize();
};
$('close-color-scheme').onclick = () => $('color-scheme-dialog').close();
$('color-scheme-dialog').addEventListener('close', () => {
  colorReference?.dispose();
  colorReference = null;
});
$('reset-color-reference').onclick = () => colorReference?.resetView();
$('reset-face-colors').onclick = () => {
  faceColors = Object.fromEntries(FACES.map((face) => [face.name, face.color]));
  renderColorSwatches();
  requestDraw();
  saveSettings();
};
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('close', resumeSession);
  const outside = (e) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let startedOutside = false;
  dialog.addEventListener('pointerdown', (e) => {
    startedOutside = e.target === dialog && outside(e);
  });
  dialog.addEventListener('click', (e) => {
    if (startedOutside && e.target === dialog && outside(e)) dialog.close();
    startedOutside = false;
  });
}
$('settings-dialog').addEventListener('close', () => {
  saveSettings();
});
window.addEventListener('pagehide', () => {
  saveSettings();
  pauseSession();
});
window.addEventListener('pageshow', resumeSession);
window.addEventListener('beforeprint', pauseSession);
window.addEventListener('afterprint', resumeSession);

const raycaster = new THREE.Raycaster();
controls.pick = (x, y) => {
  if (replayActive || manualPaused || isScrambling()) return null;
  const rect = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(
    new THREE.Vector2(
      ((x - rect.left) / rect.width) * 2 - 1,
      (-(y - rect.top) / rect.height) * 2 + 1,
    ),
    displayedCamera,
  );
  const hit = pickSurface(raycaster);
  if (hit) {
    hit.candidates = swipeCandidates(hit, displayedCamera, rect.width, rect.height, size);
    if (['CIF', 'EIF'].includes(frame.notation)) {
      hit.uBias = { upNormal: transformedNormal(FACES.find((f) => f.name === 'U').normal, frame) };
      if (frame.notation === 'CIF')
        hit.uBias.frontNormal = transformedNormal(FACES.find((f) => f.name === 'F').normal, frame);
      else
        hit.uBias.backNormals = ['BR', 'BL'].map((name) =>
          transformedNormal(FACES.find((f) => f.name === name).normal, frame),
        );
    }
  }
  return hit;
};
controls.addEventListener('swipe', (e) => {
  if (replayActive || manualPaused || isScrambling()) return;
  const move = chooseSwipeMove(e.hit.candidates, e.dx, e.dy, outerTurnBias / 100, {
    ...e.hit.uBias,
    upBias: uTurnBias / 100,
    eifUpBias: eifUTurnBias / 100,
  });
  if (!move) return;
  const index = FACES.findIndex((f) =>
    transformedNormal(f.normal, frame).every((v, i) => v === move.normal[i]),
  );
  if (index >= 0)
    keyboard.pointerMove(FACES[index].name, e, { kind: 'slice', depth: move.depth, dir: move.dir });
});
controls.addEventListener('tap', (e) => {
  if (replayActive || manualPaused || isScrambling()) return;
  const rect = renderer.domElement.getBoundingClientRect();
  if (e.x < rect.left || e.x > rect.right || e.y < rect.top || e.y > rect.bottom) return;
  raycaster.setFromCamera(
    new THREE.Vector2(
      ((e.x - rect.left) / rect.width) * 2 - 1,
      (-(e.y - rect.top) / rect.height) * 2 + 1,
    ),
    displayedCamera,
  );
  const normal = pickFaceNormal(raycaster);
  if (!normal) return;
  const index = FACES.findIndex((f) =>
    transformedNormal(f.normal, frame).every((v, i) => v === normal[i]),
  );
  if (index >= 0) keyboard.pointerMove(FACES[index].name, e);
});
if (!storageOK) {
  $('save-status').textContent = 'Saved solve could not be loaded';
  $('save-status').hidden = false;
}
update();
requestDraw();
// Read-only diagnostics for verifying geometry and input behavior in a browser.
window.fto = {
  exportData: () => exportCompleteData(),
  flush: () => {
    save();
    return persistence.flush();
  },
  snapshot: () => ({
    size,
    inspectionProjection: {
      visible: inspectionProjection.root.visible,
      opacity: inspectionProjection.opacity,
      outward: inspectionProjection.outward,
      backward: inspectionProjection.backward,
      setback: inspectionProjection.root.position.toArray(),
      faces: inspectionProjection.meshes
        .filter((mesh) => mesh.visible && inspectionProjection.root.visible)
        .map((mesh) => ({
          face: mesh.userData.face,
          opacity: mesh.material.opacity,
          offset: mesh.position.toArray(),
        })),
    },
    replay:
      homeReplay?.active && !homeReplay.loading
        ? {
            at: homeReplay.at,
            duration: homeReplay.presentation.duration,
            playing: homeReplay.playing,
            size: homeReplay.data.size,
            sounds: homeReplay.playedSounds,
            solved: isSolved(homeReplay.viewer.state),
            bodies: homeReplay.viewer.bodies.map((b) => (b.group ?? b.mesh).quaternion.toArray()),
          }
        : null,
    recordings: {
      last: recorder.last
        ? { ms: recorder.last.solveMs, events: recorder.last.events.length }
        : null,
      pb: recorder.pb ? { ms: recorder.pb.solveMs, events: recorder.pb.events.length } : null,
      recording: !!recorder.attempt,
    },
    scramblePool: ftoScrambleStatus(),
    generatingScramble: !!scrambleRequest,
    pointerMode,
    undoFloor,
    manualPaused,
    keyboardBufferRemainingMs: keyboardBuffered()
      ? Math.max(0, keyboardBufferUntil - performance.now())
      : 0,
    ready: document.documentElement.hasAttribute('data-app-ready'),
    animationMs: animationDuration(TURN_ANIMATION_MS),
    outerTurnBias,
    uTurnBias,
    eifUTurnBias,
    animationSpeed,
    animating:
      active?.turns.map((turn) => ({
        move: structuredClone(turn.move),
        progress: Math.min(1, Math.max(0, (performance.now() - turn.started) / turn.duration)),
      })) ?? [],
    renderedMoves,
    rotating: !!viewTween,
    viewOrbit: displayedCamera.quaternion.clone().invert().toArray(),
    stickerColors: materials.map((m) => m.color.getHexString()),
    keyboard: keyboard?.snapshot(),
    timer: session.snapshot(),
    splits: phaseTracker.serialize(),
    state: structuredClone(state),
    history: structuredClone(history),
    redo: structuredClone(redo),
    queued: queue.length,
    busy: !!active,
    solved: isSolved(state),
    frame: frame.normals.flat(),
    hold: { up: frame.up, front: frame.front, notation: frame.notation },
    camera: displayedCamera.position.toArray(),
    cameraUp: displayedCamera.up.toArray(),
    orbit: controls.rotation.toArray(),
    labels: labels.filter((e) => !e.hidden).map((e) => e.textContent),
  }),
};

function executeMove(move) {
  if (detectClearedSolve()) return false;
  const face = FACES.find((f) => f.name === move.face);
  if (move.rotation) {
    if (replayActive || isScrambling() || session.status === 'paused') return false;
    const axis = new THREE.Vector3(...transformedNormal(face.normal, frame));
    if (move.vertex)
      axis.add(
        new THREE.Vector3(...transformedNormal(FACES.find((f) => f.name === 'F').normal, frame)),
      );
    axis.normalize();
    const from = displayedCamera.quaternion.clone().invert(),
      now = performance.now();
    pacing.input(now);
    // Retargeting may shorten a transition, but can never postpone its finish.
    const deadline = Math.min(
      viewTween?.deadline ?? Infinity,
      now + animationDuration(pacing.duration()),
    );
    const angle = ((move.angle ?? (move.vertex ? 90 : 120)) * Math.PI) / 180;
    const pair = rotationPairForMove(move, frame.notation);
    if (pair) controls.rotation.copy(snappedViewRotation(frameForRotationPair(frame, pair)));
    else
      controls.rotation
        .multiply(new THREE.Quaternion().setFromAxisAngle(axis, -move.dir * angle))
        .normalize();
    if (move.angle === 60 && move.face === 'F') {
      controls.update();
      const target = snappedViewRotation(frameForCamera(camera, labelSwitchAngle));
      controls.rotation.copy(target);
      controls.update();
    }
    viewTween = $('animate').checked ? { from, started: now, deadline } : null;
    controls.update();
    frame = currentFrame();
    playSound();
    if (!viewTween) draw();
    save();
    return true;
  }
  const notation =
    { '1,1': 'outer', '2,1': 'inner', '1,2': 'wide', '1,3': 'ultra' }[
      `${move.depth},${move.count}`
    ] ?? 'slice';
  return enqueue({
    type: 'move',
    source: move.source,
    move: {
      normal: transformedNormal(face.normal, frame),
      name: face.name,
      layer: notation,
      depth: move.depth,
      count: move.count,
      dir: move.dir,
    },
  });
}
function recordKey(edge, event) {
  if (replayActive) return;
  if (event.target?.closest?.('input,textarea,select,[contenteditable=true]')) return;
  recorder.event('key', {
    edge,
    code: event.code,
    repeat: !!event.repeat,
    modifiers: [!!event.shiftKey, !!event.ctrlKey, !!event.altKey, !!event.metaKey],
  });
}
keyboard = new KeyboardUI({
  prepareStart: () => {
    if (session.status !== 'ready' || !$('auto-default-mode').checked) return false;
    const target = keyboard.config.defaultMode ?? keyboard.config.modes[0].id;
    if (keyboard.engine.mode.id === target) return false;
    keyboard.returnToDefault();
    return true;
  },
  confirm: confirmPaused,
  input: recordKey,
  context: () => ({
    size,
    scrambling: isScrambling(),
    canPause: ['running', 'paused'].includes(session.status),
    manualPaused,
    keyboardBuffered: keyboardBuffered(),
    defaultMove: { depth: 1, count: 1, dir: 1 },
  }),
  move: executeMove,
  command: (command) => {
    if (command === 'undo' || command === 'redo') enqueue({ type: command });
    if (command === 'scramble') $('scramble').click();
    if (command === 'snap-view') snapView();
    if (command === 'fit') {
      controls.radius = HOME_POSITION.length();
      controls.update();
      requestDraw();
    }
    if (command === 'reset') resetSolve();
    if (command === 'pause') toggleManualPause();
    if (command === 'resume') resumeManualPause();
    if (command === 'cancel' && session.status !== 'scrambling') {
      queue = [];
      save();
      update();
    }
  },
  suffix: () => playSound('suffix'),
  status: renderSaveStatus,
});

if (session.status === 'ready' && $('auto-default-mode').checked) keyboard.returnToDefault();
homeReplay = new HomeReplay({
  pause: pauseSession,
  onLayout: layoutSolveSpace,
  onStart: () => {
    $('solve-summary').setAttribute('aria-label', 'Recorded timer and key presses');
    $('statistics-panel').hidden = true;
    replayActive = true;
    syncInspection();
    keyboard.clear({ selection: true });
  },
  onExit: () => {
    recordingUI.cancelSharedLink();
    clearRecordingLink();
    replayActive = false;
    timesKey = '';
    build();
    update();
    draw();
  },
  sound: (kind) => sounds.play(kind),
  onFrame: (data, replayFrame) => {
    $('history-title').textContent = 'Recorded solve splits';
    $('timer-value').textContent = formatTime(replayFrame.elapsed);
    $('timer-result').textContent = `Recording · ${replayFrame.stage}`;
    $('timer-pb').textContent = formatTime(data.previousBest?.ms ?? null);
    $('timer-ao5').textContent = '—';
    $('share-current').hidden = false;
    $('share-pb').hidden = true;
    const trace = data.splitData;
    if (trace?.profile?.phases?.length) {
      const same =
        data.previousBest?.splitData &&
        profileKey(data.previousBest.splitData.profile) === profileKey(trace.profile);
      const reference = same
        ? { ms: data.previousBest.ms, groups: data.previousBest.splitData.groups }
        : null;
      const shown = {
        ...trace,
        groups: trace.groups.filter((g) => g.ms <= replayFrame.elapsed),
        reference,
        complete: !data.dnf && replayFrame.stage === 'Solve' && replayFrame.elapsed >= data.solveMs,
      };
      phaseUI.render(
        {
          enabled: true,
          profile: trace.profile,
          detectorVersion: trace.detectorVersion,
          complete: shown.complete,
          groups: shown.groups,
          reference,
          serialize: () => shown,
        },
        replayFrame.elapsed,
        shown.complete ? 'finished' : 'running',
        true,
      );
      $('split-reference').textContent = reference
        ? `Solver’s previous PB · ${formatTime(reference.ms)}`
        : data.previousBest
          ? `Previous PB · ${formatTime(data.previousBest.ms)} · no matching split data`
          : 'No previous PB recorded';
      $('history-split-reference').textContent = $('split-reference').textContent;
    } else {
      document.querySelector('.splits-panel').hidden = true;
      document.querySelector('.time-columns').classList.add('without-splits');
    }
    $('solve-summary').setAttribute('aria-label', 'Recorded timer and key presses');
  },
});
const recordingUI = new RecordingUI({
  album,
  confirm: confirmPaused,
  isReplaying: () => homeReplay.active,
  pauseForShare: () => {
    if (homeReplay.active) homeReplay.pause();
    else pauseSession();
  },
  current: () => (homeReplay.active ? homeReplay.sharedData : recorder.last),
  getSize: () => size,
  getRecordings: () => ({ last: recorder.last, pb: recorder.pb }),
  pause: () => {
    homeReplay.stop();
    pauseSession();
  },
  play: (data, options) => homeReplay.start(data, options),
  showLinkLoading: () => homeReplay.showLoading(),
  stopLinkLoading: () => {
    if (homeReplay.loading) homeReplay.stop();
  },
});
averageUI = new AverageRecordingUI({
  album,
  getSession: () => session,
  getSize: () => size,
  pause: pauseSession,
  play: (data) => homeReplay.start(data),
});
recordingUI.averages = averageUI;
for (const id of [
  'share-current',
  'share-pb',
  'mobile-share-current',
  'history-share-pb',
  'home-replay-share',
])
  $(id).innerHTML = icon('share');
let recoveryUI;
const solveReview = new SolveReview({
  rpc: networkRPC,
  isAdmin: accountIsAdmin,
  play: (data) => homeReplay.start(data),
  pause: () => {
    homeReplay.pause();
    pauseSession();
  },
  recover: () => recoveryUI.open(),
});
recoveryUI = new LeaderboardRecovery({
  rpc: networkRPC,
  isAdmin: accountIsAdmin,
  play: (data) => homeReplay.start(data),
  pause: () => {
    homeReplay.pause();
    pauseSession();
  },
  onRecovered: () => {
    if (!solveReview.panel.hidden) solveReview.loadQueue();
  },
});
document.addEventListener('ftoers-review', () => solveReview.open());
function archiveAttempt(recording) {
  album
    .remember(recording, {
      size,
      entry: session.times.at(-1),
      pb: !!recording && session.newBest,
      averagePB: newlyBestAverages(session.times, averageWindow),
    })
    .catch((error) => {
      $('album-message').textContent = 'Couldn’t retain recordings: ' + error.message;
    });
}
function archivePB(recording, completedAt) {
  album
    .add(recording, {
      pb: true,
      automatic: true,
      completedAt,
      shouldSave: () => !detectClearedSolve(),
    })
    .catch((error) => {
      $('album-message').textContent = `Couldn’t save PB to the album: ${error.message}`;
    });
}
async function exportCompleteData() {
  if (!detectClearedSolve()) save();
  let flushed = false,
    durable = null;
  if (persistence.available) {
    try {
      await persistence.flush();
      flushed = true;
    } catch {
      /* Preserve live work even after a failed write. */
    }
    try {
      durable = await persistence.document();
    } catch {
      /* Storage may have been cleared. */
    }
  }
  const data = exportUserData(localStorage),
    original = data.entries[storageKey];
  const document =
    flushed && durable
      ? durable
      : { size, solves: { ...solves, [size]: currentSolve() }, pointerMode };
  data.entries[storageKey] = JSON.stringify(document);
  if (persistence.db) {
    try {
      data.recovery = await persistence.recoveryData({ flush: false });
    } catch {
      /* The live export must still work when storage fails. */
    }
  }
  const preserve = (source, reason) => {
    (data.recovery ??= []).push({
      id: `export:${crypto.randomUUID()}`,
      kind: 'export-recovery',
      reason,
      backup: { format: data.format, createdAt: data.createdAt, entries: { [storageKey]: source } },
    });
  };
  if (!flushed && durable)
    preserve(JSON.stringify(durable), 'Last durable data before a failed write');
  if (original && original !== data.entries[storageKey]) preserve(original, 'Original legacy save');
  return data;
}
$('storage-recovery-export').onclick = async () => {
  try {
    const data = await exportCompleteData();
    data.album = await album.export();
    downloadJSON(data, 'fto-recovery-data.json');
  } catch (error) {
    $('storage-recovery-message').textContent = error.message;
  }
};
$('storage-recovery-reload').onclick = () => location.reload();
$('storage-recovery-dismiss').onclick = () => {
  $('storage-recovery').hidden = true;
};
for (const id of ['export-solve-progress', 'mobile-export-solve-progress']) {
  $(id).innerHTML = icon('download');
  $(id).onclick = () => {
    if (size <= 3 || !manualPaused || replayActive) return;
    snapActive();
    while (queue.length) {
      const action = queue.shift(),
        move = actionMove(action);
      if (move) commitAction(action, move);
    }
    build();
    update();
    if (session.status !== 'paused') return;
    try {
      downloadJSON(
        createProgress(size, currentSolve(), pointerMode),
        `fto-${size}x${size}-progress.json`,
      );
    } catch (error) {
      $('user-data-message').textContent = error.message;
    }
  };
}
$('open-progress-import').onclick = () => {
  $('progress-import-message').textContent = '';
  $('progress-import-dialog').showModal();
};
$('close-progress-import').onclick = () => $('progress-import-dialog').close();
$('choose-progress-file').onclick = () => $('import-solve-progress').click();
let progressImportBusy = false;
$('import-solve-progress').onchange = async (event) => {
  const file = event.target.files[0];
  if (!file || progressImportBusy || detectClearedSolve()) return;
  progressImportBusy = true;
  $('choose-progress-file').disabled = true;
  try {
    if (file.size > 64 * 1024 * 1024) throw Error('Progress files must be smaller than 64 MB.');
    const data = validateProgress(JSON.parse(await file.text()));
    const target =
      data.size !== size && persistence.available ? await persistence.readSize(data.size) : null;
    if (
      (['running', 'paused', 'ready', 'scrambling'].includes(session.status) ||
        ['running', 'paused'].includes(target?.timer?.status)) &&
      !(await confirmPaused(
        `Import this ${data.size}×${data.size} solve? Your current solve will be replaced.`,
        'Import progress',
        'Replace current solve?',
      ))
    )
      return;
    if (data.size !== size) await selectSize(data.size);
    if (size !== data.size) throw Error('Could not open the saved puzzle.');
    if (detectClearedSolve()) throw Error('Reload before importing progress.');
    const previousTimer = session.serialize(),
      previousRecordings = recorder.serialize();
    network.invalidate();
    network.attempt = null;
    cancelScrambleRequest();
    clearKeyboardBuffer();
    controls.cancelAll();
    keyboard.clear({ selection: true });
    queue = [];
    active = null;
    viewTween = null;
    pacing.reset();
    history = structuredClone(data.solve.history);
    redo = structuredClone(data.solve.redo);
    undoFloor = data.solve.undoFloor;
    solveEnd = null;
    session = new SolveTimer({ ...previousTimer, ...data.solve.timer, times: previousTimer.times });
    recorder = new SolveRecorder(
      { ...previousRecordings, attempt: data.solve.recordings?.attempt ?? null },
      () => Date.now(),
      { elapsedMs: data.solve.timer.elapsedMs },
    );
    phaseTracker = new PhaseTracker(size, profileForSave(data.solve), data.solve.splits);
    persistence.bind(size, { times: session.times, last: recorder.last, pb: recorder.pb });
    manualPaused = true;
    state = history.reduce(applyMove, solvedState(size));
    if (data.solve.view) {
      controls.rotation.fromArray(data.solve.view.rotation).normalize();
      controls.radius = THREE.MathUtils.clamp(
        data.solve.view.radius,
        controls.minDistance,
        controls.maxDistance,
      );
    }
    if (['swipe', 'legacy'].includes(data.pointerMode)) pointerMode = data.pointerMode;
    controls.update();
    frame = currentFrame();
    build();
    renderPointerMode();
    renderSize();
    save();
    await persistence.flush();
    saveSettings();
    $('progress-import-dialog').close();
    $('settings-dialog').close();
    update();
    requestDraw();
  } catch (error) {
    $('progress-import-message').textContent =
      error instanceof SyntaxError ? 'This file is not valid JSON.' : error.message;
  } finally {
    progressImportBusy = false;
    $('choose-progress-file').disabled = false;
    $('import-solve-progress').value = '';
  }
};
$('export-user-data').onclick = async () => {
  $('export-user-data').disabled = true;
  $('user-data-message').textContent = 'Preparing complete backup…';
  try {
    pauseSession();
    saveSettings();
    keyboard.save();
    const data = await exportCompleteData();
    data.album = await album.export();
    downloadJSON(data, 'fto-user-data.json');
    $('user-data-message').textContent = 'Backup downloaded.';
  } catch (error) {
    $('user-data-message').textContent = error.message;
  } finally {
    $('export-user-data').disabled = false;
  }
};
$('open-user-data-import').onclick = () => {
  $('user-data-import-message').textContent = '';
  $('user-data-import-dialog').showModal();
};
$('close-user-data-import').onclick = () => $('user-data-import-dialog').close();
$('choose-user-data-file').onclick = () => $('import-user-data').click();
$('import-user-data').onchange = (event) => importUserDataFile(event.target.files[0]);
const dataDrop = $('user-data-drop');
for (const type of ['dragenter', 'dragover'])
  dataDrop.addEventListener(type, (event) => {
    event.preventDefault();
    dataDrop.classList.add('drag-over');
  });
for (const type of ['dragleave', 'drop'])
  dataDrop.addEventListener(type, (event) => {
    event.preventDefault();
    dataDrop.classList.remove('drag-over');
  });
dataDrop.addEventListener('drop', (event) => importUserDataFile(event.dataTransfer.files[0]));
let dataImportBusy = false;
async function importUserDataFile(file) {
  if (!file || dataImportBusy) return;
  dataImportBusy = true;
  $('choose-user-data-file').disabled = true;
  try {
    if (file.size > 128 * 1024 * 1024) throw Error('Backup must be smaller than 128 MB');
    $('user-data-import-message').textContent = 'Checking backup…';
    const data = JSON.parse(await file.text()),
      summary = validateUserData(data);
    if (data.album) await validateAlbumBackup(data.album);
    $('user-data-import-message').textContent = '';
    const albumSummary = data.album
      ? ` and ${data.album.entries.length} album recordings${data.album.groups?.length ? ` and ${data.album.groups.length} saved averages` : ''}`
      : '';
    if (
      !(await confirmPaused(
        `Restore ${file.name}? This replaces this device’s FTO data with ${summary.puzzles} puzzles and ${summary.times} saved times${albumSummary}, including all settings, methods and recordings.`,
        'Restore backup',
        'Restore user data?',
      ))
    )
      return;
    const before = await exportCompleteData();
    const previousAlbum = data.album ? await album.export() : null;
    await persistence.preserveImportBackup(before, previousAlbum);
    let previousRoot;
    storageCleared = true;
    try {
      if (data.album) await album.restoreValidated(data.album);
      previousRoot = await persistence.restore(
        recoverLegacy(data.entries[storageKey]),
        data.recovery ?? [],
        before.entries,
      );
      restoreUserData(localStorage, data);
      localStorage.removeItem(storageKey);
    } catch (error) {
      try {
        if (previousRoot) await persistence.rollbackRestore(previousRoot);
        if (previousAlbum) await album.restoreValidated(previousAlbum);
        restoreUserData(localStorage, before);
        if (persistence.available) localStorage.removeItem(storageKey);
      } finally {
        storageCleared = false;
      }
      throw error;
    }
    location.reload();
  } catch (error) {
    $('user-data-import-message').textContent = error.message;
  } finally {
    dataImportBusy = false;
    $('import-user-data').value = '';
    $('choose-user-data-file').disabled = false;
  }
}
for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel'])
  renderer.domElement.addEventListener(
    type,
    (event) => {
      if (type === 'pointermove' && !event.buttons) return;
      if (replayActive) return;
      const box = renderer.domElement.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const samples = type === 'pointermove' ? event.getCoalescedEvents?.() : null;
      for (const sample of samples?.length ? samples : [event])
        recorder.event(
          'pointer',
          {
            edge: type,
            x: (sample.clientX - box.left) / box.width,
            y: (sample.clientY - box.top) / box.height,
            button: event.button ?? 0,
            pointerId: event.pointerId ?? 0,
            pointerType: event.pointerType || 'mouse',
            deltaY: event.deltaY ?? 0,
          },
          sample.timeStamp - event.timeStamp,
        );
    },
    { capture: true, passive: true },
  );
persistence.bind(size, { times: session.times, last: recorder.last, pb: recorder.pb });
initialized = true;
resizeViewport();
resumeSession();
if (startupInspection !== null)
  startScramble({ skipConfirmation: true, animate: false, excludedState: startupInspection });
else pump();
draw();
prepareFtoScramble();
for (const saved of Object.values(solves)) {
  const pb = saved.recordings?.pbIsLast ? saved.recordings.last : saved.recordings?.pb;
  if (pb) archivePB(pb, pb.completedAt ?? saved.timer?.bestAt);
}
initNetwork();
recordingUI.openSharedLink();
window.addEventListener('hashchange', () => {
  if (recordingPayload() || /^(#short=|#rank=)/.test(location.hash)) recordingUI.openSharedLink();
  else {
    recordingUI.cancelSharedLink();
    homeReplay.stop();
  }
});
let lastTimerSave = performance.now();
setInterval(() => {
  if (session.status === 'running') {
    renderTimer();
    if (performance.now() - lastTimerSave >= 1000) {
      save();
      lastTimerSave = performance.now();
    }
  }
}, 50);
