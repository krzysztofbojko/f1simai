// Car setup (wings): limits, the default being the calibrated car, monotonic aero, per-car isolation.
// Run: node scripts/test-car-setup.mjs
import { build } from 'vite';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const output = await mkdtemp(join(tmpdir(), 'f1-setup-'));
try {
  await build({ configFile: false, logLevel: 'silent', build: { outDir: output, emptyOutDir: true, minify: false,
    lib: { entry: { car: resolve('src/physics/Car.ts'), setup: resolve('src/physics/CarSetup.ts'), view: resolve('src/workers/CarView.ts'),
      population: resolve('src/ai/Population.ts'), presets: resolve('src/track/Presets.ts') }, formats: ['es'], fileName: (_, name) => name + '.mjs' } } });
  let randomState = 123456789;
  Math.random = () => { randomState = (Math.imul(1664525, randomState) + 1013904223) >>> 0; return randomState / 4294967296; };
  const { Car } = await import(pathToFileURL(join(output, 'car.mjs')));
  const { DEFAULT_SETUP, SETUP_LIMITS, clampSetup, clampSetups, limitWingPair, aeroFromSetup } = await import(pathToFileURL(join(output, 'setup.mjs')));
  const point = { x: 0, y: 0, clone() { return this; } };
  const fresh = () => new Car(point, 0);
  const aero = (frontWing, rearWing) => aeroFromSetup({ frontWing, rearWing });

  // The default setup is the calibrated car, exactly.
  assert.deepEqual(DEFAULT_SETUP, { brakeBias: 0.6, tyreGrip: 1, frontRideHeightMm: 30, rearRideHeightMm: 55, frontWing: 0, rearWing: 0 });
  assert.ok(Object.isFrozen(DEFAULT_SETUP) && Object.isFrozen(SETUP_LIMITS), 'shared defaults and limits cannot be edited');
  assert.ok(Object.isFrozen(SETUP_LIMITS.tyreGrip) && Object.isFrozen(SETUP_LIMITS.frontRideHeightMm) && Object.isFrozen(SETUP_LIMITS.rearRideHeightMm) && Object.isFrozen(SETUP_LIMITS.brakeBias) && Object.isFrozen(SETUP_LIMITS.frontWing) && Object.isFrozen(SETUP_LIMITS.rearWing), 'nested limits cannot be edited');
  assert.deepEqual(aeroFromSetup(DEFAULT_SETUP), { downforceScale: 1, dragScale: 1, frontDownforce: 0, rearDownforce: 0 });
  assert.deepEqual(limitWingPair({ frontWing: 1, rearWing: 0 }), { brakeBias: 0.6, tyreGrip: 1, frontRideHeightMm: 30, rearRideHeightMm: 55, frontWing: 0, rearWing: 0 });
  assert.deepEqual(limitWingPair({ frontWing: 0, rearWing: -1 }), { brakeBias: 0.6, tyreGrip: 1, frontRideHeightMm: 30, rearRideHeightMm: 55, frontWing: -1, rearWing: -1 });
  assert.deepEqual(limitWingPair(DEFAULT_SETUP), DEFAULT_SETUP);
  assert.deepEqual(limitWingPair(limitWingPair({ frontWing: 1, rearWing: -0.5 })), limitWingPair({ frontWing: 1, rearWing: -0.5 }));
  let c = fresh();
  assert.equal(c.downforceCoeff, 4.30); assert.equal(c.dragCoeff, 1.00);
  assert.deepEqual(c.setup, DEFAULT_SETUP, 'a new car has the default setup');
  c.applySetup(DEFAULT_SETUP);
  assert.equal(c.downforceCoeff, 4.30); assert.equal(c.dragCoeff, 1.00);

  // Limits: out-of-range values clamp, junk falls back to the default, and clamping is idempotent.
  assert.deepEqual(clampSetup({ frontWing: 5, rearWing: -9 }), { brakeBias: 0.6, tyreGrip: 1, frontRideHeightMm: 30, rearRideHeightMm: 55, frontWing: 1, rearWing: -1 });
  assert.deepEqual(clampSetup({ frontWing: NaN, rearWing: Infinity }), DEFAULT_SETUP);
  assert.deepEqual(clampSetup({ frontWing: '1', rearWing: null }), DEFAULT_SETUP);
  assert.deepEqual(clampSetup({ rearWing: 0.5 }), { brakeBias: 0.6, tyreGrip: 1, frontRideHeightMm: 30, rearRideHeightMm: 55, frontWing: 0, rearWing: 0.5 }, 'a missing setting keeps its default');
  for (const junk of [undefined, null, 7, 'x', [], () => 0]) assert.deepEqual(clampSetup(junk), DEFAULT_SETUP, 'junk setup: ' + String(junk));
  const once = clampSetup({ frontWing: 0.3, rearWing: 2 });
  assert.deepEqual(clampSetup(once), once);
  c.applySetup({ frontWing: 99, rearWing: -99 });
  assert.deepEqual(c.setup, { brakeBias: 0.6, tyreGrip: 1, frontRideHeightMm: 30, rearRideHeightMm: 55, frontWing: -1, rearWing: -1 }, 'the car stores the clamped and pair-limited setup');
  assert.ok(Object.isFrozen(c.setup), 'a caller cannot mutate the applied setup behind its coefficients');
  assert.ok(Number.isFinite(c.downforceCoeff) && Number.isFinite(c.dragCoeff) && c.downforceCoeff > 0 && c.dragCoeff > 0);

  // Aero is monotonic: more of either wing means more downforce and more drag.
  const steps = [-1, -0.5, 0, 0.5, 1];
  for (const [name, at] of [['frontWing', w => aero(w, 0)], ['rearWing', w => aero(0, w)]]) {
    for (let i = 1; i < steps.length; i++) {
      const lo = at(steps[i - 1]), hi = at(steps[i]);
      assert.ok(hi.downforceScale > lo.downforceScale, `${name}: downforce rises ${steps[i - 1]} -> ${steps[i]}`);
      assert.ok(hi.dragScale > lo.dragScale, `${name}: drag rises ${steps[i - 1]} -> ${steps[i]}`);
    }
  }
  // A rear wing moves the balance rearward, a front wing forward; both stay inside the bound.
  for (const f of steps) for (const r of steps) {
    const raw = aero(f, r);
    assert.ok(Math.abs(raw.frontDownforce + raw.rearDownforce - (raw.downforceScale - 1)) < 1e-12);
    assert.ok(raw.frontDownforce === aero(f, 0).frontDownforce, 'front contribution depends only on front wing');
    assert.ok(raw.rearDownforce === aero(0, r).rearDownforce, 'rear contribution depends only on rear wing');
  }
  // Calibration guard: the whole range stays a plausible window around the calibrated car, and the
  // extra downforce is never free (each unit of it costs more than the baseline's drag per downforce).
  const low = aero(-1, -1), high = aero(1, 1);
  assert.ok(low.downforceScale > 0.8 && high.downforceScale < 1.2, `downforce window ${low.downforceScale.toFixed(3)}..${high.downforceScale.toFixed(3)}`);
  assert.ok(low.dragScale > 0.8 && high.dragScale < 1.25, `drag window ${low.dragScale.toFixed(3)}..${high.dragScale.toFixed(3)}`);
  const ldGain = (high.downforceScale - 1) * 4.30 / (high.dragScale - 1);
  assert.ok(ldGain > 2 && ldGain < 4.30, `marginal lift-to-drag of the wings ${ldGain.toFixed(2)} stays below the car's own ${(4.30).toFixed(2)}`);
  // Two wings add: the combined downforce is the sum of the separate gains.
  assert.ok(Math.abs((aero(1, 1).downforceScale - 1) - (aero(1, 0).downforceScale - 1) - (aero(0, 1).downforceScale - 1)) < 1e-12);

  // Applying is from the baseline: it never compounds, and returning to default restores it exactly.
  c = fresh();
  c.applySetup({ frontWing: 0.4, rearWing: 0.8 });
  const [d1, g1, setup1] = [c.downforceCoeff, c.dragCoeff, c.setup];
  c.applySetup({ frontWing: 0.4, rearWing: 0.8 });
  assert.deepEqual([c.downforceCoeff, c.dragCoeff, c.setup], [d1, g1, setup1], 'applying twice does not compound');
  assert.ok(Math.abs(c.downforceCoeff - 4.30 * aero(0.4, 0.8).downforceScale) < 1e-12);
  c.applySetup({});
  assert.equal(c.downforceCoeff, 4.30); assert.equal(c.dragCoeff, 1.00);
  // A partial setup keeps the other settings at the default; the setup is per car.
  const winged = fresh(), plain = fresh();
  winged.applySetup({ rearWing: 1 });
  assert.deepEqual(winged.setup, { brakeBias: 0.6, tyreGrip: 1, frontRideHeightMm: 30, rearRideHeightMm: 55, frontWing: 0, rearWing: 1 });
  assert.equal(plain.downforceCoeff, 4.30, 'another car is unaffected');
  assert.deepEqual(plain.setup, DEFAULT_SETUP);
  assert.ok(winged.downforceCoeff > plain.downforceCoeff && winged.dragCoeff > plain.dragCoeff);
  assert.equal(winged.setup.brakeBias, 0.6);

  // The physics follows the coefficients. Straight line, same start, same 40 s at full throttle: less
  // wing is faster at the end; and the same car brakes harder from 300 km/h with more wing.
  const track = { checkpoints: [], timingGates: [], width: 76, isOutOfBounds: () => false };
  const idle = { throttle: 0, brake: 0, steer: 0 };
  const car = (setup, kmh = 0) => {
    const x = fresh(); x.applySetup(setup);
    // The constructor kept the stub point; real vectors come from the module (as in audit-physics).
    x.pos = x.vel.clone(); x.prevPos = x.vel.clone();
    x.vel.set(kmh / 3.6, 0); x.speed = kmh / 3.6; x.speedKmh = kmh;
    x.lapPowerFactor = x.lapGripFactor = x.lapDragFactor = 1;
    return x;
  };
  const topSpeed = setup => {
    const x = car(setup);
    for (let i = 0; i < 40 * 60; i++) { x.timeSinceCheckpoint = 0; x.updatePhysics({ ...idle, throttle: 1 }, 1 / 60, track); }
    return x.speed;
  };
  const [vLow, vBase, vHigh] = [{ frontWing: -1, rearWing: -1 }, DEFAULT_SETUP, { frontWing: 1, rearWing: 1 }].map(topSpeed);
  assert.ok(vLow > vBase && vBase > vHigh, `speed after 40 s: low ${vLow.toFixed(1)} > default ${vBase.toFixed(1)} > high ${vHigh.toFixed(1)} m/s`);
  const brakeG = setup => { const x = car(setup, 300); x.updatePhysics({ ...idle, brake: 1 }, 1 / 60, track); return (300 / 3.6 - x.speed) * 60 / Car.GRAVITY; };
  const [gLow, gBase, gHigh] = [{ frontWing: -1, rearWing: -1 }, DEFAULT_SETUP, { frontWing: 1, rearWing: 1 }].map(brakeG);
  assert.ok(gLow < gBase && gBase < gHigh, `braking from 300 km/h: low ${gLow.toFixed(2)} g < default ${gBase.toFixed(2)} g < high ${gHigh.toFixed(2)} g`);

  // The added wing force bypasses floor ride-height scaling, but keeps the active-aero and damage
  // multipliers. Compare wing-vs-baseline force deltas at two floor heights and combined effects.
  const capturedForces = (setup, options = {}) => {
    const x = car(setup, 250);
    x.floorHeightFront = options.floorHeight ?? 0.04;
    x.floorHeightRear = options.floorHeight ?? 0.04;
    x.floorStall = options.floorStall ?? 0;
    x.wakeDownforce = options.wake ?? 1;
    x.activeAero = options.activeAero ?? 0;
    x.damage = options.damage ?? 0;
    if (options.crosswind) Car.config.weather = { ...Car.config.weather, windX: 0, windY: 8 };
    let result;
    x.stepSuspension = (_dt, front, rear) => { result = [front, rear]; };
    x.updatePhysics(idle, 1 / 60, track);
    if (options.crosswind) Car.config.weather = { ...Car.config.weather, windX: 0, windY: 0 };
    return result;
  };
  const forceDelta = options => {
    const base = capturedForces(DEFAULT_SETUP, options), wing = capturedForces({ frontWing: 1, rearWing: 1 }, options);
    return [wing[0] - base[0], wing[1] - base[1]];
  };
  const cleanDelta = forceDelta({ floorHeight: 0.04, floorStall: 0 });
  const stalledDelta = forceDelta({ floorHeight: 0.005, floorStall: 1 });
  for (let axle = 0; axle < 2; axle++) assert.ok(Math.abs(cleanDelta[axle] - stalledDelta[axle]) < 1e-8, 'wing delta is independent of floor stall');
  for (const options of [{ wake: 0.8 }, { activeAero: 1 }, { damage: 1 }, { crosswind: true }, { wake: 0.8, activeAero: 1, damage: 1, crosswind: true }]) {
    const delta = forceDelta(options);
    assert.ok(delta.every(Number.isFinite) && delta[0] > 0 && delta[1] > 0, 'wing forces remain finite and positive under aero modifiers');
  }

  // Same setup remains stable at the supported simulation frequencies.
  const speeds = [30, 60, 120].map(hz => {
    const x = car({ frontWing: 1, rearWing: 1 });
    for (let i = 0; i < 20 * hz; i++) { x.timeSinceCheckpoint = 0; x.updatePhysics({ ...idle, throttle: 1 }, 1 / hz, track); }
    return x.speed;
  });
  assert.ok(Math.max(...speeds) - Math.min(...speeds) < 0.08, `+1/+1 speed varies across 30/60/120 Hz: ${speeds.join(', ')}`);

  // The balance reaches the suspension: the front share of the downforce the step hands to
  // `stepSuspension` follows the wings (rear wing: rearward, front wing: forward).
  const frontShare = setup => {
    const x = car(setup, 250); let share = NaN;
    const original = x.stepSuspension.bind(x);
    x.stepSuspension = (dt, front, rear, ...rest) => { share = front / (front + rear); return original(dt, front, rear, ...rest); };
    x.updatePhysics(idle, 1 / 60, track);
    return share;
  };
  const sBase = frontShare(DEFAULT_SETUP), sRear = frontShare({ frontWing: -1, rearWing: 1 }), sFront = frontShare({ frontWing: 1, rearWing: 1 });
  assert.ok(Math.abs(sBase - Car.AERO_BALANCE) <= 0.04 + 1e-9, `default front share ${sBase.toFixed(3)} stays near ${Car.AERO_BALANCE}`);
  assert.ok(sRear < sBase - 0.01 && sFront > sBase + 1e-4, `front share: rear wing ${sRear.toFixed(3)} < default ${sBase.toFixed(3)} < front wing ${sFront.toFixed(3)}`);

  // A changed setup moves the body by the static difference: a car on track keeps its suspension state.
  const rolling = car(DEFAULT_SETUP, 250);
  for (let i = 0; i < 60; i++) { rolling.timeSinceCheckpoint = 0; rolling.updatePhysics({ ...idle, throttle: 1 }, 1 / 120, track); }
  const motion = x => [x.heave, x.pitch, x.roll, x.speed];
  const [before, front0, rear0] = [motion(rolling), rolling.rideHeightFront, rolling.rideHeightRear];
  assert.ok(Math.abs(front0 - 0.030) > 1e-4, 'the car is compressed by its downforce');
  assert.equal(rolling.applySetup({ frontRideHeightMm: 35, rearRideHeightMm: 50 }), true);
  assert.deepEqual(motion(rolling), before, 'a setup change causes no jolt');
  assert.ok(Math.abs(rolling.rideHeightFront - front0 - 0.005) < 1e-12 && Math.abs(rolling.rideHeightRear - rear0 + 0.005) < 1e-12);
  assert.equal(rolling.applySetup({ frontRideHeightMm: 35, rearRideHeightMm: 50 }), false, 'the same setup changes nothing');

  // The page shows the live ride heights of the snapshot, not the static ones of the setup.
  const { toCarView, applyCarView } = await import(pathToFileURL(join(output, 'view.mjs')));
  const { Population } = await import(pathToFileURL(join(output, 'population.mjs')));
  const { Presets } = await import(pathToFileURL(join(output, 'presets.mjs')));
  const realTrack = Presets.createGrandPrixTrack(14);
  const source = new Population(2, realTrack).cars[0], shown = new Population(2, realTrack).cars[0];
  source.applySetup({ frontRideHeightMm: 35 });
  Object.assign(source, { rideHeightFront: 0.012, rideHeightRear: 0.031, heave: 0.01, pitch: 0.004, roll: 0.002, aeroStall: true, plankForce: 900, porpoisingHz: 5 });
  const view = JSON.parse(JSON.stringify(toCarView(source)));
  for (let i = 0; i < 2; i++) {
    applyCarView(shown, view);
    assert.ok(Math.abs(shown.rideHeightFront - 0.012) < 1e-3 && Math.abs(shown.rideHeightRear - 0.031) < 1e-3, 'live ride heights');
    for (const key of ['heave', 'pitch', 'roll', 'aeroStall', 'plankForce', 'porpoisingHz']) assert.equal(shown[key], view[key], `the page shows ${key} from the snapshot`);
    assert.ok(shown.aeroStall && shown.plankForce > 0);
    assert.deepEqual(shown.setup, source.setup);
  }

  // Stored setups: junk, unknown drivers and default values are dropped, the rest is limited.
  const [red, second] = Population.COLORS;
  assert.equal(new Set(Population.COLORS).size, Population.MAX_CARS, 'a colour identifies one driver');
  for (const junk of [undefined, null, 3, 'x', [], { '#nobody': { rearWing: 1 } }, { [red]: 'x' }, { [red]: {} }]) assert.deepEqual(clampSetups(junk, Population.COLORS), {});
  assert.deepEqual(clampSetups({ [red]: { rearWing: 9 } }, Population.COLORS), { [red]: { ...DEFAULT_SETUP, rearWing: 1 } });

  // The planner sees the ride heights: the calibrated ones leave its plan untouched (exactly 1), a
  // nose set low chokes the floor when the car brakes from speed, a high car has less at every speed.
  const planned = setup => { const x = fresh(); x.applySetup(setup); return x; };
  for (const setup of [{}, { frontWing: -1, rearWing: 1 }, { tyreGrip: 1.03, brakeBias: 0.55 }]) for (const v of [0, 33, 90]) for (const braking of [false, true])
    assert.equal(planned(setup).floorPlanFactor(v, braking), 1, 'calibrated ride heights plan the calibrated downforce');
  const nose = planned({ frontRideHeightMm: 25 }), tall = planned({ frontRideHeightMm: 40, rearRideHeightMm: 65 });
  assert.ok(nose.floorPlanFactor(80, true) < 0.85, `low nose braking from 80 m/s plans ${nose.floorPlanFactor(80, true).toFixed(3)} of the downforce`);
  assert.ok(nose.floorPlanFactor(40, false) > 1, 'the low nose works better in a slow corner');
  for (const v of [30, 50, 70]) assert.ok(tall.floorPlanFactor(v, false) < 0.97, `a tall car has less downforce at ${v} m/s`);
  nose.applySetup(DEFAULT_SETUP);
  assert.equal(nose.floorPlanFactor(80, true), 1, 'back to the default plan');
  // Brake bias: the straight-line pedal eases only when the front axle gets more than its calibrated share.
  assert.equal(planned({ brakeBias: 0.55 }).trailBrakePedal, Car.TRAIL_BRAKE_PEDAL);
  assert.equal(fresh().trailBrakePedal, Car.TRAIL_BRAKE_PEDAL);
  assert.ok(planned({ brakeBias: 0.65 }).trailBrakePedal < Car.TRAIL_BRAKE_PEDAL);
  // The expert laps on extreme setups without leaving the road (before the floor plan the low nose hit the barrier).
  for (const setup of [{ frontRideHeightMm: 25 }, { frontRideHeightMm: 25, rearRideHeightMm: 45 }, { frontRideHeightMm: 40, rearRideHeightMm: 65 }, { frontWing: -1, rearWing: -1 }, { brakeBias: 0.65 }]) {
    randomState = 7920;
    const lap = Presets.createGrandPrixTrack(14), slot = lap.getGridSlot(0), x = new Car(slot.pos, slot.heading, null, '#fff', 'solo', 60, 25);
    x.applySetup(setup); x.currentCheckpointIdx = (slot.checkpointIdx + 1) % lap.checkpoints.length;
    x.isRaceMode = true; x.mistakesEnabled = false; x.rollLapPerformanceVariation = () => {};
    let off = 0;
    for (let i = 0; i < 110 * 120 && x.isAlive; i++) { x.updateSensors(lap); x.updatePhysics(x.planDrive(lap).expert, 1 / 120, lap); if (x.surface !== 'asphalt') off++; }
    assert.ok(x.isAlive && off === 0, `expert on ${JSON.stringify(setup)}: alive ${x.isAlive}, ${off} steps off the asphalt`);
  }

  // The setup belongs to the driver: every way of rebuilding the field keeps it, for that car only.
  const mine = { ...DEFAULT_SETUP, rearWing: 0.5, brakeBias: 0.57 };
  const keeps = (field, after) => field.cars.forEach(x => assert.deepEqual(x.setup, x.color === red ? mine : DEFAULT_SETUP, `setup after ${after}`));
  let field = new Population(4, realTrack);
  // A stress lap (drawn at random) also flags its lap: start from clean ones.
  const cleanLaps = () => { for (const x of field.cars) x.lapCompromised = false; };
  cleanLaps(); field.cars[0].lapTime = 12; field.cars[1].lapTime = 12;
  field.setCarSetup(red, mine);
  keeps(field, 'the change');
  assert.deepEqual(field.cars.map(x => x.lapCompromised), [true, false, false, false], 'only the mixed lap is flagged');
  field.cars[0].lapCompromised = false;
  field.setCarSetups(field.carSetups);
  assert.equal(field.cars[0].lapCompromised, false, 'the same setup again flags nothing');
  field.evolve(realTrack); keeps(field, 'a new generation');
  field.setRayCount(9, realTrack); keeps(field, 'another input count');
  field.setTopology('Standard', realTrack); keeps(field, 'another network');
  field.setCarCount(1, realTrack); field.setCarCount(6, realTrack); keeps(field, 'another field size');
  field = Population.create(realTrack, { rayCount: 9, topology: 'Standard', driverPressure: 0, mutationRate: 0.02, startingFuelKg: 50, carCount: 3, carSetups: field.carSetups });
  assert.equal(field.cars.length, 3); keeps(field, 'a new track');
  cleanLaps();
  field.setCarSetups({ [second]: mine });
  assert.deepEqual(field.cars.map(x => x.setup), [DEFAULT_SETUP, mine, DEFAULT_SETUP], 'a driver left out returns to the default');
  assert.ok(field.cars.every(x => !x.lapCompromised), 'a car that has not started its lap keeps it clean');
  field.setCarSetup(second, DEFAULT_SETUP);
  assert.deepEqual(field.carSetups, {});

  console.log(`Car setup checks passed (wings: speed ${vLow.toFixed(1)}/${vBase.toFixed(1)}/${vHigh.toFixed(1)} m/s, braking ${gLow.toFixed(2)}/${gBase.toFixed(2)}/${gHigh.toFixed(2)} g; +1/+1 at 30/60/120 Hz ${speeds.map(x => x.toFixed(3)).join('/')}).`);
} finally {
  await rm(output, { recursive: true, force: true });
}
