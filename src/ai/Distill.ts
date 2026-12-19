import { Car, driverInputCount, encodeDriverTargets } from '../physics/Car';
import { PHYSICS_DT, PHYSICS_HZ, stepsPer } from '../physics/SimConfig';
import { Presets } from '../track/Presets';
import { Track } from '../track/Track';
import { NeuralNetwork, type TopologySpecifier } from './NeuralNetwork';
import { LINE_EXTRA_INPUTS, lineInputs } from './LineNet';

interface Sample { inputs: number[]; targets: number[] }

/** The teacher's samples are taken per simulated second: 20 driver samples and 10 line samples, at any step rate. */
const DRIVER_SAMPLE_STEPS = stepsPer(20);
const LINE_SAMPLE_STEPS = stepsPer(10);

const cache = new WeakMap<Track, Map<string, NeuralNetwork>>();
const lineCache = new WeakMap<Track, Map<number, NeuralNetwork>>();
let fallbackTrack: Track | null = null;

/** Small deterministic generator so a given track always distils the same teacher data. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * Behaviour cloning with DAgger-style exploration: the rule-based expert drives
 * while steering disturbances push the car into off-line states; every visited
 * state is labelled with the expert's own response. The result is a network that
 * can drive the circuit by itself and that evolution/online learning then refine.
 */
export function collectExpertSamples(track: Track, rayCount: number, seconds: number, seed = 1, lineSamples?: Sample[]): Sample[] {
  const random = rng(seed);
  const samples: Sample[] = [];
  const dummy = new NeuralNetwork([driverInputCount(rayCount), 4, 3]);
  const n = track.checkpoints.length;
  const car = new Car(track.startPosition, track.startAngle, dummy, '#fff', 'teacher', 60, rayCount);
  car.mistakesEnabled = false;
  // Teacher drives with the race-time vehicle model on, and the vehicle state is scrambled so
  // the network sees (and learns to react to) cold / worn tyres, empty batteries and every gear.
  car.isRaceMode = true;
  const scrambleState = () => {
    car.ersEnergy = random() * Car.ERS_CAPACITY;
    // Half of the time the tyres stay at the nominal (training) state so the common case is learned precisely.
    if (random() < 0.5) { car.setTyreTemps(Car.TYRE_OPTIMUM); car.tyreWearFront = car.tyreWearRear = 0; return; }
    car.setTyreTemps(65 + random() * 65, 65 + random() * 65);
    car.tyreWearFront = random() * 0.6; car.tyreWearRear = random() * 0.6;
  };
  car.updateDimensionsForTrackWidth(track.width);
  const dt = PHYSICS_DT;
  let disturbance = 0, disturbanceLeft = 0, nextCheck = 0, offsetTarget = 0, nextOffset = 0;
  // The teacher also drives off the racing line (as in traffic), so the network sees those states.
  const offsetLimit = Math.min(2.5, Math.max(0, track.width / 2 - 2));
  const line = car.racingLine(track);
  const respawn = () => {
    const slot = Math.floor(random() * n);
    const cp = track.checkpoints[slot];
    car.reset(cp.center.add(cp.tangent.normal().mul((random() - .5) * track.width * .5)), cp.tangent.heading(), true, (slot + 1) % n);
    car.vel = cp.tangent.mul(random() < .3 ? random() * 6 : random() * 55);
    car.speed = car.vel.mag();
    car.mistakesEnabled = false;
    car.isAlive = true;
    car.isRaceMode = true;
    scrambleState();
  };
  for (let step = 0; step < seconds * PHYSICS_HZ; step++) {
    if (!car.isAlive) { respawn(); continue; }
    if (car.fuelKg < 15) car.fuelKg = 60;
    if (step % (20 * PHYSICS_HZ) === 10 * PHYSICS_HZ) scrambleState();
    car.wantsToPit = false;
    if (step >= nextOffset) {
      nextOffset = step + 2 * PHYSICS_HZ + Math.floor(random() * 6 * PHYSICS_HZ);
      offsetTarget = random() < .3 ? 0 : (random() * 2 - 1) * offsetLimit;
    }
    const here = track.sampleSurface(car.pos), shift = car.raceLineOffset - car.raceLineBaseline;
    const lane = 0.06 * Math.max(5, car.speed) * dt;
    car.raceLineBaseline = line.offsetAt(here.index, here.fraction);
    car.raceLineOffset = car.raceLineBaseline + shift + Math.max(-lane, Math.min(lane, offsetTarget - shift));
    car.lineDeviation = Math.abs(car.raceLineOffset - car.raceLineBaseline);
    car.updateSensors(track);
    const plan = car.planDrive(track);
    // The line network starts on the racing line: no shift anywhere until evolution finds a faster one.
    if (lineSamples && step % LINE_SAMPLE_STEPS === 0) lineSamples.push({ inputs: lineInputs(track, car), targets: [0] });
    if (step % DRIVER_SAMPLE_STEPS === 0) {
      samples.push({ inputs: plan.inputs, targets: [...encodeDriverTargets([plan.idealSteer, plan.expert.throttle, plan.expert.brake])] });
    }
    if (disturbanceLeft <= 0 && step >= nextCheck) {
      nextCheck = step + PHYSICS_HZ + Math.floor(random() * 4 * PHYSICS_HZ);
      disturbanceLeft = 0.25 * PHYSICS_HZ + Math.floor(random() * 0.5 * PHYSICS_HZ);
      disturbance = (random() < .5 ? -1 : 1) * (.05 + random() * .35);
    }
    const control = { ...plan.expert };
    if (disturbanceLeft > 0) { control.steer = Math.max(-1, Math.min(1, control.steer + disturbance)); disturbanceLeft--; }
    car.updatePhysics(control, dt, track);
    if (car.recoveryTimer > 0 && car.surface !== 'asphalt') respawn();
  }
  return samples;
}

