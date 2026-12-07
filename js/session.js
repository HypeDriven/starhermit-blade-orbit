/**
 * Blade Orbit — session module.
 * Owns command issuance, snapshots, undo (practice), replay envelopes,
 * and local persistence. No module except this one touches rules state.
 */

import {
  createGame, applyCommand, advanceTick, serialize, deserialize,
  hashState, scoreReport, findBestThrowTick, previewThrow, RULES_VERSION,
} from './rules.js';

export const REPLAY_SCHEMA = 1;

const LS_KEYS = {
  settings: 'blade-orbit:settings',
  progression: 'blade-orbit:progression',
  scores: 'blade-orbit:scores',
  achievements: 'blade-orbit:achievements',
  snapshot: 'blade-orbit:snapshot',
  replay: (id) => `blade-orbit:replay:${id}`,
};

// ---------------------------------------------------------------------------
// Session controller
// ---------------------------------------------------------------------------

export class Session {
  constructor(content, { allowUndo = false } = {}) {
    this.content = content;
    this.state = createGame(content);
    this.allowUndo = allowUndo;
    this.commandSeq = 0;
    this.commands = []; // ordered command log (replay)
    this.snapshots = []; // undo stack (state before each command)
    this.hashes = [{ tick: 0, hash: hashState(this.state) }];
    this.sessionId = makeSessionId();
    this.startedAt = Date.now();
  }

  /** Issue a validated command. Returns {applied, events, error}. */
  throw() {
    const cmd = { id: `${this.sessionId}:${++this.commandSeq}`, type: 'throw', tick: this.state.tick };
    const before = this.allowUndo ? serialize(this.state) : null;
    const { state, events, error } = applyCommand(this.state, cmd);
    if (error) {
      // Rejected commands leave no undo step and no log entry, so an undo after a
      // rejection can never pop a *previous* legitimate command off the replay log.
      this.commandSeq -= 1;
      this.state = { ...this.state, invalidCount: this.state.invalidCount + 1 };
      return { applied: false, events: [], error };
    }
    if (before !== null) this.snapshots.push(before);
    this.state = state;
    this.commands.push(cmd);
    if (this.state.tick % 120 === 0 || this.state.status !== 'active') {
      this.hashes.push({ tick: this.state.tick, hash: hashState(this.state) });
    }
    return { applied: true, events, error: null };
  }

  /** Advance the simulation clock by whole ticks. */
  tick(n = 1) {
    const before = this.state.status;
    this.state = advanceTick(this.state, n);
    if (before === 'active' && this.state.status !== 'active') {
      this.hashes.push({ tick: this.state.tick, hash: hashState(this.state) });
      return this.state.events;
    }
    return [];
  }

  /** Practice-only undo: restores the state before the last command. */
  undo() {
    if (!this.allowUndo || this.snapshots.length === 0) return { ok: false, error: 'undo-unavailable' };
    const { state, error } = deserialize(this.snapshots.pop());
    if (error || !state) return { ok: false, error: 'undo-corrupt' };
    this.state = state;
    this.commands.pop();
    this.commandSeq -= 1;
    this.hashes.push({ tick: state.tick, hash: hashState(state) });
    return { ok: true };
  }

  hint() {
    if (this.state.status !== 'active') return null;
    return findBestThrowTick(this.state);
  }

  previewNow() {
    return previewThrow(this.state, this.state.tick);
  }

  report() {
    return { ...scoreReport(this.state), sessionId: this.sessionId };
  }

  /** Replay envelope: schema, versions, seed, initial hash, commands, periodic hashes, result. */
  replayEnvelope() {
    return {
      schema: REPLAY_SCHEMA,
      rulesVersion: RULES_VERSION,
      content: this.content,
      seed: this.content.seed,
      initialHash: this.hashes[0].hash,
      timestampOffset: Date.now() - this.startedAt,
      commands: this.commands,
      hashes: this.hashes,
      result: this.report(),
    };
  }

  snapshotJson() {
    return JSON.stringify({
      checkpoint: 2, state: this.state, commands: this.commands, snapshots: this.snapshots,
      hashes: this.hashes, commandSeq: this.commandSeq, sessionId: this.sessionId, startedAt: this.startedAt,
    });
  }

  static restore(content, snapshotJson) {
    let snapshot;
    try { snapshot = JSON.parse(snapshotJson); } catch { return null; }
    const checkpoint = snapshot?.checkpoint === 2 ? snapshot : null;
    const { state, error } = deserialize(checkpoint ? JSON.stringify(checkpoint.state) : snapshotJson);
    if (error || !state || state.contentId !== content.id) return null;
    const allowUndo = content.kind === 'practice' || content.kind === 'tutorial';
    const s = new Session(content, { allowUndo });
    s.state = state;
    if (checkpoint && Array.isArray(checkpoint.commands) && Array.isArray(checkpoint.snapshots) &&
        Array.isArray(checkpoint.hashes) && checkpoint.hashes.length &&
        Number.isSafeInteger(checkpoint.commandSeq) && typeof checkpoint.sessionId === 'string') {
      s.commands = checkpoint.commands;
      s.snapshots = checkpoint.snapshots;
      s.hashes = checkpoint.hashes;
      s.commandSeq = checkpoint.commandSeq;
      s.sessionId = checkpoint.sessionId;
      if (Number.isFinite(checkpoint.startedAt)) s.startedAt = checkpoint.startedAt;
    }
    return s;
  }
}

