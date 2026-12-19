// Step-rate scaling: everything the simulation counts in steps keeps its per-second rate when
// PHYSICS_HZ changes (worker compute profiles, the teacher's sample rate, online learning), and
// the whole car drives alike at 30, 60 and 120 steps per second.
// The production rate is not touched: each rate is a separate build of the sources in which a Vite
// plugin rewrites the PHYSICS_HZ declaration.
// Run: node scripts/test-physics-rate.mjs
import { build } from 'vite';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const RATES = [30, 60, 120, 240];
const outputs = [];

// The simulation draws from Math.random unless seeded: a fixed stream makes the run repeatable.
let randomState = 0;
const reseed = () => { randomState = 123456789; };
Math.random = () => { randomState = (Math.imul(1664525, randomState) + 1013904223) >>> 0; return randomState / 4294967296; };
reseed();

const pinHz = hz => ({
  name: 'pin-physics-hz',
  enforce: 'pre',
  transform(code, id) {
    if (!id.replace(/\\/g, '/').endsWith('/src/physics/SimConfig.ts')) return null;
    const patched = code.replace(/export const PHYSICS_HZ = \d+;/, `export const PHYSICS_HZ = ${hz};`);
    if (patched === code && !code.includes(`export const PHYSICS_HZ = ${hz};`)) throw new Error('PHYSICS_HZ declaration not found in SimConfig.ts');
    return patched;
  },
});

async function load(hz) {
  const output = await mkdtemp(join(tmpdir(), `f1-rate${hz}-`));
  outputs.push(output);
  await build({ configFile: false, logLevel: 'silent', plugins: [pinHz(hz)], build: {
    outDir: output, emptyOutDir: true, minify: false,
    lib: { entry: {
      config: resolve('src/physics/SimConfig.ts'), car: resolve('src/physics/Car.ts'), net: resolve('src/ai/NeuralNetwork.ts'),
      distill: resolve('src/ai/Distill.ts'), profiles: resolve('src/workers/ComputeProfiles.ts'), presets: resolve('src/track/Presets.ts'), weather: resolve('src/physics/Weather.ts'),
    }, formats: ['es'], fileName: (_, name) => name + '.mjs' },
  } });
  const get = async name => import(pathToFileURL(join(output, name + '.mjs')));
  const [config, car, net, distill, profiles, presets, weather] = await Promise.all(['config', 'car', 'net', 'distill', 'profiles', 'presets', 'weather'].map(get));
  return { hz, ...config, ...car, ...net, ...distill, ...profiles, ...presets, ...weather };
}

