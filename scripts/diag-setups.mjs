// How the rule-based expert copes with extreme car setups (CarSetup.ts): the planner must see the wings,
// tyres, brake bias and ride heights of the car it drives. A lone expert, every setup, in each weather.
// Reports survivors, laps, the best lap, time off the asphalt, wheel locks, slides and the mean floor lift
// (Car.rideHeightLift, 1 = the typical cornering height) in corners.
// node scripts/diag-setups.mjs [seconds=240] [scenarios=sunny,windy,storm] [seeds=1,2] [--json]
import { build } from 'vite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const output = await mkdtemp(join(tmpdir(), 'f1-setups-'));
try {
  const entries = { car: 'physics/Car', config: 'physics/SimConfig', weather: 'physics/Weather', presets: 'track/Presets' };
  await build({ configFile: false, logLevel: 'silent', build: { outDir: output, emptyOutDir: true, minify: false,
    lib: { entry: Object.fromEntries(Object.entries(entries).map(([key, path]) => [key, resolve('src/' + path + '.ts')])), formats: ['es'], fileName: (_, name) => name + '.mjs' } } });
  const load = name => import(pathToFileURL(join(output, name + '.mjs')));
  const [{ Car }, { PHYSICS_HZ, PHYSICS_DT }, { Weather }, { Presets }] = await Promise.all(['car', 'config', 'weather', 'presets'].map(load));
  const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
  const seconds = Number(args[0] ?? 240);
  const scenarios = (args[1] ?? 'sunny,windy,storm').split(',');
  const seeds = (args[2] ?? '1,2').split(',').map(Number);
  const setups = {
    default: {},
    'wings -1': { frontWing: -1, rearWing: -1 }, 'wings +1': { frontWing: 1, rearWing: 1 }, 'wings -1/+1': { frontWing: -1, rearWing: 1 },
    'tyres 0.97': { tyreGrip: 0.97 }, 'tyres 1.03': { tyreGrip: 1.03 },
    'bias 0.55': { brakeBias: 0.55 }, 'bias 0.65': { brakeBias: 0.65 },
    'height 25/45': { frontRideHeightMm: 25, rearRideHeightMm: 45 }, 'height 40/65': { frontRideHeightMm: 40, rearRideHeightMm: 65 },
    'height 25/65': { frontRideHeightMm: 25, rearRideHeightMm: 65 }, 'height 40/45': { frontRideHeightMm: 40, rearRideHeightMm: 45 },
    'all low': { frontWing: -1, rearWing: -1, tyreGrip: 0.97, brakeBias: 0.65, frontRideHeightMm: 40, rearRideHeightMm: 65 },
  };
  const rows = [];
  for (const scenario of scenarios) for (const [name, setup] of Object.entries(setups)) {
    const sum = { laps: 0, best: [], alive: 0, steps: 0, off: 0, lockF: 0, lockR: 0, slide: 0, floor: 0, floorN: 0 };
    for (const seed of seeds) {
      let state = seed * 7919 + 1;
      Math.random = () => { state = (Math.imul(1664525, state) + 1013904223) >>> 0; return state / 4294967296; };
      const weather = new Weather(scenario, seed);
      Car.config.weather = weather.state;
      const track = Presets.createGrandPrixTrack(14), slot = track.getGridSlot(0);
      const car = new Car(slot.pos, slot.heading, null, '#fff', 'solo', 100, 25);
      car.applySetup(setup);
      car.currentCheckpointIdx = (slot.checkpointIdx + 1) % track.checkpoints.length;
      car.isRaceMode = true; car.mistakesEnabled = false;
      car.lapPowerFactor = car.lapGripFactor = car.lapDragFactor = 1; car.rollLapPerformanceVariation = () => {};
      const laps = [];
      for (let i = 0; i < seconds * PHYSICS_HZ && car.isAlive; i++) {
        weather.step(PHYSICS_DT);
        car.fuelKg = 50; car.updateSensors(track);
        const plan = car.planDrive(track); car.wantsToPit = false;
        const event = car.updatePhysics(plan.expert, PHYSICS_DT, track);
        if (event) laps.push(event.lapTime);
        sum.steps++;
        if (car.surface !== 'asphalt') sum.off++;
        if (car.wheelLockFront) sum.lockF++;
        if (car.wheelLockRear) sum.lockR++;
        if (car.isSliding) sum.slide++;
        if (Math.abs(car.lateralG) > 1.5 && car.speed > 30) { sum.floor += Car.rideHeightLift(car.floorHeightFront, car.floorHeightRear, 1 - Car.PORPOISING_STALL_LOSS * car.floorStall); sum.floorN++; }
      }
      sum.laps += laps.length; if (laps.length > 1) sum.best.push(Math.min(...laps.slice(1))); if (car.isAlive) sum.alive++;
    }
    const pct = n => +(100 * n / sum.steps).toFixed(2);
    const row = { scenario, setup: name, alive: `${sum.alive}/${seeds.length}`, laps: sum.laps, best: sum.best.length ? +(sum.best.reduce((a, b) => a + b, 0) / sum.best.length).toFixed(2) : null,
      offPct: pct(sum.off), lockFPct: pct(sum.lockF), lockRPct: pct(sum.lockR), slidePct: pct(sum.slide), floorLift: sum.floorN ? +(sum.floor / sum.floorN).toFixed(3) : null };
    rows.push(row);
  }
  if (process.argv.includes('--json')) console.log(JSON.stringify(rows)); else console.table(rows);
} finally { await rm(output, { recursive: true, force: true }); }
