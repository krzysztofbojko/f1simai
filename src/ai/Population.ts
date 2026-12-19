import { random } from '../math/Random';
import { normalizePressure, pressureProfile } from './DriverPressure';
import { LineSearch } from './LineSearch';
import { LineNet } from './LineNet';
import { distillLineNetwork } from './Distill';
import { updateRaceSafety, planRaceLine, gap, WRECK_CLEAR_SECONDS } from './RaceTraffic';
import { captureMotion, avoidTraffic, resolveTraffic, computeWake } from '../physics/Traffic';
import { Car, LapFinishEvent, TrajectoryPoint, driverInputCount } from '../physics/Car';
import { NeuralNetwork, TopologySpecifier } from './NeuralNetwork';
import { Track } from '../track/Track';
import { DEFAULT_SETUP, clampSetups, type CarSetup, type CarSetups } from '../physics/CarSetup';
import type { TrackConditions } from '../physics/Weather';
import { FUEL_PER_METRE, trainingFuelKg } from '../race/RaceFuel';
import { LearningStats } from './LearningStats';
import { TrainingSupervisor, type SupervisorMode } from './TrainingSupervisor';
import { JUDGE_LAPS, RECENT_LAPS, degradedLap, median, teamRating } from './TeamRating';

export interface F1TeamDef {
  teamName: string;
  carName: string;
  driverName: string;
  color: string;
}

export interface TeamRecord {
  teamName: string;
  carName: string;
  driverName: string;
  color: string;
  bestBrain: NeuralNetwork | null;
  bestFitness: number;
  bestLapTime: number | null;
  /** The team's last clean laps at its record pressure, newest last: its rating (see `TeamRating.ts`). */
  recentLaps: number[];
  bestLapPressure?: number;
  /** Track-condition class the best lap was set in (absent: dry). */
  bestLapConditions?: TrackConditions;
  bestLapSplits: (number | null)[] | null;
  lastLapTime: number | null;
  avgSpeed: number;
  topSpeed: number;
  fuelRemaining: number;
  lapsCount: number;
  stagnationCounter: number;
  currentMutationRate: number;
}

/** Training settings a new field starts with (the user's sliders, carried over to every new field). */
/** Cars in a field: 1..MAX_CARS, whole numbers; anything else is a full field. */
export function clampCarCount(value: unknown): number {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.max(1, Math.min(Population.MAX_CARS, n)) : Population.MAX_CARS;
}

export interface PopulationSettings {
  rayCount?: number;
  topology?: TopologySpecifier;
  driverPressure?: number;
  mutationRate?: number;
  startingFuelKg?: number;
  supervisorMode?: SupervisorMode;
  /** Cars in the field (1..MAX_CARS, default MAX_CARS). */
  carCount?: number;
  /** Car setups by driver colour (see `Population.carSetups`). */
  carSetups?: CarSetups;
}

export interface LapLeaderboardEntry {
  id: number;
  rank: number;
  lapTime: number;
  lastLapTime?: number | null;
  avgSpeed: number; // km/h
  topSpeed: number; // km/h
  fuelRemaining: number; // kg
  driverName: string;
  carColor: string;
  generation: number;
  isPlayer?: boolean;
  hasFinishedLap?: boolean;
  bestLapPressure?: number;
}

export class Population {
  public cars: Car[] = [];
  public teamRecords: TeamRecord[] = [];
  public populationSize: number = 20;
  public generation: number = 1;
  public bestFitness: number = 0;
  public globalBestLap: number | null = null;
  public bestCarEver: Car | null = null;
  public currentLeader: Car | null = null;
  public isRaceMode: boolean = false;
  /** Called after every completed lap of a population car (session timing, e.g. qualifying). */
  public onLapCompleted?: (car: Car, event: LapFinishEvent) => void;
  public driverPressure = 0;
  /** Track-condition class of the session (see `Weather.ts`). */
  public conditions: TrackConditions = 'dry';
  /**
   * New track conditions: in training the first clean lap in them sets each team's new reference,
   * so a lap slowed by rain never sends a brain back to the dry-weather one, nor a dry lap the other way.
   */
  setConditions(conditions: TrackConditions): void {
    Car.config.conditions = conditions;
    if (conditions === this.conditions) return;
    this.conditions = conditions;
    if (!this.isRaceMode) this.globalBestLap = null;
  }

  setDriverPressure(value: number, immediate = false): void {
    this.driverPressure = normalizePressure(value);
    for (const car of this.cars) car.setDriverPressure(this.driverPressure, immediate);
  }


  // Optimal Racing Line & Leaderboard
  public bestRacingLine: TrajectoryPoint[] = [];
  public top5Laps: LapLeaderboardEntry[] = [];
  public leaderCheckpointSpeeds: number[] = [];
  public learningHistory: { time: number; bestLap: number; avgLap: number; teamColor: string }[] = [];
  /** Learning diagnostics per generation (bookkeeping only, see LearningStats.ts). */
  public learningStats = new LearningStats();
  /** Acts on learning symptoms after every training generation. */
  public supervisor: TrainingSupervisor;
  /** Alive flags at the start of `update` (reused buffer): a car dead at its end crashed in that step. */
  private aliveBefore: boolean[] = [];

  // Evolution parameters
  public mutationRate: number = 0.02;
  public mutationStrength: number = 0.05;
  public startingFuelKg: number = 105.0;
  /** Fuel the field burns per lap on this track (running mean of completed laps, kg); null before the first. */
  public fuelPerLap: number | null = null;
  public rayCount: number = 25;
  public topology: TopologySpecifier = 'Standard';

  // Auto-evolution & Training Generation Management Parameters
  public autoEvolutionEnabled: boolean = true;
  public generationMaxTime: number = 300.0;     // Legacy alias / Hard timeout in seconds
  public generationMaxTimeBeforeFirstLap: number = 200.0; // Hard timeout safety fuse before 1st lap in seconds
  public generationTargetLaps: number = 2;       // Target completed laps for best driver after 1st lap (ok. 85-90s)
  public graceMaxTime: number = 15.0;            // Maximum grace period in seconds to close in-progress lap
  public generationMinTime: number = 8.0;        // Minimum duration before stagnation/all-dead trigger can end generation
  public stagnationMaxTime: number = 150.0;      // Max seconds without generation checkpoint/lap advancement before emergency evolve
  public allDeadMaxTime: number = WRECK_CLEAR_SECONDS + 3; // Max seconds with 0 alive cars before emergency evolve (wrecks clear first)
  public generationTimer: number = 0;            // Current generation elapsed time in seconds
  public stagnationTimer: number = 0;            // Time elapsed since last checkpoint/lap progress in current generation
  public graceTimer: number = 0;                 // Time elapsed in current grace period
  public isGracePeriodActive: boolean = false;   // Whether generation is currently in grace period closing lap
  public allDeadTimer: number = 0;               // Time elapsed with zero living cars
  public generationMaxLaps: number = 0;          // Highest completed lap count achieved by any car in current generation
  public generationMaxProgress: number = 0;      // Furthest checkpoint progress index achieved in current generation
  public currentGenerationBestFitness: number = 0; // Best fitness in current generation
  public lastSnapshotFitness: number[] = [];     // Track fitness thresholds for brain snapshotting per car
  public carGenerationLaps: number[] = [];       // Completed laps count in current generation per car
  public carCheckpointsInRun: number[] = [];     // Continuous checkpoints passed in current run per car
  public carMaxProgress: number[] = [];          // Maximum cumulative checkpoint progress achieved in current gen per car
  public lastCarCheckpointIdx: number[] = [];    // Last seen checkpoint index per car for advancement detection