try {
  const builds = [];
  for (const hz of RATES) builds.push(await load(hz));

  // The build really runs at the rate asked for.
  for (const m of builds) assert.equal(m.PHYSICS_HZ, m.hz); // PHYSICS_HZ from the rewritten SimConfig
  for (const m of builds) assert.ok(Math.abs(m.PHYSICS_DT * m.PHYSICS_HZ - 1) < 1e-12);

  // stepsPer: whole steps, never below one; exact where the rate divides the step rate.
  for (const m of builds) {
    for (const rate of [2, 10, 20, 60]) {
      const steps = m.stepsPer(rate);
      assert.ok(Number.isInteger(steps) && steps >= 1, `stepsPer(${rate}) at ${m.hz} Hz is ${steps}`);
      if (m.hz % rate === 0) assert.equal(steps, m.hz / rate, `stepsPer(${rate}) at ${m.hz} Hz`);
    }
  }
  assert.equal(builds.find(m => m.hz === 120).stepsPer(60), 2);
  assert.equal(builds.find(m => m.hz === 60).stepsPer(60), 1);
  assert.equal(builds.find(m => m.hz === 30).stepsPer(60), 1, 'never less than one step');
  assert.equal(builds.find(m => m.hz === 120).stepsPer(20, 60), 3, 'the rate can be given explicitly');

  // Worker compute profiles: the simulated time one tick may run is what the profile was tuned for at 60 steps/s.
  const tunedSeconds = { eco: 0.25, balanced: 200 / 60, performance: 250 / 60, turbo: 5 };
  for (const m of builds) {
    for (const [name, seconds] of Object.entries(tunedSeconds)) {
      const preset = m.COMPUTE_PROFILE_PRESETS[name];
      assert.equal(preset.profile, name);
      assert.ok(Number.isInteger(preset.maxSubStepsBudget) && preset.maxSubStepsBudget >= 1, `${name} budget at ${m.hz} Hz`);
      assert.ok(Math.abs(preset.maxSubStepsBudget * m.PHYSICS_DT - seconds) <= 0.5 * m.PHYSICS_DT + 1e-9,
        `${name} tick budget ${preset.maxSubStepsBudget} steps at ${m.hz} Hz is not ${seconds.toFixed(3)} s`);
    }
    // A real-time multiple does not depend on the step rate: it is capped by the tick's simulated time.
    const turbo = m.resolveComputeProfile('turbo', { stepsPerTick: 1e6 });
    assert.equal(turbo.stepsPerTick, 300, `turbo speed cap at ${m.hz} Hz`);
    for (const name of ['eco', 'balanced', 'performance']) {
      const cap = m.resolveComputeProfile(name, { stepsPerTick: 1e6 }).stepsPerTick;
      assert.ok(Math.abs(cap - m.COMPUTE_PROFILE_PRESETS[name].maxSubStepsBudget * 60 / m.hz) <= 60 / m.hz, `${name} speed cap ${cap} at ${m.hz} Hz`);
    }
    assert.equal(m.resolveComputeProfile('turbo', { stepsPerTick: 0 }).stepsPerTick, 1);
    assert.equal(m.resolveComputeProfile('turbo', { stepsPerTick: 7.4 }).stepsPerTick, 7);
    assert.equal(m.resolveComputeProfile('turbo', { stepsPerTick: NaN }).stepsPerTick, 50, 'junk keeps the preset');
    assert.deepEqual([m.resolveComputeProfile('eco', { snapshotIntervalMs: 1 }).snapshotIntervalMs, m.resolveComputeProfile('eco', { snapshotIntervalMs: 1e9 }).snapshotIntervalMs], [10, 2000]);
    assert.equal(m.resolveComputeProfile('eco', { headless: true }).headless, true);
    assert.equal(m.resolveComputeProfile('nonsense').profile, 'balanced', 'an unknown profile falls back to balanced');
    // The caller's copy is its own: editing it must not change the preset.
    const copy = m.resolveComputeProfile('performance'); copy.stepsPerTick = 99; copy.maxSubStepsBudget = 1;
    assert.equal(m.COMPUTE_PROFILE_PRESETS.performance.stepsPerTick, 5); assert.ok(m.COMPUTE_PROFILE_PRESETS.performance.maxSubStepsBudget > 1);
  }
  // At 60 steps/s the budgets are exactly the ones the profiles were tuned with.
  const at60 = builds.find(m => m.hz === 60);
  assert.deepEqual(['eco', 'balanced', 'performance', 'turbo'].map(name => at60.COMPUTE_PROFILE_PRESETS[name].maxSubStepsBudget), [15, 200, 250, 300]);

  const track = builds[0].Presets.createGrandPrixTrack(14);

  // The teacher's samples: 20 driver samples and 10 line samples per simulated second at every rate.
  const distilled = builds.map(m => {
    reseed();
    const seconds = 40, lineSamples = [];
    const samples = m.collectExpertSamples(m.Presets.createGrandPrixTrack(14), 25, seconds, 7, lineSamples);
    return { hz: m.hz, driverPerSecond: samples.length / seconds, linePerSecond: lineSamples.length / seconds, steps: m.stepsPer(20), lineSteps: m.stepsPer(10) };
  });
  for (const d of distilled) {
    // The teacher skips its respawn steps, so a little below the nominal rate is expected; never above it.
    const nominal = d.hz / d.steps, nominalLine = d.hz / d.lineSteps;
    assert.ok(d.driverPerSecond <= nominal + 1e-9 && d.driverPerSecond >= 0.8 * nominal, `driver samples ${d.driverPerSecond}/s at ${d.hz} Hz (nominal ${nominal})`);
    assert.ok(d.linePerSecond <= nominalLine + 1e-9 && d.linePerSecond >= 0.8 * nominalLine, `line samples ${d.linePerSecond}/s at ${d.hz} Hz (nominal ${nominalLine})`);
    if (d.hz % 20 === 0) assert.equal(nominal, 20);
    if (d.hz % 10 === 0) assert.equal(nominalLine, 10);
  }
  const sampleRates = Object.fromEntries(distilled.map(d => [d.hz, `${d.driverPerSecond.toFixed(1)}+${d.linePerSecond.toFixed(1)}`]));

  // Online learning: a sample 60 times and a training pass 2 times per simulated second of corrections.
  const learning = builds.map(m => {
    reseed();
    const brain = new m.NeuralNetwork([m.driverInputCount(25), 4, 3]);
    brain.forward = () => [0, 0, 0]; // never gives throttle: the launch assist corrects every step
    const car = new m.Car(track.startPosition, track.startAngle, brain, '#fff', 'learner', 60, 25);
    car.isRaceMode = true;
    car.updateSensors(track);
    const seconds = 20, steps = seconds * m.hz;
    for (let step = 0; step < steps; step++) car.getAIControl(track, undefined, true);
    assert.equal(car.aiInterventions, steps, `every standing step is an intervention at ${m.hz} Hz`);
    return { hz: m.hz, timer: car.replayStepTimer, buffer: car.replayBuffer.length, trains: car.onlineTrainSteps, seconds };
  });
  for (const l of learning) {
    assert.equal(l.timer, l.seconds * l.hz, `corrections counted at ${l.hz} Hz`);
    assert.equal(l.buffer, 50, `the replay buffer is full at ${l.hz} Hz`);
    assert.equal(l.trains / l.seconds, 2, `online training passes per second at ${l.hz} Hz`);
  }
  for (const l of learning.filter(l => l.hz % 60 === 0)) {
    const m = builds.find(b => b.hz === l.hz);
    // 60 samples per second: the 50-sample buffer spans 5/6 s at every rate that divides by 60.
    assert.equal(l.hz / m.stepsPer(60), 60, `samples per second at ${l.hz} Hz`);
  }

  // The whole car, standing start on the first straight (4 s, no corner yet), at 30, 60 and 120 steps/s.
  // The launch (gear shifts, traction control) is the least step-independent part of the car: 60 and 120
  // agree within a few percent, 30 within ten; a scaling slip would show up as a factor of two.
  const drive = (m, dt, seconds) => {
    reseed();
    const t = m.Presets.createGrandPrixTrack(14);
    const car = new m.Car(t.startPosition, t.startAngle, null, '#fff', 'expert', 60, 25);
    car.isRaceMode = true; car.mistakesEnabled = false;
    let distance = 0;
    for (let step = 0, n = Math.round(seconds / dt); step < n; step++) {
      car.updateSensors(t);
      car.updatePhysics(car.planDrive(t).expert, dt, t);
      distance += car.speed * dt;
    }
    assert.ok(car.isAlive && car.surface === 'asphalt', `expert car left the track at dt=${dt}`);
    return { speed: car.speed, distance };
  };
  const runs = [1 / 30, 1 / 60, 1 / 120].map(dt => drive(builds.find(m => m.hz === 120), dt, 4));
  const apart = (a, b, key) => Math.abs(runs[a][key] - runs[b][key]) / runs[b][key];
  assert.ok(runs.every(r => r.distance > 40 && r.speed > 18), `launch too slow: ${JSON.stringify(runs)}`);
  assert.ok(apart(1, 2, 'distance') < 0.06 && apart(1, 2, 'speed') < 0.08, `60 and 120 Hz launches differ: ${JSON.stringify(runs)}`);
  assert.ok(apart(0, 2, 'distance') < 0.12 && apart(0, 2, 'speed') < 0.12, `30 and 120 Hz launches differ: ${JSON.stringify(runs)}`);

  // The expert for 45 s in a steady wind and in the wet (the planner's wind, aquaplaning and brake-curve
  // terms, the wet tyres), on the calibrated car and one with a low nose: the same drive at 60, 120 and 240 steps/s.
  // Not 30: there the expert loses the car in the fast corner near 27 s in some runs, as it did before this test.
  const m120 = builds.find(m => m.hz === 120), conditions = {
    wind: { windSpeed: 11, windDir: 0.7, windX: 11 * Math.cos(0.7), windY: 11 * Math.sin(0.7) },
    wet: { wetness: 0.95, rain: 0.8 },
  };
  const weatherRuns = {};
  for (const [name, change] of Object.entries(conditions)) for (const setup of [{}, { frontRideHeightMm: 25 }]) {
    const distances = [1 / 60, 1 / 120, 1 / 240].map(dt => {
      reseed();
      m120.Car.config.weather = { ...m120.neutralWeather(), ...change };
      const t = m120.Presets.createGrandPrixTrack(14);
      const slot = t.getGridSlot(0), car = new m120.Car(slot.pos, slot.heading, null, '#fff', 'expert', 60, 25);
      car.currentCheckpointIdx = (slot.checkpointIdx + 1) % t.checkpoints.length;
      car.applySetup(setup); car.isRaceMode = true; car.mistakesEnabled = false;
      let distance = 0;
      for (let step = 0, n = Math.round(45 / dt); step < n; step++) { car.updateSensors(t); car.updatePhysics(car.planDrive(t).expert, dt, t); distance += car.speed * dt; }
      assert.ok(car.isAlive, `${name} ${JSON.stringify(setup)}: car lost at dt=${dt}`);
      return distance;
    });
    weatherRuns[name + (setup.frontRideHeightMm ? '+low nose' : '')] = distances.map(d => Math.round(d));
    for (const d of distances) assert.ok(Math.abs(d / distances[1] - 1) < 0.01, `${name}: 60, 120 and 240 Hz drives differ: ${distances}`);
  }
  m120.Car.config.weather = m120.neutralWeather();
  // A changed forecast soaks the track at the same rate at any step.
  const soaked = [1 / 30, 1 / 60, 1 / 120].map(dt => {
    const weather = new m120.Weather('sunny', 3);
    weather.changeForecast('storm', 4);
    for (let step = 0, n = Math.round(60 / dt); step < n; step++) weather.step(dt);
    return weather.state.wetness;
  });
  assert.ok(soaked.every(w => w > 0.1 && Math.abs(w - soaked[2]) < 0.1), `wetness 60 s after the forecast changed: ${soaked}`);

  console.log(`45 s in wind and wet, m at 60/120/240 Hz: ${JSON.stringify(weatherRuns)}; wetness 60 s after a storm forecast ${soaked.map(w => w.toFixed(2)).join('/')}.`);
  console.log(`Step-rate scaling passed at ${RATES.join('/')} Hz: compute budgets in simulated time, teacher samples/s (driver+line) ${JSON.stringify(sampleRates)}, online learning 60 samples and 2 passes per second; 4 s launch 30/60/120 Hz: ${runs.map(r => r.distance.toFixed(1) + ' m').join(' / ')}.`);
} finally {
  for (const output of outputs) await rm(output, { recursive: true, force: true });
}
