import { test } from 'node:test';
import assert from 'node:assert/strict';
import { equipBlade, journeyContent, practiceContent } from '../js/content.js';
import { mergeCloudDocs, Session, verifyReplay } from '../js/session.js';

test('a checkpoint preserves the earned blade and replay commands after Continue', () => {
  const content = equipBlade(journeyContent('journey-2'), 'reed');
  const round = new Session(content);
  round.tick(round.hint().ticksAway);
  assert.equal(round.throw().applied, true);
  const resumed = Session.restore(content, round.snapshotJson());
  assert.equal(resumed.content.blade.id, 'reed');
  assert.equal(resumed.sessionId, round.sessionId);
  assert.equal(resumed.commands.length, 1);
  for (let i = 0; i < 30 && resumed.state.status === 'active'; i++) {
    const step = resumed.hint();
    assert.ok(step);
    resumed.tick(Math.max(1, step.ticksAway));
    assert.equal(resumed.throw().applied, true);
  }
  assert.notEqual(resumed.state.status, 'active');
  assert.equal(verifyReplay(resumed.replayEnvelope()).ok, true);
});

test('a replay reaches a timed contract outcome even when no throw ends it', () => {
  const round = new Session({ ...practiceContent('easy', 'deadline'), timeLimitTicks: 90 });
  round.tick(90);
  assert.equal(round.report().reason, 'time-expired');
  assert.equal(verifyReplay(round.replayEnvelope()).ok, true);
});

test('cloud merge retains earned boss blades and best completed contracts', () => {
  const local = { progression: { bossClears: { 'cinder-guard': true }, contractsDone: { weekly: 400 } } };
  const remote = { progression: { bossClears: { 'brass-keeper': true }, contractsDone: { weekly: 650, 'skill-steady': 700 } } };
  const result = mergeCloudDocs(local, remote).progression;
  assert.deepEqual(result.bossClears, { 'cinder-guard': true, 'brass-keeper': true });
  assert.deepEqual(result.contractsDone, { weekly: 650, 'skill-steady': 700 });
});
