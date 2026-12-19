import { PHYSICS_HZ } from '../physics/SimConfig';

export type ComputeProfile = 'eco' | 'balanced' | 'performance' | 'turbo';

export interface ComputeProfileOptions {
  stepsPerTick?: number;
  snapshotIntervalMs?: number;
  headless?: boolean;
}

export interface ComputeProfileConfig {
  profile: ComputeProfile;
  /** Speed of the profile in simulated seconds per real second (a multiple of real time). */
  stepsPerTick: number;
  snapshotIntervalMs: number;
  headless: boolean;
  /** Most physics steps one worker tick may run. */
  maxSubStepsBudget: number;
}

/** The budgets below were tuned for 60 steps per simulated second; the same simulated time per tick is kept at any step rate. */
const BUDGET_REFERENCE_HZ = 60;
const budget = (stepsAtReferenceRate: number): number => Math.max(1, Math.round(stepsAtReferenceRate * PHYSICS_HZ / BUDGET_REFERENCE_HZ));

export const COMPUTE_PROFILE_PRESETS: Record<ComputeProfile, ComputeProfileConfig> = {
  eco: {
    profile: 'eco',
    stepsPerTick: 1,
    snapshotIntervalMs: 33, // ~30 Hz snapshot rate
    headless: false,
    maxSubStepsBudget: budget(15)
  },
  balanced: {
    profile: 'balanced',
    stepsPerTick: 1,
    snapshotIntervalMs: 16, // ~60 Hz full fidelity
    headless: false,
    maxSubStepsBudget: budget(200)
  },
  performance: {
    profile: 'performance',
    stepsPerTick: 5,
    snapshotIntervalMs: 33, // ~30 Hz throttled snapshots
    headless: false,
    maxSubStepsBudget: budget(250)
  },
  turbo: {
    profile: 'turbo',
    stepsPerTick: 50,
    snapshotIntervalMs: 200, // 5 Hz stats updates
    headless: true,
    maxSubStepsBudget: budget(300)
  }
};

/** A copy of the preset (an unknown name falls back to `balanced`) with the valid options applied. */
export function resolveComputeProfile(profile: ComputeProfile, options?: ComputeProfileOptions): ComputeProfileConfig {
  const config = { ...(COMPUTE_PROFILE_PRESETS[profile] || COMPUTE_PROFILE_PRESETS.balanced) };
  if (options) {
    if (typeof options.stepsPerTick === 'number' && Number.isFinite(options.stepsPerTick)) {
      // A speed multiple, capped by the tick's simulated-time budget as it was tuned (so not by the raw step count).
      const cap = Math.max(1, Math.floor(config.maxSubStepsBudget * BUDGET_REFERENCE_HZ / PHYSICS_HZ));
      config.stepsPerTick = Math.max(1, Math.min(cap, Math.round(options.stepsPerTick)));
    }
    if (typeof options.snapshotIntervalMs === 'number' && Number.isFinite(options.snapshotIntervalMs)) {
      config.snapshotIntervalMs = Math.max(10, Math.min(2000, Math.round(options.snapshotIntervalMs)));
    }
    if (typeof options.headless === 'boolean') {
      config.headless = options.headless;
    }
  }
  return config;
}