export function makeSessionId() {
  return 's' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
}

/**
 * Deterministic replay verification: re-run the envelope and confirm every
 * recorded hash plus the terminal result. Returns {ok, mismatches[]}.
 */
export function verifyReplay(envelope) {
  const mismatches = [];
  if (!envelope || envelope.schema !== REPLAY_SCHEMA) {
    return { ok: false, mismatches: ['bad-schema'] };
  }
  let state = createGame(envelope.content);
  if (hashState(state) !== envelope.initialHash) mismatches.push('initial-hash');
  for (const cmd of envelope.commands || []) {
    // re-create the authoritative clock position the command was issued at
    if (Number.isInteger(cmd.tick) && cmd.tick > state.tick) {
      state = advanceTick(state, cmd.tick - state.tick);
    }
    const { state: next, error } = applyCommand(state, cmd);
    if (error) mismatches.push(`command-${cmd.id}:${error}`);
    state = next;
  }
  if (Number.isSafeInteger(envelope.result?.ticks) && envelope.result.ticks > state.tick && state.timeLimitTicks > 0) {
    state = advanceTick(state, Math.min(envelope.result.ticks, state.timeLimitTicks) - state.tick);
  }
  const finalHash = hashState(state);
  const lastRecorded = (envelope.hashes || []).at(-1);
  if (lastRecorded && lastRecorded.hash !== finalHash) mismatches.push('final-hash');
  const report = scoreReport(state);
  if (envelope.result && report.total !== envelope.result.total) mismatches.push('score');
  if (envelope.result && report.ticks !== envelope.result.ticks) mismatches.push('ticks');
  return { ok: mismatches.length === 0, mismatches, report };
}

// ---------------------------------------------------------------------------
// Local persistence (per-game settings, progression, scores, achievements)
// ---------------------------------------------------------------------------

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* storage full or blocked — non-fatal */ }
  if (typeof store.onPersist === 'function') {
    try { store.onPersist(key); } catch { /* hooks never break persistence */ }
  }
}

const maxMap = (a = {}, b = {}) => {
  const out = { ...(a || {}) };
  for (const [k, v] of Object.entries(b || {})) out[k] = typeof v === 'number' && typeof out[k] === 'number' ? Math.max(out[k], v) : (out[k] ?? v);
  return out;
};

/** Merge two cloud progress documents field by field, keeping the better value. */
export function mergeCloudDocs(local, remote) {
  const lp = (local && local.progression) || {};
  const rp = (remote && remote.progression) || {};
  const progression = { ...rp, ...lp };
  for (const k of ['journeyUnlocked', 'masteryXp', 'totalThrows', 'totalEmbeds', 'sessionsPlayed']) {
    if (lp[k] != null || rp[k] != null) progression[k] = Math.max(Number(lp[k]) || 0, Number(rp[k]) || 0);
  }
  progression.journeyStars = maxMap(lp.journeyStars, rp.journeyStars);
  progression.dailyDone = maxMap(lp.dailyDone, rp.dailyDone);
  progression.tutorialsDone = { ...(rp.tutorialsDone || {}), ...(lp.tutorialsDone || {}) };
  if (lp.bossClears || rp.bossClears) progression.bossClears = Object.fromEntries(
    [...Object.entries(rp.bossClears || {}), ...Object.entries(lp.bossClears || {})].filter(([, cleared]) => cleared === true));
  if (lp.contractsDone || rp.contractsDone) progression.contractsDone = maxMap(lp.contractsDone, rp.contractsDone);
  progression.cosmetics = [...new Set([...(lp.cosmetics || []), ...(rp.cosmetics || [])])];
  const scores = { ...((remote && remote.scores) || {}) };
  for (const [id, e] of Object.entries((local && local.scores) || {})) {
    if (!scores[id] || (e && e.total > scores[id].total)) scores[id] = e;
  }
  const achievements = { ...((remote && remote.achievements) || {}) };
  for (const [k, ts] of Object.entries((local && local.achievements) || {})) {
    achievements[k] = achievements[k] ? Math.min(achievements[k], ts) : ts;
  }
  return { v: 1, progression, scores, achievements };
}

// Keys that make up the cloud-saved progress document.
const CLOUD_KEYS = ['progression', 'scores', 'achievements'];