  // Respawn Offspring Mutation Parameters
  public respawnMutationEnabled: boolean = false;
  public respawnMutationRate: number = 0.01;     // Probability of weight mutation on individual car respawn
  public respawnMutationStrength: number = 0.02; // Perturbation strength for mutated weights on respawn

  /** Every car is identified by its colour, so team-mates use two shades of the team colour. */
  public static readonly F1_TEAMS: F1TeamDef[] = [
    { teamName: 'Scuderia Ferrari', carName: 'SF-24', driverName: 'Charles Leclerc', color: '#E10600' },
    { teamName: 'Mercedes-AMG Petronas', carName: 'W15', driverName: 'Lewis Hamilton', color: '#00D2BE' },
    { teamName: 'Red Bull Racing', carName: 'RB20', driverName: 'Max Verstappen', color: '#3671C6' },
    { teamName: 'McLaren F1 Team', carName: 'MCL38', driverName: 'Lando Norris', color: '#FF8000' },
    { teamName: 'Aston Martin Aramco', carName: 'AMR24', driverName: 'Fernando Alonso', color: '#229971' },
    { teamName: 'BWT Alpine F1', carName: 'A524', driverName: 'Pierre Gasly', color: '#0090FF' },
    { teamName: 'Stake Kick Sauber', carName: 'C44', driverName: 'Valtteri Bottas', color: '#52E252' },
    { teamName: 'Visa Cash App RB', carName: 'VCARB 01', driverName: 'Daniel Ricciardo', color: '#6692FF' },
    { teamName: 'MoneyGram Haas F1', carName: 'VF-24', driverName: 'Nico Hülkenberg', color: '#B6BABD' },
    { teamName: 'Williams Racing', carName: 'FW46', driverName: 'Alex Albon', color: '#005AFF' },
    { teamName: 'Scuderia Ferrari', carName: 'SF-24', driverName: 'Carlos Sainz', color: '#FF5A4E' },
    { teamName: 'Mercedes-AMG Petronas', carName: 'W15', driverName: 'George Russell', color: '#7FF0E4' },
    { teamName: 'Red Bull Racing', carName: 'RB20', driverName: 'Sergio Pérez', color: '#1E3F8A' },
    { teamName: 'McLaren F1 Team', carName: 'MCL38', driverName: 'Oscar Piastri', color: '#FFB066' },
    { teamName: 'Aston Martin Aramco', carName: 'AMR24', driverName: 'Lance Stroll', color: '#5FD3A9' },
    { teamName: 'BWT Alpine F1', carName: 'A524', driverName: 'Esteban Ocon', color: '#FF87BC' },
    { teamName: 'Stake Kick Sauber', carName: 'C44', driverName: 'Zhou Guanyu', color: '#2E8B2E' },
    { teamName: 'Visa Cash App RB', carName: 'VCARB 01', driverName: 'Yuki Tsunoda', color: '#A9C1FF' },
    { teamName: 'MoneyGram Haas F1', carName: 'VF-24', driverName: 'Kevin Magnussen', color: '#E8E8E8' },
    { teamName: 'Williams Racing', carName: 'FW46', driverName: 'Logan Sargeant', color: '#64C4FF' },
  ];
  public static readonly MAX_CARS = Population.F1_TEAMS.length;
  static readonly COLORS: readonly string[] = Population.F1_TEAMS.map(t => t.color);

  /** Team of the car in slot `i`: the first entry of its team in F1_TEAMS (its pit crew and box). */
  static teamIndexOf(i: number): number {
    const teams = Population.F1_TEAMS, name = teams[i % teams.length].teamName;
    return teams.findIndex(t => t.teamName === name);
  }

  /** `settings` apply before the cars are built: the field starts with them, never with the defaults. */
  constructor(size: number = Population.MAX_CARS, track: Track, rayCount: number = 25, topology: TopologySpecifier = 'Standard', settings: PopulationSettings = {}) {
    this.supervisor = new TrainingSupervisor(Population.MIN_MUTATION_RATE, Population.MAX_SHAKE_RATE);
    this.populationSize = Math.min(Population.MAX_CARS, Math.max(1, size));
    this.rayCount = settings.rayCount ?? rayCount;
    this.topology = settings.topology ?? topology;
    if (typeof settings.mutationRate === 'number' && Number.isFinite(settings.mutationRate)) this.mutationRate = settings.mutationRate;
    if (typeof settings.startingFuelKg === 'number' && Number.isFinite(settings.startingFuelKg)) this.startingFuelKg = settings.startingFuelKg;
    this.driverPressure = normalizePressure(settings.driverPressure ?? 0);
    if (settings.supervisorMode) this.supervisor.mode = settings.supervisorMode;
    this.setups = clampSetups(settings.carSetups, Population.COLORS);
    this.initPopulation(track);
  }

  private setups: CarSetups = {};
  /**
   * Setups that differ from the calibrated car, by driver colour. The field owns them, so every car
   * built for a driver (new generation, inputs, network or field size) gets that driver's setup.
   */
  get carSetups(): Readonly<CarSetups> { return this.setups; }

  setCarSetup(color: string, setup: Partial<CarSetup>): void {
    this.setCarSetups({ ...this.setups, [color]: setup });
  }

  /** Replaces all setups. A lap already under way is then driven on two setups: it evaluates nothing. */
  setCarSetups(setups: unknown): void {
    this.setups = clampSetups(setups, Population.COLORS);
    for (const car of this.cars) if (this.fitSetup(car) && car.lapTime > 0) car.lapCompromised = true;
  }

  private fitSetup(car: Car): boolean { return car.applySetup(this.setups[car.color] ?? DEFAULT_SETUP); }

  /**
   * A full field with the session's settings, so a new track, a clean slate or an island
   * never falls back to the defaults (mutation rate, fuel, driver pressure).
   */
  static create(track: Track, settings: PopulationSettings = {}): Population {
    return new Population(settings.carCount ?? Population.MAX_CARS, track, settings.rayCount, settings.topology, settings);
  }

  public resetGenerationCounters(track?: Track): void {
    this.generationTimer = 0;
    this.stagnationTimer = 0;
    this.graceTimer = 0;
    this.isGracePeriodActive = false;
    this.allDeadTimer = 0;
    this.generationMaxLaps = 0;
    this.generationMaxProgress = 0;
    this.currentGenerationBestFitness = 0;
    this.lastSnapshotFitness = new Array(this.populationSize).fill(0);
    this.carGenerationLaps = new Array(this.populationSize).fill(0);
    this.carCheckpointsInRun = new Array(this.populationSize).fill(0);
    this.carMaxProgress = new Array(this.populationSize).fill(0);
    this.lastCarCheckpointIdx = new Array(this.populationSize).fill(0);

    if (track && track.checkpoints && track.checkpoints.length > 0) {
      for (let i = 0; i < this.populationSize; i++) {
        const slot = track.getGridSlot(i);
        this.lastCarCheckpointIdx[i] = (slot.checkpointIdx + 1) % track.checkpoints.length;
      }
    } else if (this.cars && this.cars.length > 0) {
      for (let i = 0; i < Math.min(this.populationSize, this.cars.length); i++) {
        this.lastCarCheckpointIdx[i] = this.cars[i].currentCheckpointIdx;
      }
    }
  }

