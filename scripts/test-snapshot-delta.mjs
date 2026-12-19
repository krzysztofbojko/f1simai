// Slow worker snapshot fields are sent only on change and remain complete on the page.
import { build } from 'vite';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = await mkdtemp(join(tmpdir(), 'f1-snapshot-delta-'));
try {
  await build({ configFile: false, logLevel: 'silent', build: { outDir: dir, emptyOutDir: true,
    lib: { entry: {
      'snapshot-delta': resolve('src/workers/SnapshotDelta.ts'),
      'snapshot-sync': resolve('src/ui/SnapshotSync.ts')
    }, formats: ['es'], fileName: (_, name) => name + '.mjs' } } });
  const { SlowFieldSender, SlowFieldCache } = await import(pathToFileURL(join(dir, 'snapshot-delta.mjs')));
  const { SnapshotSync } = await import(pathToFileURL(join(dir, 'snapshot-sync.mjs')));
  const sender = new SlowFieldSender();
  const cache = new SlowFieldCache();
  const source = {
    bestRacingLine: [{ x: 1, y: 2 }],
    leaderCheckpointSpeeds: [42],
    learningHistory: [{ time: 1, bestLap: 90, avgLap: 92, teamColor: '#f00' }],
    timingGates: [{ distanceAlongTrack: 10, label: 'S1' }]
  };

  const first = sender.changed(source);
  assert.deepEqual(Object.keys(first).sort(), ['bestRacingLine', 'leaderCheckpointSpeeds', 'learningHistory', 'timingGates']);
  const firstComplete = cache.complete({ simTime: 1, ...first });
  assert.deepEqual(firstComplete.bestRacingLine, source.bestRacingLine);
  assert.notStrictEqual(firstComplete.bestRacingLine, source.bestRacingLine, 'wire arrays are copied');

  const unchanged = sender.changed(source);
  assert.deepEqual(unchanged, {}, 'unchanged arrays are omitted');
  const secondComplete = cache.complete({ simTime: 2, ...unchanged });
  for (const field of Object.keys(source)) {
    assert.strictEqual(secondComplete[field], firstComplete[field], `${field} retains identity while unchanged`);
  }

  // Appending below the cap changes the length and must send the new history.
  source.learningHistory.push({ time: 2, bestLap: 89, avgLap: 91, teamColor: '#f00' });
  const growingDelta = sender.changed(source);
  assert.ok(growingDelta.learningHistory, 'history append below the cap is sent');
  const growingComplete = cache.complete({ simTime: 3, ...growingDelta });
  assert.deepEqual(growingComplete.learningHistory, source.learningHistory);

  // At the 50 point cap, real push + shift keeps the same array and length; last element changes.
  source.learningHistory = Array.from({ length: 50 }, (_, i) => ({ time: i, bestLap: 90, avgLap: 92, teamColor: '#f00' }));
  sender.changed(source);
  source.learningHistory.push({ time: 50, bestLap: 89, avgLap: 91, teamColor: '#f00' });
  source.learningHistory.shift();
  const historyDelta = sender.changed(source);
  assert.ok(historyDelta.learningHistory, 'rolling history is sent when full length stays constant');
  const thirdComplete = cache.complete({ simTime: 4, ...historyDelta });
  assert.equal(thirdComplete.learningHistory.length, 50);
  assert.deepEqual(thirdComplete.learningHistory, source.learningHistory, 'rolling history values reach the page');
  assert.strictEqual(thirdComplete.bestRacingLine, secondComplete.bestRacingLine);

  // Replacing a populated array with an empty array after reset must transmit the reset.
  const reset = {
    bestRacingLine: [], leaderCheckpointSpeeds: [], learningHistory: [], timingGates: []
  };
  const resetDelta = sender.changed(reset);
  assert.deepEqual(Object.keys(resetDelta).sort(), Object.keys(reset).sort());
  const resetComplete = cache.complete({ simTime: 5, ...resetDelta });
  for (const field of Object.keys(reset)) assert.deepEqual(resetComplete[field], [], `${field} reset reaches page`);

  // New track/line data is transmitted after reset and replaces the cached references.
  const nextTrack = { ...source, timingGates: [{ distanceAlongTrack: 20, label: 'S2' }] };
  const nextDelta = sender.changed(nextTrack);
  assert.ok(nextDelta.timingGates, 'new track gates are transmitted');
  const nextComplete = cache.complete({ simTime: 6, ...nextDelta });
  assert.deepEqual(nextComplete.timingGates, nextTrack.timingGates);

  // SnapshotSync keeps its display copy while both source and displayed arrays are unchanged.
  globalThis.document = { getElementById: () => null, activeElement: null };
  const sync = new SnapshotSync();
  const makeTarget = () => ({ population: {
    cars: [], teamRecords: [], bestRacingLine: [], leaderCheckpointSpeeds: [], learningHistory: [], currentLeader: null
  }, track: { timingGates: [] }, playerCar: null, selectedCar: null, motion: { push: () => {} } });
  const syncTarget = makeTarget();
  const syncSnapshot = { ...nextComplete, timingGates: [], cars: [], teamStandings: [], raceStandings: [], simTime: 7, raceState: 'IDLE', raceTotalLaps: 50, raceCurrentLap: 1, raceStartLights: 0, raceWinner: null, raceChequered: false };
  sync.apply(syncSnapshot, syncTarget);
  const shownLine = syncTarget.population.bestRacingLine;
  assert.notStrictEqual(shownLine, syncSnapshot.bestRacingLine, 'SnapshotSync makes a display copy');
  sync.apply(syncSnapshot, syncTarget);
  assert.strictEqual(syncTarget.population.bestRacingLine, shownLine, 'unchanged display array keeps identity');

  // A new display Population and a page-side-cleared array must each receive a fresh copy.
  const replacementTarget = makeTarget();
  replacementTarget.population.bestRacingLine = [];
  sync.apply(syncSnapshot, replacementTarget);
  assert.deepEqual(replacementTarget.population.bestRacingLine, syncSnapshot.bestRacingLine);
  assert.notStrictEqual(replacementTarget.population.bestRacingLine, shownLine, 'new Population gets its own copy');
  replacementTarget.population.bestRacingLine = [];
  sync.apply(syncSnapshot, replacementTarget);
  assert.deepEqual(replacementTarget.population.bestRacingLine, syncSnapshot.bestRacingLine, 'cleared page array is restored');
  console.log('Snapshot delta/sync regressions passed (initial, unchanged, push/shift history, reset, new track, display copy).');
} finally {
  await rm(dir, { recursive: true, force: true });
}
