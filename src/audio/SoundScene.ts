/**
 * What should be heard, without Web Audio or the DOM: when it is silent and why, which cars a trackside
 * microphone picks up, and how each of them sounds from there. Positions are in metres with y pointing
 * down, as in the simulation.
 */
import type { RaceState } from '../race/RaceSession';
import { COMPUTE_PROFILE_PRESETS, type ComputeProfile } from '../workers/ComputeProfiles';

export type SoundSource = 'car' | 'microphone';
export type SilenceReason = 'muted' | 'hidden' | 'paused' | 'finished' | 'tempo' | 'profile' | 'no-car' | 'car-out';

export interface CarSoundState {
  id: string;
  rpm: number;
  gear: number;
  throttle: number;   // 0..1
  x: number;
  y: number;
  angle: number;
  speedKmh: number;
  isAlive: boolean;
}

/** `angle` is the viewing direction; the right ear is at +90 degrees. */
export interface Listener { x: number; y: number; angle: number }

export interface Point { x: number; y: number }

/** Cars heard at once by the microphone. */
export const MAX_CARS_HEARD = 6;
/** The microphone hears nothing beyond this distance (m): about 5 s before and after a pass at full speed. */
export const HEARING_RANGE = 400;
const FADE_START = 250;
/** Faster than this the engine note no longer matches the picture. */
const MAX_AUDIBLE_RATE = 2;
const MOVING_KMH = 3;
const SPEED_OF_SOUND = 343;
export const CLEAR_AIR_HZ = 16000;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export interface SoundConditions {
  muted: boolean;
  hidden: boolean;
  paused: boolean;
  raceState: RaceState;
  speed: number | 'max';
  profile: ComputeProfile;
  source: SoundSource;
  /** The car the user picked; one selected by a camera does not count. */
  car: { isAlive: boolean } | null;
}

/** Why nothing is to be heard now, or null when the chosen source plays. */
export function silenceReason(s: SoundConditions): SilenceReason | null {
  if (s.muted) return 'muted';
  if (s.hidden) return 'hidden';
  if (s.paused) return 'paused';
  if (s.raceState === 'FINISHED' || s.raceState === 'QUALI_FINISHED') return 'finished';
  if (s.speed === 'max' || s.speed > MAX_AUDIBLE_RATE) return 'tempo';
  if (s.speed * COMPUTE_PROFILE_PRESETS[s.profile].stepsPerTick > MAX_AUDIBLE_RATE) return 'profile';
  if (s.source === 'car') {
    if (!s.car) return 'no-car';
    if (!s.car.isAlive) return 'car-out';
  }
  return null;
}

/**
 * The moving cars nearest to the listener, within hearing range. Playing cars count as 15% closer, so
 * two cars at the same distance do not keep swapping.
 */
export function nearestCars(cars: readonly CarSoundState[], at: Point, isPlaying: (id: string) => boolean = () => false, limit = MAX_CARS_HEARD): CarSoundState[] {
  const near: { car: CarSoundState; rank: number }[] = [];
  for (const car of cars) {
    const playing = isPlaying(car.id), distance = Math.hypot(car.x - at.x, car.y - at.y);
    if (!car.isAlive || car.speedKmh < (playing ? MOVING_KMH / 2 : MOVING_KMH) || distance >= HEARING_RANGE) continue;
    near.push({ car, rank: distance * (playing ? 0.85 : 1) });
  }
  return near.sort((a, b) => a.rank - b.rank).slice(0, limit).map(n => n.car);
}

export interface Placement { doppler: number; gain: number; cutoff: number; pan: number }

const ON_BOARD: Placement = { doppler: 1, gain: 0.8, cutoff: CLEAR_AIR_HZ, pan: 0 };

/** How a car sounds to a standing listener; `null` is on board: centred, no distance and no Doppler. */
export function placeCar(car: CarSoundState, listener: Listener | null): Placement {
  if (!listener) return ON_BOARD;
  const dx = car.x - listener.x, dy = car.y - listener.y;
  const distance = Math.hypot(dx, dy) || 1e-6;
  const hx = Math.cos(car.angle), hy = Math.sin(car.angle);
  const facing = -(hx * dx + hy * dy) / distance;   // 1 nose towards the listener, -1 exhaust towards the listener
  const closing = clamp(facing * car.speedKmh / 3.6, -150, 150);
  const edge = clamp((HEARING_RANGE - distance) / (HEARING_RANGE - FADE_START), 0, 1);
  return {
    doppler: SPEED_OF_SOUND / (SPEED_OF_SOUND - closing),
    // Fitted to the loudness curve of recorded passes: quick rise, slower decay behind the exhaust.
    gain: 30 / (30 + Math.max(0, distance - 5)) * (1 - 0.4 * facing) * 0.75 * edge * edge * (3 - 2 * edge),
    cutoff: clamp(CLEAR_AIR_HZ * Math.exp(-distance / 350) * (1 - 0.2 * facing), 900, CLEAR_AIR_HZ),
    pan: 0.85 * (-Math.sin(listener.angle) * dx + Math.cos(listener.angle) * dy) / Math.hypot(distance, 4),
  };
}

/**
 * Engine speed to play after `dt` seconds. Pulling away in first gear, the simulated clutch lets go at
 * once and the engine speed drops by thousands of rpm in one step; heard raw, that is a click.
 */
export function audibleRpm(last: number, rpm: number, stayedInFirstGear: boolean, dt: number): number {
  return stayedInFirstGear && rpm < last ? rpm + (last - rpm) * Math.exp(-dt / 0.08) : rpm;
}

/** Remembers one microphone per circuit. */
export class MicrophoneStore {
  static readonly KEY = 'f1_sound_microphones';
  /** Drawn circuits are known by their shape, so each redraw is a new one: only the latest few are kept. */
  private static readonly MAX_CUSTOM = 12;
  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null) {}

  /** Key of a drawn or imported circuit: another shape is another circuit. */
  static customTrackId(points: readonly Point[]): string {
    let hash = 0x811c9dc5;
    for (const p of points) for (const v of [p.x, p.y]) hash = Math.imul(hash ^ Math.round(v * 10), 0x01000193) >>> 0;
    return `custom:${points.length}:${hash.toString(36)}`;
  }

  private read(): Record<string, [number, number]> {
    try {
      const saved = JSON.parse(this.storage?.getItem(MicrophoneStore.KEY) ?? '{}');
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    } catch { return {}; }
  }

  get(trackId: string): Point | null {
    const at = this.read()[trackId];
    return Array.isArray(at) && Number.isFinite(at[0]) && Number.isFinite(at[1]) ? { x: at[0], y: at[1] } : null;
  }

  set(trackId: string, at: Point | null): void {
    const all = this.read();
    delete all[trackId];
    if (at) all[trackId] = [Math.round(at.x * 10) / 10, Math.round(at.y * 10) / 10];
    const custom = Object.keys(all).filter(id => id.startsWith('custom:'));
    for (const id of custom.slice(0, -MicrophoneStore.MAX_CUSTOM)) delete all[id];
    try { this.storage?.setItem(MicrophoneStore.KEY, JSON.stringify(all)); } catch { /* private mode or full storage: lasts until reload */ }
  }
}