  private initPopulation(track: Track): void {
    this.cars = [];
    this.teamRecords = [];
    this.learningStats = new LearningStats();
    const baseBrain = NeuralNetwork.createTrainedDriverNetwork(this.rayCount, this.topology, track);
    for (let i = 0; i < this.populationSize; i++) this.addDriver(i, track, baseBrain);
    this.setDriverPressure(this.driverPressure, true);
    this.resetGenerationCounters(track);
  }

  /** Driver `i` of the grid (team, colour, grid slot) on the seed network; the first one drives it unmutated. */
  private addDriver(i: number, track: Track, baseBrain: NeuralNetwork): void {
    const def = Population.F1_TEAMS[i % Population.F1_TEAMS.length];
    const slot = track.getGridSlot(i);
    const brain = baseBrain.clone();
    if (i > 0) {
      brain.mutate(0.04, 0.10);
    }

    this.teamRecords.push({
      teamName: def.teamName,
      carName: def.carName,
      driverName: def.driverName,
      color: def.color,
      bestBrain: brain.clone(),
      bestFitness: 0,
      bestLapTime: null,
      recentLaps: [],
      bestLapSplits: [null, null, null, null],
      lastLapTime: null,
      avgSpeed: 0,
      topSpeed: 0,
      fuelRemaining: this.startingFuelKg,
      lapsCount: 0,
      stagnationCounter: 0,
      currentMutationRate: this.mutationRate,
    });

    const car = new Car(
      slot.pos,
      slot.heading,
      brain,
      def.color,
      `${def.driverName} (${def.carName})`,
      this.startingFuelKg,
      this.rayCount
    );
    this.fitSetup(car);
    car.teamIndex = Population.teamIndexOf(i);
    car.lineSearchSeed = i;
    car.lineSearch = new LineSearch(i);
    car.lineSearchByPressure.set(0, car.lineSearch);
    car.lineNet = new LineNet(distillLineNetwork(this.rayCount, track));
    car.lineNetByPressure.set(0, car.lineNet);
    car.currentCheckpointIdx = (slot.checkpointIdx + 1) % track.checkpoints.length;
    car.updateDimensionsForTrackWidth(track.width);
    this.cars.push(car);
  }

  /**
   * Changes the size of the field (1..MAX_CARS) and restarts it from the grid. Drivers past the new size
   * leave with everything they learned (the caller may keep their models); added drivers start from the
   * seed network. The grid order puts one driver of every team first.
   */
  setCarCount(count: number, track: Track): void {
    const n = clampCarCount(count);
    if (n === this.cars.length) return;
    if (n < this.cars.length) {
      this.cars.length = n;
      this.teamRecords.length = n;
    } else {
      const baseBrain = NeuralNetwork.createTrainedDriverNetwork(this.rayCount, this.topology, track);
      for (let i = this.cars.length; i < n; i++) this.addDriver(i, track, baseBrain);
    }
    this.populationSize = n;
    if (this.currentLeader && !this.cars.includes(this.currentLeader)) this.currentLeader = null;
    this.setDriverPressure(this.driverPressure, true);
    const line = this.bestRacingLine, speeds = this.leaderCheckpointSpeeds;
    this.resetPositions(track);
    this.bestRacingLine = line;
    this.leaderCheckpointSpeeds = speeds;
  }

  get aliveCount(): number {
    return this.cars.filter(c => c.isAlive).length;
  }

  /** A driver found a faster line: the team-mate evaluates it next and keeps it only if it is faster for them too. */
  private shareLine(car: Car, line: LineNet, pressure: number): void {
    const teams = Population.F1_TEAMS, index = this.cars.indexOf(car);
    if (index < 0) return;
    const team = teams[index % teams.length].teamName;
    const mate = this.cars.find((_, j) => j !== index && teams[j % teams.length].teamName === team);
    const mateLine = mate?.lineNetByPressure.get(pressure);
    if (mateLine && mateLine !== line && !mateLine.hasProposal && line.bestTime + 0.1 < mateLine.bestTime) mateLine.propose(line);
  }

  /**
   * Stagnation breaker: after this many clean laps without a personal best the driver tries a
   * stronger mutation of its record brain for one lap. A personal best keeps it, anything else
   * restores the record brain, so the record can never get worse. Repeated failures raise the
   * mutation step (up to `MAX_SHAKE_RATE`); a personal best anneals it back down.
   */
  /** Seconds of travel a car must be away from a grid slot before another car respawns there. */
  static readonly RESPAWN_CLEAR_SECONDS = 3;
  static readonly STAGNATION_LAPS = 8;
  static readonly MAX_SHAKE_RATE = 0.12;
  /** Floor of the annealed mutation rate after personal bests. */
  static readonly MIN_MUTATION_RATE = 0.025;

  private shakeBrain(car: Car, record: TeamRecord): void {
    if (!record.bestBrain) return;
    const rate = Math.max(this.mutationRate, record.currentMutationRate);
    const brain = record.bestBrain.clone();
    brain.mutate(rate, rate * 2.5);
    this.startTrial(car, record, brain);
    record.currentMutationRate = Math.min(Population.MAX_SHAKE_RATE, rate * 1.5);
  }

  /** The brain the car drives beats its team's rating: it becomes the team's record brain. */
  private acceptBrain(car: Car, record: TeamRecord, pressure: number): void {
    if (!car.brain) return;
    record.bestBrain = car.brain.clone();
    record.recentLaps.push(...car.judgedLaps);
    if (record.recentLaps.length > RECENT_LAPS) record.recentLaps.splice(0, record.recentLaps.length - RECENT_LAPS);
    // Point 3: Simulated Annealing Cooldown on an accepted brain
    record.stagnationCounter = 0;
    record.currentMutationRate = Math.max(Population.MIN_MUTATION_RATE, record.currentMutationRate * 0.85);
    this.learningStats.notePersonalBest();
    if (car.explorationTrial) this.learningStats.noteTrial('won');
    car.explorationTrial = false;
    car.safeBrainBackup = car.brain.clone();
    car.safeBrainPressure = pressure;
    car.judgedLaps = [];
  }

  /** A failed trial or a brain slower than its team's rating goes back to the record brain. */
  private revertBrain(car: Car, record: TeamRecord, pressure: number): void {
    if (!record.bestBrain) return;
    if (car.explorationTrial) this.learningStats.noteTrial('lost');
    else {
      record.stagnationCounter++;
      this.learningStats.noteRevert();
    }
    car.explorationTrial = false;
    car.brain = record.bestBrain.clone();
    car.safeBrainBackup = record.bestBrain.clone();
    car.safeBrainPressure = pressure;
    car.replayBuffer = [];
    car.replayStepTimer = 0;
  }

  /** The car drives `brain` until its verdict: beating the team's rating keeps it, anything else restores the record brain. */
  startTrial(car: Car, record: TeamRecord, brain: NeuralNetwork): void {
    if (!record.bestBrain) return;
    car.brain = brain;
    // A respawn or a failed lap restores the proven brain, never the trial.
    car.safeBrainBackup = record.bestBrain.clone();
    car.explorationTrial = true;
    car.replayBuffer = [];
    car.replayStepTimer = 0;
    record.stagnationCounter = 0;
    this.learningStats.noteTrial('start');
  }

