import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BLADES, BOSSES, JOURNEY, SKILL_CONTRACTS, bladeById, bladeUnlocked, dailyContent,
  equipBlade, generateStage, journeyContent, practiceContent, validateContent, weeklyContent,
} from '../js/content.js';
import { SIM_FPS, advanceTick, applyCommand, createGame, findBestThrowTick } from '../js/rules.js';

test('boss wheels appear every fifth stage and grant distinct timing profiles', () => {
  assert.deepEqual(JOURNEY.filter((stage) => stage.boss).map((stage) => stage.id),
    [5, 10, 15, 20, 25, 30, 35, 40].map((n) => `journey-${n}`));
  assert.deepEqual(JOURNEY.filter((stage) => stage.boss).map((stage) => stage.boss.id), BOSSES.map((boss) => boss.id));
  assert.equal(new Set(BOSSES.map((boss) => boss.reward)).size, BOSSES.length);
  assert.equal(new Set(BOSSES.map((boss) => {
    const blade = bladeById(boss.reward);
    return `${blade.halfWidth}/${blade.precisionScale}`;
  })).size, BOSSES.length);
  for (const boss of BOSSES) {
    assert.equal(bladeUnlocked(boss.reward, { masteryXp: 1000, journeyStars: { 'journey-5': 3 } }), false);
    assert.equal(bladeUnlocked(boss.reward, { bossClears: { [boss.id]: true } }), true);
  }
  assert.equal(bladeUnlocked('reed', { journeyStars: { 'journey-1': 1 } }), true);
  assert.equal(bladeUnlocked('maul', { masteryXp: 120 }), true);
});

test('old stages reconstruct without new hazards or altered generation', () => {
  const legacy = journeyContent('journey-5', 1);
  const original = generateStage('journey-t1-s4', 1, 4);
  assert.deepEqual(legacy, {
    ...original, id: 'journey-5', name: 'First Throws 5', tier: 1, mastery: false,
  });
  assert.equal(legacy.version, 1);
  assert.ok(!legacy.split && !legacy.fruits && !legacy.armor);
  assert.equal(journeyContent('journey-5').version, 2);
  assert.equal(dailyContent(new Date('2026-12-02')).version, 1);
  assert.equal(practiceContent('easy', 'old-seed').version, 1);
});

test('equipping a blade affects practice and journey while shared contracts keep the same rules', () => {
  const original = practiceContent('easy', 'armory-test');
  const light = equipBlade(original, 'reed');
  const heavy = equipBlade(original, 'maul');
  assert.ok(light.blade.halfWidth < heavy.blade.halfWidth);
  assert.ok(light.blade.precisionScale > heavy.blade.precisionScale);
  assert.ok(light.split && heavy.split);
  assert.equal(original.blade, undefined);
  const weekly = weeklyContent('2026-12-02');
  assert.strictEqual(equipBlade(weekly, BLADES[1].id), weekly);
});

test('weekly contracts share a Monday UTC seed and rotate the objective', () => {
  const monday = weeklyContent('2026-11-30');
  assert.deepEqual(weeklyContent(new Date('2026-12-06T23:59:59Z')), monday);
  const next = weeklyContent(new Date('2026-12-07T00:00:00Z'));
  assert.equal(next.id, 'weekly-2026-12-07');
  assert.equal(monday.weekEndsAt, Date.parse('2026-12-07T00:00:00Z'));
  assert.deepEqual([monday, next].map((stage) => !!stage.contract.flawless).sort(), [false, true]);
  assert.equal([monday, next].find((stage) => stage.contract.fruitStreak).contract.fruitStreak, 3);
});

test('the boss range and timed skill and weekly contracts have reachable authored goals', () => {
  const contents = [
    ...JOURNEY.filter((stage) => stage.boss),
    ...SKILL_CONTRACTS.map((stage) => stage.build()),
    weeklyContent('2026-11-30'), weeklyContent('2026-12-07'),
  ];
  for (const content of contents) {
    assert.deepEqual(validateContent(content).errors, [], content.id);
    assert.equal(completeWithHints(content).status, 'won', content.id);
    if (content.kind === 'skill') {
      assert.equal(content.rotation.oscAmp, 0);
      assert.equal(content.rotation.triAmp, 0);
      assert.ok(content.timeLimitTicks <= SIM_FPS * 30);
    }
  }
});

function completeWithHints(content) {
  let state = createGame(content);
  while (state.status === 'active' && state.tick < SIM_FPS * 180) {
    const hint = findBestThrowTick(state);
    if (!hint || hint.clearance <= 0) { state = advanceTick(state, 60); continue; }
    state = advanceTick(state, Math.max(0, hint.tick - state.tick));
    if (state.status !== 'active') break;
    const step = applyCommand(state, { id: 'test-' + state.commandCount, type: 'throw', tick: state.tick });
    assert.equal(step.error, null, content.id);
    state = step.state;
  }
  return state;
}