export const store = {
  /** Optional hook (main.js): called with the localStorage key after each write. */
  onPersist: null,
  isCloudKey(key) { return CLOUD_KEYS.some((k) => LS_KEYS[k] === key); },
  isSettingsKey(key) { return key === LS_KEYS.settings; },
  /** The persistent progress document mirrored to the StarHermit cloud save. */
  exportCloud() {
    const doc = { v: 1 };
    for (const k of CLOUD_KEYS) doc[k] = load(LS_KEYS[k], null);
    return doc;
  },
  /** Adopt a cloud document (remote wins); returns true when applied. */
  importCloud(doc) {
    if (!doc || doc.v !== 1) return false;
    for (const k of CLOUD_KEYS) {
      if (doc[k] && typeof doc[k] === 'object') {
        try { localStorage.setItem(LS_KEYS[k], JSON.stringify(doc[k])); } catch { /* non-fatal */ }
      }
    }
    return true;
  },

  /**
   * Save conflict: fold another device's cloud document into local progress,
   * keeping the better value of every field (furthest unlock, most stars, best
   * score per stage, every achievement and finished lesson), then the caller
   * saves the merged document again.
   */
  mergeCloud(remote) {
    if (!remote || remote.v !== 1) return false;
    const merged = mergeCloudDocs(this.exportCloud(), remote);
    for (const k of CLOUD_KEYS) {
      try { localStorage.setItem(LS_KEYS[k], JSON.stringify(merged[k])); } catch { /* non-fatal */ }
    }
    return true;
  },

  getSettings() {
    return {
      music: 0.7, effects: 0.9, ambience: 0.5, voice: 0.8,
      quality: 'auto', reducedMotion: false, highContrast: false,
      palette: 'default', textScale: 1, leftHanded: false,
      holdToAim: false, timingAssist: false, haptics: true,
      captions: true, camera: 'default',
      ...load(LS_KEYS.settings, {}),
    };
  },
  saveSettings(s) { save(LS_KEYS.settings, s); },

  getProgression() {
    return {
      journeyUnlocked: 1, journeyStars: {}, tutorialsDone: {},
      masteryXp: 0, totalThrows: 0, totalEmbeds: 0, sessionsPlayed: 0,
      dailyDone: {}, bossClears: {}, contractsDone: {}, cosmetics: ['ember-oak'],
      ...load(LS_KEYS.progression, {}),
    };
  },
  saveProgression(p) { save(LS_KEYS.progression, p); },

  getScores() { return load(LS_KEYS.scores, {}); },
  recordScore(contentId, entry) {
    const scores = load(LS_KEYS.scores, {});
    const prev = scores[contentId];
    if (!prev || entry.total > prev.total) {
      scores[contentId] = entry;
      save(LS_KEYS.scores, scores);
      return true; // new best
    }
    return false;
  },

  getAchievements() { return load(LS_KEYS.achievements, {}); },
  unlockAchievement(key) {
    const a = load(LS_KEYS.achievements, {});
    if (a[key]) return false; // idempotent
    a[key] = Date.now();
    save(LS_KEYS.achievements, a);
    return true;
  },

  saveSnapshot(contentId, json, content) { save(LS_KEYS.snapshot, { contentId, json, content }); },
  loadSnapshot() { return load(LS_KEYS.snapshot, null); },
  clearSnapshot() { save(LS_KEYS.snapshot, null); },

  saveReplay(id, envelope) { save(LS_KEYS.replay(id), envelope); },
  loadReplay(id) { return load(LS_KEYS.replay(id), null); },
};

// ---------------------------------------------------------------------------
// Achievements — stable lowercase ids, idempotent unlocks
// ---------------------------------------------------------------------------

export const ACHIEVEMENTS = [
  { key: 'first_clear', name: 'First Blood of Oak', description: 'Complete your first stage.' },
  { key: 'tutorial_master', name: 'Quick Study', description: 'Finish all four lessons.' },
  { key: 'combo_five', name: 'Five in Flight', description: 'Land a 5-throw combo streak.' },
  { key: 'streak_seven', name: 'Hearth Regular', description: 'Play on 7 different days.' },
  { key: 'mastery_tier5', name: 'Grand Mastery', description: 'Clear a Tier-5 mastery stage.' },
  { key: 'journey_done', name: 'Wheel Conqueror', description: 'Complete all 40 journey stages.' },
  { key: 'throws_1000', name: 'Thousand Throws', description: 'Throw 1000 blades in total.' },
  { key: 'flawless_win', name: 'Untouched', description: 'Win a stage with zero misses.' },
];

export function evaluateAchievements(session, progression) {
  const unlocked = [];
  const got = (key, cond) => {
    if (cond && store.unlockAchievement(key)) unlocked.push(key);
  };
  const report = session.report();
  got('first_clear', report.won);
  got('combo_five', session.state.bestCombo >= 5);
  got('flawless_win', report.won && report.misses === 0);
  got('tutorial_master', TUTORIAL_KEYS.every((k) => progression.tutorialsDone[k]));
  got('mastery_tier5', report.won && session.content.mastery && session.content.tier === 5);
  got('journey_done', progression.journeyUnlocked > 40);
  got('throws_1000', progression.totalThrows >= 1000);
  got('streak_seven', Object.keys(progression.dailyDone).length >= 7);
  return unlocked;
}

const TUTORIAL_KEYS = ['tut-throw', 'tut-spacing', 'tut-markers', 'tut-mastery'];