  recordLap(lapEvent: LapFinishEvent, car: Car, isPlayer: boolean = false, track?: Track): void {
    if (car.pressureLearningBlocked) lapEvent = {...lapEvent, compromised: true};
    const fuelUsed = lapEvent.fuelUsed;
    if (typeof fuelUsed === 'number' && fuelUsed > 0 && Number.isFinite(fuelUsed)) {
      this.fuelPerLap = this.fuelPerLap === null ? fuelUsed : this.fuelPerLap + (fuelUsed - this.fuelPerLap) * 0.05;
    }
    const lapPressure = lapEvent.pressure ?? car.driverPressure;
    if (!this.isRaceMode && !isPlayer) {
      car.lineSearchByPressure.get(lapPressure)?.finish(lapEvent.lapTime, !lapEvent.compromised);
      const lineNet = car.lineNetByPressure.get(lapPressure);
      if (lineNet?.finish(lapEvent.lapTime, !lapEvent.compromised)) this.shareLine(car, lineNet, lapPressure);
    }
    const stats = isPlayer ? null : this.learningStats;
    if (lapEvent.compromised) {
      stats?.noteLap(lapEvent.lapTime, 'compromised');
      const record = this.teamRecords.find(r => r.color === car.color);
      if (record) { record.lapsCount++; record.lastLapTime = lapEvent.lapTime; }
      return; // Race timing counts it; contaminated performance never evaluates a brain.
    }
    if (!this.globalBestLap || lapEvent.lapTime < this.globalBestLap) {
      this.globalBestLap = lapEvent.lapTime;
      if (lapEvent.trajectory.length > 5) {
        this.bestRacingLine = [...lapEvent.trajectory];
        // Trajectory samples and checkpoints have different spacing. Index
        // coaching by the checkpoint's actual position, not sample number.
        this.leaderCheckpointSpeeds = track ? track.checkpoints.map(checkpoint => {
          let nearest = lapEvent.trajectory[0];
          let distance = Infinity;
          for (const point of lapEvent.trajectory) {
            const candidate = (point.x - checkpoint.center.x) ** 2 + (point.y - checkpoint.center.y) ** 2;
            if (candidate < distance) { distance = candidate; nearest = point; }
          }
          return nearest.speed;
        }) : [];
      }
    }

    stats?.noteLap(lapEvent.lapTime, lapEvent.yellow ? 'yellow' : 'clean');
    const t = this.teamRecords.find(r => r.color === car.color);
    if (t) {
      t.lapsCount++;
      t.lastLapTime = lapEvent.lapTime;
      const newConditions = !this.isRaceMode && (t.bestLapConditions ?? 'dry') !== this.conditions;
      // The first lap, a lap in new conditions or a faster lap at another driver pressure starts the team afresh:
      // the laps behind its rating were driven in something no longer comparable.
      const baseline = !t.bestLapTime || newConditions || (lapEvent.lapTime < t.bestLapTime && (t.bestLapPressure ?? 0) !== lapPressure);
      if (!t.bestLapTime || baseline || lapEvent.lapTime < t.bestLapTime) {
        // The team's lap record: tables and race timing only, it never picks a brain (see TeamRating.ts).
        t.bestLapTime = lapEvent.lapTime;
        t.bestLapPressure = lapPressure;
        t.bestLapConditions = this.conditions;
        car.bestLapPressure = lapPressure;
        t.bestLapSplits = [...car.bestLapSplits];
        t.avgSpeed = lapEvent.avgSpeed;
        t.topSpeed = lapEvent.maxSpeed;
        t.fuelRemaining = lapEvent.fuelRemaining;
      }
      if (car.judgedBrain !== car.brain) { car.judgedBrain = car.brain; car.judgedLaps = []; }
      if (baseline) {
        t.recentLaps = lapEvent.yellow ? [] : [lapEvent.lapTime];
        car.judgedLaps = [];
        // The first lap in new conditions only starts the rating afresh; the proven brain stays.
        if (car.brain && !(newConditions && t.bestBrain)) this.acceptBrain(car, t, lapPressure);
        else car.judgedLaps = [];
      } else if (lapEvent.yellow) {
        // Someone else's wreck slowed this lap: it neither rates the team nor judges a brain.
      } else if ((t.bestLapPressure ?? 0) === lapPressure && t.bestBrain && car.brain) {
        const rating = teamRating(t);
        const degraded = degradedLap(t, lapEvent.lapTime);
        // The lap rates the team only once its brain is accepted: laps of a brain that goes back would
        // drag the rating towards it, and a slower brain would then pass more easily.
        car.judgedLaps.push(lapEvent.lapTime);
        if (degraded) {
          // PERFORMANCE GUARD: a brain this far off the team's usual pace goes back to the record brain at once.
          this.revertBrain(car, t, lapPressure);
        } else if (car.judgedLaps.length >= JUDGE_LAPS) {
          if (rating === null || median(car.judgedLaps) < rating) this.acceptBrain(car, t, lapPressure);
          else this.revertBrain(car, t, lapPressure);
        } else if (!car.explorationTrial) {
          t.stagnationCounter++;
        }
      }
      if (!this.isRaceMode && !isPlayer && t.bestBrain && !car.explorationTrial && (t.bestLapPressure ?? 0) === lapPressure
        && t.stagnationCounter >= Population.STAGNATION_LAPS) this.shakeBrain(car, t);
    }

    // Record learning history point for the live progress chart
    this.learningHistory.push({
      time: Date.now(),
      bestLap: this.globalBestLap || lapEvent.lapTime,
      avgLap: lapEvent.lapTime,
      teamColor: car.color,
    });
    if (this.learningHistory.length > 50) {
      this.learningHistory.shift();
    }

    const newEntry: LapLeaderboardEntry = {
      id: car.id,
      rank: 1,
      lapTime: lapEvent.lapTime,
      lastLapTime: lapEvent.lapTime,
      avgSpeed: lapEvent.avgSpeed,
      topSpeed: lapEvent.maxSpeed,
      fuelRemaining: lapEvent.fuelRemaining,
      driverName: isPlayer ? 'KIEROWCA (GRACZ)' : car.driverName,
      carColor: car.color,
      generation: this.generation,
      isPlayer,
      hasFinishedLap: true,
    };

    const existingTop = this.top5Laps.find(e => e.driverName === newEntry.driverName || e.carColor === newEntry.carColor);
    if (!existingTop || newEntry.lapTime < existingTop.lapTime) {
      this.top5Laps = this.top5Laps.filter(e => e.driverName !== newEntry.driverName && e.carColor !== newEntry.carColor);
      this.top5Laps.push(newEntry);
      this.top5Laps.sort((a, b) => a.lapTime - b.lapTime);
      this.top5Laps.forEach((entry, idx) => {
        entry.rank = idx + 1;
      });
    }
  }

