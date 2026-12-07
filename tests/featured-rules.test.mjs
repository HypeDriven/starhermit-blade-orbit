import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceTick, applyCommand, armorWorldAngle, createGame, findBestThrowTick,
  hashState, previewThrow, scoreReport, totalScore,
} from '../js/rules.js';

const wheel = {
  id: 'rules-fixture', version: 1, kind: 'practice', seed: 'rules-fixture',
  goal: 2, missesAllowed: 3, preplaced: [],
  rotation: { startAngle: 0, baseSpeed: 0.025 },
  par: { score: 0, ticks: 0 },
};

function hit(state) {
  return applyCommand(state, { type: 'throw', id: 'fixture-' + state.commandCount, tick: state.tick });
}

test('a staged finish splits exactly once on the last successful throw', () => {
  const first = hit(createGame({ ...wheel, split: true }));
  assert.deepEqual(first.events.map((event) => event.type), ['embed']);
  const last = hit(advanceTick(first.state, 60));
  assert.equal(last.state.status, 'won');
  assert.deepEqual(last.events.map((event) => event.type), ['embed', 'split', 'win']);
  assert.equal(last.events[1].angle, last.events[0].angle);
  assert.deepEqual(hit(last.state).events, []);
  assert.deepEqual(hit(createGame({ ...wheel, goal: 1 })).events.map((event) => event.type), ['embed', 'win']);
});

test('rim fruit pays once on a clean hit and remains behind a blocker', () => {
  const staged = { ...wheel, fruits: [{ deg: 0, bonus: 83 }] };
  const before = createGame(staged);
  const oldHash = hashState(before);
  const { state, events } = hit(before);
  assert.equal(hashState(before), oldHash);
  assert.equal(state.fruits.length, 0);
  assert.equal(scoreReport(state).components.fruit, 83);
  assert.equal(totalScore(state), 283);
  assert.equal(events[1].type, 'fruit');
  const repeated = hit(state);
  assert.equal(repeated.state.score.fruit, 83);
  assert.equal(repeated.events.some((event) => event.type === 'fruit'), false);
  const spike = hit(createGame({ ...staged, preplaced: [{ deg: 0, type: 'spike' }] }));
  assert.equal(spike.events[0].blockedBy, 'hit-spike');
  assert.equal(spike.state.score.missPenalty, -100);
  assert.equal(spike.state.fruits.length, 1);
  assert.equal(spike.state.fruitHits, 0);
});

test('secondary armor moves at its authored phase and takes precedence as the binding hazard', () => {
  const state = createGame({
    ...wheel,
    rotation: { startAngle: 0, baseSpeed: 0.02 },
    armor: [{ deg: 0, phase: 90, ratio: -1, halfWidth: 0.16 }],
  });
  assert.equal(previewThrow(state, 0).outcome, 'embed');
  assert.equal(previewThrow(state, 78).outcome, 'hit-armor');
  assert.ok(Math.abs(armorWorldAngle(state, state.armor[0], 78)) < 0.02);
  const blocked = hit(advanceTick(state, 78));
  assert.equal(blocked.events[0].blocker.type, 'armor');
  assert.equal(blocked.state.misses, 1);
});

test('blade profiles affect clearance, embedded width and perfect timing', () => {
  const setup = { ...wheel, preplaced: [{ deg: 10, type: 'blade' }] };
  const light = { id: 'low-mass', halfWidth: 0.05, precisionScale: 0.8 };
  const heavy = { id: 'high-mass', halfWidth: 0.12, precisionScale: 1.2 };
  assert.equal(previewThrow(createGame({ ...setup, blade: light }), 0).outcome, 'embed');
  assert.equal(previewThrow(createGame({ ...setup, blade: heavy }), 0).outcome, 'hit-blade');
  assert.equal(previewThrow(advanceTick(hit(createGame({ ...wheel, blade: light })).state, 5), 5).outcome, 'embed');
  const precision = { ...wheel, preplaced: [{ deg: 35, type: 'blade' }] };
  assert.equal(hit(createGame({ ...precision, blade: light })).state.perfectHits, 1);
  assert.equal(hit(createGame({ ...precision, blade: heavy })).state.perfectHits, 0);
});

test('a fruit contract prioritizes remaining fruit and requires consecutive throws', () => {
  const initial = createGame({
    ...wheel, goal: 2, fruits: [{ deg: 180 }, { deg: 90 }, { deg: 270 }],
    contract: { fruitStreak: 2, maxThrows: 4 },
  });
  const advice = findBestThrowTick(initial);
  assert.ok(previewThrow(initial, advice.tick).fruits.length > 0);
  const one = hit(advanceTick(initial, advice.tick)).state;
  assert.equal(one.fruitStreak, 1);
  const two = hit(one).state;
  assert.equal(two.fruitStreak, 0);
  assert.equal(two.bestFruitStreak, 1);
  assert.equal(two.status, 'active');
  const next = findBestThrowTick(two);
  const three = hit(advanceTick(two, next.tick - two.tick)).state;
  const last = findBestThrowTick(three);
  const four = hit(advanceTick(three, last.tick - three.tick)).state;
  assert.equal(four.bestFruitStreak, 2);
  assert.equal(four.status, 'won');
});

test('a contract can outlast the minimum embeds, run out of throws or lose on a single miss', () => {
  const skill = { ...wheel, goal: 1, contract: { perfect: 2, maxThrows: 2 } };
  const first = hit(createGame(skill)).state;
  assert.equal(first.status, 'active');
  const complete = hit(advanceTick(first, 60)).state;
  assert.equal(complete.perfectHits, 2);
  assert.equal(complete.status, 'won');
  const exhausted = hit(createGame({ ...skill, contract: { perfect: 2, maxThrows: 1 } })).state;
  assert.equal(exhausted.terminalReason, 'contract-exhausted');
  const flawless = createGame({ ...wheel, contract: { flawless: true }, preplaced: [{ deg: 0, type: 'blade' }] });
  assert.equal(hit(flawless).state.status, 'lost');
});

test('precision contract advice takes an immediately perfect throw in a short time window', () => {
  const config = { ...wheel, timeLimitTicks: 15, preplaced: [{ deg: 45, type: 'blade' }] };
  const classic = createGame(config);
  assert.ok(findBestThrowTick(classic).ticksAway > 0);
  const timed = createGame({ ...config, contract: { perfect: 1 } });
  const hint = findBestThrowTick(timed);
  assert.equal(hint.tick, timed.tick);
  assert.equal(hit(timed).state.perfectHits, 1);
});