export function distillDriverNetwork(rayCount: number, topology: TopologySpecifier = 'Standard', track?: Track): NeuralNetwork {
  const useTrack = track ?? (fallbackTrack ??= Presets.createGrandPrixTrack(14));
  const key = `${rayCount}|${JSON.stringify(topology)}`;
  let perTrack = cache.get(useTrack);
  if (!perTrack) { perTrack = new Map(); cache.set(useTrack, perTrack); }
  const cached = perTrack.get(key);
  if (cached) return cached.clone();

  const lineSamples: Sample[] = [];
  const samples = collectExpertSamples(useTrack, rayCount, 240, 1, lineSamples);
  trainLineNetwork(useTrack, rayCount, lineSamples);
  const net = new NeuralNetwork(NeuralNetwork.resolveLayerSizes(driverInputCount(rayCount), topology, 3));
  const random = rng(7);
  const order = samples.map((_, i) => i);
  for (let epoch = 0; epoch < 40; epoch++) {
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    const rate = 0.03 * (1 - epoch / 50);
    for (const index of order) net.train(samples[index].inputs, samples[index].targets, rate);
  }
  perTrack.set(key, net);
  return net.clone();
}

function trainLineNetwork(track: Track, rayCount: number, samples: Sample[]): void {
  const net = new NeuralNetwork([rayCount + LINE_EXTRA_INPUTS, 14, 8, 1]);
  const random = rng(11);
  const order = samples.map((_, i) => i);
  for (let epoch = 0; epoch < 30; epoch++) {
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    const rate = 0.03 * (1 - epoch / 40);
    for (const index of order) net.train(samples[index].inputs, samples[index].targets, rate);
  }
  let perTrack = lineCache.get(track);
  if (!perTrack) { perTrack = new Map(); lineCache.set(track, perTrack); }
  perTrack.set(rayCount, net);
}

/** Seed racing-line network (full-width outside-inside-outside), distilled on sensor inputs. */
export function distillLineNetwork(rayCount: number, track?: Track): NeuralNetwork {
  const useTrack = track ?? (fallbackTrack ??= Presets.createGrandPrixTrack(14));
  if (!lineCache.get(useTrack)?.has(rayCount)) distillDriverNetwork(rayCount, 'Standard', useTrack);
  return lineCache.get(useTrack)!.get(rayCount)!.clone();
}