  get teamStandings(): LapLeaderboardEntry[] {
    const list: LapLeaderboardEntry[] = this.teamRecords.map((t, idx) => {
      const car = this.cars.find(c => c.color === t.color) || this.cars[idx];
      const hasLap = typeof t.bestLapTime === 'number' && t.bestLapTime > 0;
      return {
        id: car ? car.id : idx,
        rank: 1,
        lapTime: hasLap ? t.bestLapTime! : 0,
        lastLapTime: typeof t.lastLapTime === 'number' ? t.lastLapTime : (car && typeof car.lastLapTime === 'number' ? car.lastLapTime : null),
        avgSpeed: t.avgSpeed,
        topSpeed: t.topSpeed,
        fuelRemaining: t.lapsCount ? Math.round(t.fuelRemaining * 10) / 10 : this.startingFuelKg,
        driverName: `${t.driverName} (${t.carName})`,
        carColor: t.color,
        generation: this.generation,
        hasFinishedLap: hasLap,
        bestLapPressure: t.bestLapPressure ?? 0,
      };
    });

    list.sort((a, b) => {
      if (a.hasFinishedLap && b.hasFinishedLap) return a.lapTime - b.lapTime;
      if (a.hasFinishedLap) return -1;
      if (b.hasFinishedLap) return 1;
      return 0; // Stable initial order until a complete lap supplies a time.
    });

    list.forEach((entry, idx) => {
      entry.rank = idx + 1;
    });

    return list;
  }

  /**
   * The session champion: the team with the best rating (see `TeamRating.ts`), else before any
   * rating the team with the fastest lap if its brain is kept, else (before any lap) the team with
   * the highest fitness above zero. A single lucky lap never makes a champion once ratings exist.
   * Ties go to the first team. One pass per rule, no sort.
   */
  championRecord(): TeamRecord | null {
    let rated: TeamRecord | null = null, ratedTime = Infinity;
    for (const t of this.teamRecords) {
      const rating = t.bestBrain ? teamRating(t) : null;
      if (rating !== null && rating < ratedTime) { rated = t; ratedTime = rating; }
    }
    if (rated) return rated;
    let fastest: TeamRecord | null = null;
    for (const t of this.teamRecords) {
      if (t.bestLapTime !== null && (fastest === null || t.bestLapTime < fastest.bestLapTime!)) fastest = t;
    }
    if (fastest?.bestBrain) return fastest;
    let fittest: TeamRecord | null = null;
    for (const t of this.teamRecords) {
      if (t.bestBrain !== null && (fittest === null || t.bestFitness > fittest.bestFitness)) fittest = t;
    }
    return fittest && fittest.bestFitness > 0 ? fittest : null;
  }

