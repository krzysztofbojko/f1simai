/**
 * Per-car setup: what a team may change between sessions, as opposed to the physics every car
 * shares (the constants of `Car`, `Tyres` and `SimConfig`) and the construction that stays fixed.
 *
 * A setup is plain data (numbers only) so it can be stored, sent in a snapshot and compared.
 * It is applied once with `Car.applySetup`, which turns it into the car's aero coefficients; the
 * physics step never reads the setup itself. The default setup is the calibrated car: applying it
 * changes nothing, bit for bit.
 */
export interface CarSetup {
  /** Front share of brake force, 0.55..0.65; calibrated at 0.60. */
  brakeBias: number;
  /** Tyre grip scale, 0.97..1.03; medium reference is 1. */
  tyreGrip: number;
  /** Front ride height in mm, 25..40. */
  frontRideHeightMm: number;
  /** Rear ride height in mm, 45..65. */
  rearRideHeightMm: number;
  /** Front wing level, -1 (least drag) .. +1 (most downforce); 0 is the calibrated car. */
  frontWing: number;
  /** Rear wing level, same scale. */
  rearWing: number;
}

/** The allowed range of every setting. One place, so a new setting cannot skip the limits. */
export const SETUP_LIMITS: Readonly<Record<keyof CarSetup, readonly [number, number]>> = Object.freeze({
  brakeBias: Object.freeze([0.55, 0.65] as const),
  tyreGrip: Object.freeze([0.97, 1.03] as const),
  frontRideHeightMm: Object.freeze([25, 40] as const),
  rearRideHeightMm: Object.freeze([45, 65] as const),
  frontWing: Object.freeze([-1, 1] as const),
  rearWing: Object.freeze([-1, 1] as const)
});

export const DEFAULT_SETUP: Readonly<CarSetup> = Object.freeze({ brakeBias: 0.6, tyreGrip: 1, frontRideHeightMm: 30, rearRideHeightMm: 55, frontWing: 0, rearWing: 0 });

/**
 * A valid setup from anything: missing, non-numeric and non-finite settings fall back to the
 * default, the rest are clamped to their limits. Safe for stored or received data, idempotent.
 */
export function clampSetup(value: unknown): CarSetup {
  const source = (typeof value === 'object' && value !== null ? value : {}) as Partial<Record<keyof CarSetup, unknown>>;
  const setup = { ...DEFAULT_SETUP };
  for (const key of Object.keys(SETUP_LIMITS) as (keyof CarSetup)[]) {
    const raw = source[key];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    const [lo, hi] = SETUP_LIMITS[key];
    setup[key] = Math.max(lo, Math.min(hi, raw));
  }
  return setup;
}

const SETUP_KEYS = Object.freeze(Object.keys(SETUP_LIMITS) as (keyof CarSetup)[]);

export function sameSetup(a: Partial<CarSetup>, b: Partial<CarSetup>): boolean {
  return SETUP_KEYS.every(key => a[key] === b[key]);
}

/** Setups that differ from the calibrated car, by driver colour. */
export type CarSetups = Record<string, CarSetup>;

/** Valid setups of the given drivers from anything (stored or received); default ones are left out. */
export function clampSetups(value: unknown, colors: readonly string[]): CarSetups {
  const source = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const setups: CarSetups = {};
  for (const color of colors) {
    const setup = limitWingPair(source[color]);
    if (!sameSetup(setup, DEFAULT_SETUP)) setups[color] = setup;
  }
  return setups;
}

/**
 * Wing model. Each wing owns a share of the baseline car's downforce and drag (the floor and the
 * body own the rest and do not change). A full travel moves that wing's downforce by
 * +-`WING_DOWNFORCE_RANGE`; its drag follows the same factor to the power `WING_DRAG_EXPONENT`, so
 * the last steps of downforce cost more drag than the first (the marginal lift-to-drag ratio falls
 * as the wing is loaded up). Both wings fully on: about +14% downforce for +18% drag.
 */
const FRONT_WING_DOWNFORCE_SHARE = 0.18;
const REAR_WING_DOWNFORCE_SHARE = 0.22;
const FRONT_WING_DRAG_SHARE = 0.16;
const REAR_WING_DRAG_SHARE = 0.24;
const WING_DOWNFORCE_RANGE = 0.35;
const WING_DRAG_EXPONENT = 1.25;
/** What a setup does to the baseline aero. */
export interface SetupAero {
  /** Multiplier of the downforce coefficient (Cl*A). */
  downforceScale: number;
  /** Multiplier of the drag coefficient (Cd*A). */
  dragScale: number;
  /** What each wing adds to baseline downforce, as a share of the baseline coefficient. */
  frontDownforce: number;
  rearDownforce: number;
}

/**
 * Aero of a setup relative to the baseline car. A pure function; the default setup returns
 * exactly 1, 1 and zero wing contributions.
 */
export function aeroFromSetup(setup: CarSetup): SetupAero {
  const { frontWing, rearWing } = clampSetup(setup);
  if (frontWing === 0 && rearWing === 0) return { downforceScale: 1, dragScale: 1, frontDownforce: 0, rearDownforce: 0 };
  const frontDownforce = FRONT_WING_DOWNFORCE_SHARE * WING_DOWNFORCE_RANGE * frontWing;
  const rearDownforce = REAR_WING_DOWNFORCE_SHARE * WING_DOWNFORCE_RANGE * rearWing;
  const downforceScale = 1 + frontDownforce + rearDownforce;
  const dragScale = 1
    + FRONT_WING_DRAG_SHARE * ((1 + WING_DOWNFORCE_RANGE * frontWing) ** WING_DRAG_EXPONENT - 1)
    + REAR_WING_DRAG_SHARE * ((1 + WING_DOWNFORCE_RANGE * rearWing) ** WING_DRAG_EXPONENT - 1);
  return { downforceScale, dragScale, frontDownforce, rearDownforce };
}

/**
 * Until the planner models front and rear grip separately, keep wing balance from moving forward.
 * This is a temporary driver limitation, not a physical law. Keep it separate from clampSetup so
 * aeroFromSetup can still describe any raw pair for analysis and tests.
 */
export function limitWingPair(value: unknown): CarSetup {
  const setup = clampSetup(value);
  return { ...setup, frontWing: Math.min(setup.frontWing, setup.rearWing) };
}
