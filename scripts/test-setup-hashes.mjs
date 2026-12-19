// Regression guard for the calibrated default setup: 60 s bench-step 120 Hz hashes must match both
// without calling applySetup and with explicit 0/0 on every car.
// The two variants must agree on every system. The stored hashes are per system: Math.pow and `**` use
// the maths library of the system and may differ in the last bit, which the chaotic simulation amplifies.
// After an intended physics change update every system below (the failure prints the new hashes).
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
  const expectedBySystem = {
    'win32-x64': ['a46b3bd0f38614be', '23f99bc571533927', '5b3843ac42677745'],
    'linux-x64': ['c4d045b0033a405c', '04b632fde2cf68ac', '514d0fffc6c6ac60'],
  };
  const system = `${process.platform}-${process.arch}`, expected = expectedBySystem[system];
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
  assert.deepEqual(explicit, implicit, 'explicit default setup changed bench-step 60 hashes');
  if (expected) assert.deepEqual(implicit, expected, `baseline bench-step 60 hashes changed on ${system}: ${implicit.join(', ')}`);
  else console.log(`SKIPPED the comparison with stored hashes: none are known for ${system}. Only "no applySetup" = "explicit default" was checked.`);
  console.log(`Setup hashes passed on ${system} (bench-step 60 s at 120 Hz, seeds ${seeds.join(', ')}): ${implicit.join(', ')}`);
} finally {
  await rm(output, { recursive: true, force: true });
}