  update(dt: number, track: Track, extraCars: Car[] = []): void {
    const traffic = [...this.cars, ...extraCars];
    // Every session: a crashed car stays a wreck under local yellows until the marshals clear it.
    updateRaceSafety(traffic, track, dt);
    const motion = captureMotion(traffic);
    computeWake(traffic, track);
    const laps: { car: Car; event: LapFinishEvent }[] = [];
    const aliveBefore = this.aliveBefore;
    aliveBefore.length = this.cars.length;
    for (let i = 0; i < this.cars.length; i++) aliveBefore[i] = this.cars[i].isAlive;
    let maxFitness = -Infinity;
    let leader: Car | null = null;

    // Current session champion across all teams (by lap time if available, or best partial fitness).
    const eliteRecord = this.championRecord();
    const championBrain = eliteRecord?.bestBrain ?? null;
    const eliteIndex = eliteRecord ? this.teamRecords.indexOf(eliteRecord) : -1;

    for (let i = 0; i < this.cars.length; i++) {
      const car = this.cars[i];
      const record = this.teamRecords[i];

      car.advanceDriverPressure(dt);
      if (!car.isAlive) car.coastWreck(dt, track);
      if (car.isAlive) {
        planRaceLine(car, traffic, track, dt);
        const prevCp = this.lastCarCheckpointIdx[i] ?? car.currentCheckpointIdx;
        // A rival must occupy the same local stretch, face the same direction,
        // and be ahead by at most 35 m. Nearby parallel track sections do not count.
        const tangent = track.checkpoints[car.currentCheckpointIdx]?.tangent;
        const rival = tangent ? this.cars.find(other => {
          if (other === car || !other.isAlive || other.isPitting || other.isFinishedRace || other.raceLapsCompleted !== car.raceLapsCompleted) return false;
          const indexGap = Math.abs(other.currentCheckpointIdx - car.currentCheckpointIdx);
          if (Math.min(indexGap, track.checkpoints.length - indexGap) > 2) return false;
          const offset = other.pos.sub(car.pos);
          const ahead = offset.dot(tangent);
          return ahead > 2 && ahead < 35 && Math.abs(offset.cross(tangent)) < track.width && Math.cos(other.heading - car.heading) > 0.9;
        }) : undefined;
        const eligible = !car.yellowFlag && !car.isManual && !car.isPitting && !car.wantsToPit && !car.isFinishedRace && car.speed > 12 && car.surface === 'asphalt' && !car.isSkidding && !car.incidentActive && car.recoveryTimer <= 0;
        car.battlePush.step(dt, rival?.driverName ?? null, eligible, pressureProfile(car.effectiveDriverPressure).attacks);
        car.battleOpponent = car.battlePush.opponent;
        if (car.battlePush.remaining > 0) {
          // Race timing counts; tactical assistance is not a baseline model result in the race. Training
          // still evaluates the lap (learning bookkeeping), but the expert's push is no sample to imitate.
          if (car.isRaceMode) car.lapCompromised = true;
          car.replayBuffer = [];
        }
        car.updateSensors(track, traffic);
        // Point 1: pass leader speeds for telemetry coaching, or use human player WASD input (learning enabled only in simulation step)
        let control = car.isManual ? car.manualControl : car.getAIControl(track, this.leaderCheckpointSpeeds, !this.isRaceMode);
        control = avoidTraffic(car, traffic, control, track);
        const lapEvent = car.updatePhysics(control, dt, track, traffic);

        if (lapEvent) {
          laps.push({car, event: lapEvent});
          this.carGenerationLaps[i] = (this.carGenerationLaps[i] || 0) + 1;
          if (this.carGenerationLaps[i] > this.generationMaxLaps) {
            this.generationMaxLaps = this.carGenerationLaps[i];
          }
          this.carCheckpointsInRun[i] = 0;
          this.carMaxProgress[i] = this.carGenerationLaps[i] * track.checkpoints.length;
          if (this.carMaxProgress[i] > this.generationMaxProgress) {
            this.generationMaxProgress = this.carMaxProgress[i];
          }
          // Reset stagnation na lapEvent
          this.stagnationTimer = 0;

          if (this.generationMaxLaps >= this.generationTargetLaps) {
            // Target completed laps reached by best driver! Start grace period to close trailing laps
            if (!this.isGracePeriodActive) {
              this.isGracePeriodActive = true;
              this.graceTimer = 0;
            }
          }
        }

        // Detect forward checkpoint advancement
        if (car.currentCheckpointIdx !== prevCp) {
          this.lastCarCheckpointIdx[i] = car.currentCheckpointIdx;
          this.carCheckpointsInRun[i] = (this.carCheckpointsInRun[i] || 0) + 1;

          const totalCarProgress = (this.carGenerationLaps[i] || 0) * track.checkpoints.length + this.carCheckpointsInRun[i];
          if (totalCarProgress > (this.carMaxProgress[i] || 0)) {
            this.carMaxProgress[i] = totalCarProgress;
          }
          if (totalCarProgress > this.generationMaxProgress) {
            this.generationMaxProgress = totalCarProgress;
            this.stagnationTimer = 0; // Resetuj stagnationTimer TYLKO przy nowym rekordzie checkpoint progress całej generacji!
          }
        }

        // Only update best fitness & brain if car survived physics step (not crashed)
        if (car.isAlive) {
          if (car.fitness > maxFitness) {
            maxFitness = car.fitness;
            leader = car;
          }

          if (record && !lapEvent?.compromised && !car.lapCompromised && car.fitness > record.bestFitness) {
            record.bestFitness = car.fitness;

            // Snapshot brain only upon significant progress (+300 pts), checkpoint clearing, lap completion, or initial brain
            const lastSnap = this.lastSnapshotFitness[i] ?? 0;
            const isSignificantProgress = (car.fitness - lastSnap) >= 300;
            const isCheckpoint = car.timeSinceCheckpoint === 0;
            if (record.bestLapTime === null && !car.lapCompromised && car.brain && (isSignificantProgress || isCheckpoint || !record.bestBrain)) {
              record.bestBrain = car.brain.clone();
              this.lastSnapshotFitness[i] = car.fitness;
            }
          }

          if (car.fitness > this.currentGenerationBestFitness) {
            this.currentGenerationBestFitness = car.fitness;
          }

          if (car.fitness > this.bestFitness) {
            this.bestFitness = car.fitness;
          }
        }
      } else if (!this.isRaceMode) {
        // Individual car respawn & online team learning
        car.respawnTimer -= dt;
        // A crash on a stress lap or after a scripted mistake is no verdict on the pace.
        if (!car.isManual && !car.stressLap && !car.lapIncident && car.respawnTimer > 0 && car.respawnTimer <= dt && (car.eliminationReason === 'barrier' || car.eliminationReason === 'stuck' || car.eliminationReason === 'wrong-way')) car.pace.crash();
        car.mistakes.cooldown = Math.max(0, car.mistakes.cooldown - dt);
        // The wreck stays on track (as in the race) until the marshals clear it, then the car respawns.
        if (car.respawnTimer <= 0 && car.wreckRemoved) {
          // Own grid slot first, then the nearest free one. With every slot taken the wreck leaves
          // the track while it waits: a car queued behind it may be the one holding its slot.
          // A slot is free only if no car reaches it within RESPAWN_CLEAR_SECONDS: a car released
          // at a standstill in front of the passing field is a rear-end crash waiting to happen.
          const free = (k: number) => {
            const pos = track.getGridSlot(k).pos;
            return !traffic.some(other => {
              if (other === car || !other.isAlive) return false;
              if (other.pos.dist(pos) < 6) return true;
              const ahead = gap(track, other.pos, pos);
              return ahead > 0 && ahead < 6 + other.speed * Population.RESPAWN_CLEAR_SECONDS;
            });
          };
          let slotIdx = -1;
          for (let d = 0; d <= traffic.length && slotIdx < 0; d++) {
            if (free(i + d)) slotIdx = i + d;
            else if (d > 0 && i - d >= 0 && free(i - d)) slotIdx = i - d;
          }
          if (slotIdx < 0) {
            car.wreckRemoved = true;
            car.respawnTimer = .1;
            continue;
          }
          const slot = track.getGridSlot(slotIdx);

          if (!car.isManual) {
            // Snapshot before mutation if current brain holds an unsaved peak fitness
            const peakFit = Math.max(car.fitness, car.peakFitness || 0);
            if (record && !car.lapCompromised && peakFit > record.bestFitness && car.brain) {
              record.bestFitness = peakFit;
              if (record.bestLapTime === null && !car.lapCompromised) {
                record.bestBrain = car.brain.clone();
                this.lastSnapshotFitness[i] = peakFit;
              }
            }

            if (peakFit > this.currentGenerationBestFitness) {
              this.currentGenerationBestFitness = peakFit;
            }
            if (peakFit > this.bestFitness) {
              this.bestFitness = peakFit;
            }

            // Prawdziwy elitaryzm: slot globalnego mistrza (PB okrążenia lub najwyższy bestFitness)
            // przy respawnie zachowuje czysty, niemutowany mózg jako nienaruszony punkt odniesienia (próba bazowa).
            const isEliteSlot = (eliteIndex >= 0 && i === eliteIndex && championBrain !== null);

            // Po respawnie bolid zachowuje czysty sprawdzony mózg
            const baseBrain = record?.bestBrain || championBrain || car.brain;
            const newBrain: NeuralNetwork = baseBrain
              ? baseBrain.clone()
              : NeuralNetwork.createTrainedDriverNetwork(this.rayCount, this.topology, track);

            // Tylko jeśli respawnMutationEnabled jest true (i nie jest to slot elity bazowej), zastosuj mikro-mutację
            if (this.respawnMutationEnabled && !isEliteSlot) {
              newBrain.mutate(this.respawnMutationRate, this.respawnMutationStrength);
            }

            car.brain = newBrain;
            car.explorationTrial = false;
            car.safeBrainBackup = newBrain.clone();
            car.safeBrainPressure = record?.bestBrain ? record.bestLapPressure ?? 0 : eliteRecord?.bestLapPressure ?? 0;
            car.replayBuffer = [];
            car.replayStepTimer = 0;
          }

          const nextCpIdx = (slot.checkpointIdx + 1) % track.checkpoints.length;
          const mistakeCooldown = car.mistakes.cooldown;
          car.reset(slot.pos, slot.heading, true, nextCpIdx);
          // Any race load, from the start of a race to its last laps: the network meets every car mass.
          if (!car.isManual) car.fuelKg = trainingFuelKg(this.fuelPerLap ?? track.totalLength * FUEL_PER_METRE, random);
          car.lapStartFuel = car.fuelKg;
          car.mistakes.cooldown = mistakeCooldown;
          car.updateDimensionsForTrackWidth(track.width);
          car.isAlive = true;
          // Respawning is a placement, not motion through the entire circuit.
          motion.set(car, {pos: car.pos.clone(), heading: car.heading});

          // Crash/respawn resilience: reset run-specific counters for this individual car,
          // preserving the generation's global best records and progress.
          this.carCheckpointsInRun[i] = 0;
          this.lastCarCheckpointIdx[i] = nextCpIdx;
        }
      }
    }

    if (motion) resolveTraffic(this.cars, motion);
    for (let i = 0; i < this.cars.length; i++) {
      const car = this.cars[i];
      if (aliveBefore[i] && !car.isAlive && !car.isManual) this.learningStats.noteCrash(car);
    }
    for (const {car, event} of laps) {
      this.recordLap({...event, compromised: event.compromised || car.lapCompromised}, car, car.isManual, track);
      this.onLapCompleted?.(car, event);
    }

    this.currentLeader = leader || this.cars.find(c => c.isAlive) || this.cars[0];

    // Automatic generation completion in training mode
    if (!this.isRaceMode && this.autoEvolutionEnabled) {
      this.generationTimer += dt;
      const hasCompletedLapInGen = this.generationMaxLaps >= 1;
      const aliveCount = this.aliveCount;

      if (aliveCount === 0) {
        this.allDeadTimer += dt;
      } else {
        this.allDeadTimer = 0;
      }

      // 1. Awaryjne zakończenie przy śmierci wszystkich aut (działa przed i po 1. okrążeniu)
      const isAllDeadEmergency = this.allDeadTimer >= this.allDeadMaxTime && this.generationTimer >= this.generationMinTime;
      if (isAllDeadEmergency) {
        this.evolve(track, true);
        return;
      }

      // 2. Sprawdzenie stagnacji:
      // Mierzy czas od ostatniego nowego rekordu globalnego postępu checkpointów w generacji (zarówno przed, jak i po 1. okrążeniu).
      // Stagnacja resetuje się tylko, gdy dowolne auto pobije dotychczasowy rekord generacji (generationMaxProgress)
      // lub ukończy okrążenie (lapEvent). Postęp jest porównywany względem rekordu generacji, a nie bieżącego powrotu po respawnie.
      this.stagnationTimer += dt;
      const isStagnatedEmergency = this.stagnationTimer >= this.stagnationMaxTime && this.generationTimer >= this.generationMinTime;
      if (isStagnatedEmergency) {
        this.evolve(track, true);
        return;
      }

      // 2. Warunki uruchomienia Grace Period lub zakończenia
      // Twardy timeout po 300s symulacyjnych w obu fazach (przed i po 1st lap), cel: 3 ukończone okrążenia po 1. lapie
      const timeoutReached = this.generationTimer >= this.generationMaxTimeBeforeFirstLap;
      const targetReached = hasCompletedLapInGen && this.generationMaxLaps >= this.generationTargetLaps;

      if (targetReached || timeoutReached) {
        if (!this.isGracePeriodActive) {
          this.isGracePeriodActive = true;
          this.graceTimer = 0;
        }
      }

      // 3. Obsługa okresu łaski (Grace Period) - max 30s na domknięcie okrążenia, nigdy bez limitu
      if (this.isGracePeriodActive) {
        this.graceTimer += dt;

        const allLivingFinishedTarget = hasCompletedLapInGen &&
          this.cars.every(c => !c.isAlive || (this.carGenerationLaps[this.cars.indexOf(c)] || 0) >= this.generationTargetLaps);

        if (this.graceTimer >= this.graceMaxTime || aliveCount === 0 || allLivingFinishedTarget) {
          this.evolve(track, true);
          return;
        }
      }
    }
  }

