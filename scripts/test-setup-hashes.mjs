// Regression guard for the calibrated default setup: 60 s bench-step 120 Hz hashes must match both
// without calling applySetup and with explicit 0/0 on every car.
import { build } from 'vite';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const output = await mkdtemp(join(tmpdir(), 'f1-setup-hash-'));
try {
  await build({ configFile: false, logLevel: 'silent', build: { outDir: output, emptyOutDir: true, minify: false,
    lib: { entry: { population: resolve('src/ai/Population.ts'), presets: resolve('src/track/Presets.ts') }, formats: ['es'], fileName: (_, name) => name + '.mjs' } } });
  const { Population } = await import(pathToFileURL(join(output, 'population.mjs')));
  const { Presets } = await import(pathToFileURL(join(output, 'presets.mjs')));
  const seeds = [145, 456, 789];
  const expected = ['79ea828d4751ffdd', '957ef132e556e0e6', 'a00c5e2b23b3fbd2'];
  const run = applyDefault => seeds.map(seed => {
    let state = seed;
    Math.random = () => { state = (Math.imul(1664525, state) + 1013904223) >>> 0; return state / 4294967296; };
    const track = Presets.createGrandPrixTrack(14);
    const population = new Population(Population.MAX_CARS, track);
    if (applyDefault) for (const car of population.cars) car.applySetup({ frontWing: 0, rearWing: 0 });
    for (let step = 0; step < 60 * 120; step++) population.update(1 / 120, track);
    const hash = createHash('sha256');
    for (const car of population.cars) hash.update(`${car.pos.x},${car.pos.y},${car.heading},${car.speed},${car.bestLapTime},${car.fitness},${car.currentCheckpointIdx};`);
    return hash.digest('hex').slice(0, 16);
  });
  const implicit = run(false), explicit = run(true);
  assert.deepEqual(implicit, expected, 'baseline bench-step 60 hashes changed');
  assert.deepEqual(explicit, expected, 'explicit default setup changed bench-step 60 hashes');
  console.log(`Setup hashes passed (bench-step 60 s at 120 Hz, seeds ${seeds.join(', ')}): ${expected.join(', ')}`);
} finally {
  await rm(output, { recursive: true, force: true });
}