  evolve(track: Track, preserveCars: boolean = false): void {
    if (this.isRaceMode) {
      return;
    }

    // 1. Update team records with best fitness & brains from this generation (final generation snapshot)
    for (let i = 0; i < this.populationSize; i++) {
      const car = this.cars[i];
      const record = this.teamRecords[i];
      if (car && record) {
        const peakFit = Math.max(car.fitness, car.peakFitness || 0);
        if (!car.lapCompromised && peakFit > record.bestFitness) {
          record.bestFitness = peakFit;
          if (record.bestLapTime === null && !car.lapCompromised && car.brain) {
            record.bestBrain = car.brain.clone();
            this.lastSnapshotFitness[i] = peakFit;
          }
        }
      }
    }

    // 2. Identify session champion brain across all drivers (PB lap if available, otherwise highest bestFitness)
    const eliteRecord = this.championRecord();
    const championBrain = eliteRecord?.bestBrain ?? null;
    const eliteTeamIndex = eliteRecord ? this.teamRecords.indexOf(eliteRecord) : -1;

    const maxRecordFitness = Math.max(...this.teamRecords.map(r => r.bestFitness), 0);
    const currentMaxFitness = Math.max(...this.cars.map(c => Math.max(c.fitness, c.peakFitness || 0)), maxRecordFitness, 0);
    if (currentMaxFitness > this.bestFitness) {
      this.bestFitness = currentMaxFitness;
    }

    this.learningStats.closeGeneration(this);

    const newCars: Car[] = [];
    const inputCount = driverInputCount(this.rayCount);

    // 3. Evolve each team's car and position on staggered 2x2 starting grid
    for (let i = 0; i < this.populationSize; i++) {
      const def = Population.F1_TEAMS[i % Population.F1_TEAMS.length];
      const record = this.teamRecords[i];
      const slot = track.getGridSlot(i);
      const existingCar = this.cars[i];
      // Automatic cycles preserve every driver, including traffic-affected laps
      // without a clean PB and dead cars awaiting their individual respawn.
      if (preserveCars && existingCar) {
        newCars.push(existingCar);
        continue;
      }

      let teamBrain: NeuralNetwork;

      const isElite = (eliteTeamIndex >= 0 && i === eliteTeamIndex && championBrain !== null);
      const baseBrain = record.bestBrain || (this.cars[i] ? this.cars[i].brain : null);

      if (isElite && championBrain) {
        // Prawdziwy elitaryzm: globalnie najlepszy znany mózg (PB okrążenia, jeśli istnieje, inaczej najwyższy bestFitness)
        // jest kopiowany 1:1 bez jakiejkolwiek mutacji do kolejnej generacji.
        teamBrain = championBrain.clone();
      } else if (baseBrain) {
        // Pełny elitaryzm zespołowy: każdy zespół ewoluuje na bazie swojego record.bestBrain
        // z łagodną mutacją (mutationRate 0.02, mutationStrength 0.05) lub łagodnym crossoverem z mistrzem, bez niszczenia wag.
        if (championBrain && random() < 0.40) {
          teamBrain = NeuralNetwork.crossover(baseBrain, championBrain);
          teamBrain.mutate(this.mutationRate, this.mutationStrength);
        } else {
          teamBrain = baseBrain.clone();
          teamBrain.mutate(this.mutationRate, this.mutationStrength);
        }
      } else {
        const layerSizes = NeuralNetwork.resolveLayerSizes(inputCount, this.topology, 3);
        teamBrain = new NeuralNetwork(layerSizes);
      }

      const newCar = new Car(
        slot.pos,
        slot.heading,
        teamBrain,
        def.color,
        `${def.driverName} (${def.carName})`,
        this.startingFuelKg,
        this.rayCount
      );
      this.fitSetup(newCar);
      newCar.teamIndex = Population.teamIndexOf(i);
      newCar.lineSearchSeed = this.cars[i]?.lineSearchSeed ?? i;
      if (this.cars[i]) newCar.pace = this.cars[i].pace;
      newCar.lineSearch = this.cars[i]?.lineSearch ?? new LineSearch(i);
      newCar.lineNet = this.cars[i]?.lineNet ?? new LineNet(distillLineNetwork(this.rayCount, track));
      newCar.lineProfile = this.cars[i]?.lineProfile ?? null;
      newCar.lineNetByPressure = this.cars[i]?.lineNetByPressure ?? new Map([[this.driverPressure, newCar.lineNet]]);
      newCar.lineSearchByPressure = this.cars[i]?.lineSearchByPressure ?? new Map([[this.driverPressure, newCar.lineSearch]]);
      newCar.driverPressure = this.driverPressure;
      newCar.setDriverPressure(this.driverPressure, true);
      newCar.bestLapPressure = record.bestLapPressure ?? 0;
      newCar.safeBrainPressure = record.bestLapPressure ?? 0;
      newCar.currentCheckpointIdx = (slot.checkpointIdx + 1) % track.checkpoints.length;
      newCar.updateDimensionsForTrackWidth(track.width);
      newCar.bestLapTime = record.bestLapTime;
      newCar.bestLapSplits = record.bestLapSplits ? [...record.bestLapSplits] : [null, null, null, null];
      newCar.lastLapTime = record.lastLapTime;
      newCar.safeBrainBackup = teamBrain.clone();
      newCars.push(newCar);
    }

    this.cars = newCars;
    this.generation++;
    this.resetGenerationCounters();
    this.currentLeader = (eliteTeamIndex >= 0 && this.cars[eliteTeamIndex]) ? this.cars[eliteTeamIndex] : this.cars[0];
    this.supervisor.review(this);
  }

  setRayCount(count: number, track: Track): void {
    this.rayCount = count;
    this.initPopulation(track);
    this.generation = 1;
    this.resetGenerationCounters(track);
    this.bestFitness = 0;
    this.globalBestLap = null;
    this.bestCarEver = null;
    this.bestRacingLine = [];
    this.top5Laps = [];
    this.learningHistory = [];
    this.leaderCheckpointSpeeds = [];
  }

  setTopology(topology: TopologySpecifier, track: Track): void {
    this.topology = topology;
    const wasRaceMode = this.isRaceMode;
    this.initPopulation(track);
    this.isRaceMode = wasRaceMode;
    this.generation = 1;
    this.resetGenerationCounters(track);
    this.bestFitness = 0;
    this.globalBestLap = null;
    this.bestCarEver = null;
    this.bestRacingLine = [];
    this.top5Laps = [];
    this.learningHistory = [];
    this.leaderCheckpointSpeeds = [];
  }

  resetPositions(track: Track): void {
    this.resetGenerationCounters(track);
    for (let i = 0; i < this.cars.length; i++) {
      const slot = track.getGridSlot(i);
      const nextCpIdx = (slot.checkpointIdx + 1) % track.checkpoints.length;
      this.cars[i].reset(slot.pos, slot.heading, true, nextCpIdx);
      this.cars[i].updateDimensionsForTrackWidth(track.width);
      this.cars[i].replayBuffer = [];
      this.cars[i].replayStepTimer = 0;
      if (this.cars[i].brain) {
        this.cars[i].safeBrainBackup = this.cars[i].brain!.clone();
      }
      const rec = this.teamRecords[i];
      if (rec && this.cars[i].brain && !rec.bestBrain) {
        rec.bestBrain = this.cars[i].brain!.clone();
      }
    }
    this.bestRacingLine = [];
    this.leaderCheckpointSpeeds = [];
  }

  resetAll(track: Track): void {
    this.fuelPerLap = null;
    this.learningStats = new LearningStats();
    const baseBrain = NeuralNetwork.createTrainedDriverNetwork(this.rayCount, this.topology, track);
    for (let i = 0; i < this.cars.length; i++) {
      const slot = track.getGridSlot(i);
      const brain = baseBrain.clone();
      if (i > 0) brain.mutate(0.04, 0.10);
      this.cars[i].brain = brain;
      const nextCpIdx = (slot.checkpointIdx + 1) % track.checkpoints.length;
      this.cars[i].reset(slot.pos, slot.heading, true, nextCpIdx);
      this.cars[i].updateDimensionsForTrackWidth(track.width);
      this.cars[i].bestLapTime = null;
      this.cars[i].bestLapPressure = 0;
      this.cars[i].lineSearch = new LineSearch(i);
      this.cars[i].lineSearchByPressure = new Map([[this.driverPressure, this.cars[i].lineSearch!]]);
      this.cars[i].lineNet = new LineNet(distillLineNetwork(this.rayCount, track));
      this.cars[i].lineNetByPressure = new Map([[this.driverPressure, this.cars[i].lineNet!]]);
      this.cars[i].lineProfile = null;
      this.cars[i].setDriverPressure(this.driverPressure, true);
      this.cars[i].bestLapSplits = [null, null, null, null];
      this.cars[i].currentLapSplits = [null, null, null, null];
      this.cars[i].lastLapTime = null;
      if (this.teamRecords[i]) {
        this.teamRecords[i].bestBrain = brain.clone();
        this.teamRecords[i].bestFitness = 0;
        this.teamRecords[i].bestLapTime = null;
        this.teamRecords[i].recentLaps = [];
        this.teamRecords[i].bestLapSplits = [null, null, null, null];
        this.teamRecords[i].lastLapTime = null;
        this.teamRecords[i].avgSpeed = 0;
        this.teamRecords[i].topSpeed = 0;
        this.teamRecords[i].lapsCount = 0;
        this.teamRecords[i].stagnationCounter = 0;
        this.teamRecords[i].currentMutationRate = this.mutationRate;
      }
    }
    this.bestRacingLine = [];
    this.top5Laps = [];
    this.globalBestLap = null;
    this.bestFitness = 0;
    this.resetGenerationCounters(track);
    this.leaderCheckpointSpeeds = [];
    this.learningHistory = [];
  }

  resetSingleCarBrain(car: Car, track: Track): void {
    const carIdx = this.cars.indexOf(car);
    if (carIdx < 0) return;

    const baseBrain = NeuralNetwork.createTrainedDriverNetwork(this.rayCount, this.topology, track);
    if (carIdx > 0) {
      baseBrain.mutate(0.04, 0.10);
    }
    car.brain = baseBrain;
    car.replayBuffer = [];
    car.replayStepTimer = 0;
    car.baseBrakingAggression = 1.05 + random() * 0.30;
    car.brakingAggression = car.baseBrakingAggression;
    car.bestLapTime = null;
    car.bestLapSplits = [null, null, null, null];
    car.currentLapSplits = [null, null, null, null];
    car.lastLapTime = null;
    car.lapsUntilStyleShift = Math.floor(random() * 3) + 2;

    if (this.teamRecords[carIdx]) {
      const record = this.teamRecords[carIdx];
      record.bestBrain = baseBrain.clone();
      record.bestFitness = 0;
      record.bestLapTime = null;
      record.recentLaps = [];
      record.bestLapSplits = [null, null, null, null];
      record.lastLapTime = null;
      record.avgSpeed = 0;
      record.topSpeed = 0;
      record.lapsCount = 0;
      record.stagnationCounter = 0;
      record.currentMutationRate = this.mutationRate;
    }

    const slot = track.getGridSlot(carIdx);
    const nextCpIdx = (slot.checkpointIdx + 1) % track.checkpoints.length;
    car.reset(slot.pos, slot.heading, true, nextCpIdx);
    car.updateDimensionsForTrackWidth(track.width);
    if (this.carCheckpointsInRun) this.carCheckpointsInRun[carIdx] = 0;
    if (this.carGenerationLaps) this.carGenerationLaps[carIdx] = 0;
    if (this.carMaxProgress) this.carMaxProgress[carIdx] = 0;
    if (this.lastCarCheckpointIdx) this.lastCarCheckpointIdx[carIdx] = nextCpIdx;
  }

  resetBestTimes(): void {
    this.globalBestLap = null;
    this.learningStats = new LearningStats();
    this.top5Laps = [];
    this.learningHistory = [];
    this.bestRacingLine = [];
    this.bestFitness = 0;
    this.resetGenerationCounters();
    for (let i = 0; i < this.teamRecords.length; i++) {
      const rec = this.teamRecords[i];
      if (rec) {
        rec.bestFitness = 0;
        rec.bestLapTime = null;
        rec.recentLaps = [];
        rec.bestLapSplits = [null, null, null, null];
        rec.lastLapTime = null;
        rec.avgSpeed = 0;
        rec.topSpeed = 0;
        rec.lapsCount = 0;
        rec.stagnationCounter = 0;
      }
    }
    for (const car of this.cars) {
      car.fitness = 0;
      car.bestLapTime = null;
      car.lastLapTime = null;
      car.bestLapSplits = [null, null, null, null];
      car.currentLapSplits = [null, null, null, null];
      car.lastCheckpointDelta = null;
    }
  }
}
