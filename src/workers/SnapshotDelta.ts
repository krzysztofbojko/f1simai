import type { TrajectoryPoint } from '../physics/Car';
import type { TimingGate } from '../track/Track';

/** One point of the live learning-progress chart. */
export interface LearningPoint {
  time: number;
  bestLap: number;
  avgLap: number;
  teamColor: string;
}

/**
 * The snapshot fields that change rarely: only when a lap sets a new record, a driver finishes a lap,
 * or the track or field is reset. The worker posts a snapshot up to 60 times a second, so these are
 * posted only when they differ from the last copy sent (see `SlowFieldSender`) and `SimBridge`
 * puts the last copy back before the page sees the snapshot (see `SlowFieldCache`).
 */
export interface SlowFields {
  bestRacingLine: TrajectoryPoint[];
  leaderCheckpointSpeeds: number[];
  learningHistory: LearningPoint[];
  timingGates: TimingGate[];
}

/** What a snapshot looks like on the wire: the slow fields are present only when they changed. */
export type WithOptionalSlowFields<S extends SlowFields> = Omit<S, keyof SlowFields> & Partial<SlowFields>;

/**
 * Tells whether an array is still the one seen last time. The owners (`Population`, `Track`) replace
 * these arrays instead of editing them, except the learning history, which only gains a last entry
 * (and loses the first one at its cap); the array, its length and its last element cover both.
 */
class ArrayStamp {
  private array: readonly unknown[] | null = null;
  private length = -1;
  private last: unknown = undefined;

  /** True when `array` differs from the one seen before; the new one is remembered. */
  changed(array: readonly unknown[]): boolean {
    const last = array[array.length - 1];
    if (array === this.array && array.length === this.length && last === this.last) return false;
    this.array = array;
    this.length = array.length;
    this.last = last;
    return true;
  }
}

/** Worker side: picks the slow fields that must go into the next snapshot. */
export class SlowFieldSender {
  private readonly line = new ArrayStamp();
  private readonly speeds = new ArrayStamp();
  private readonly history = new ArrayStamp();
  private readonly gates = new ArrayStamp();

  /**
   * The slow fields that changed since the last call: all of them on the first call and after
   * anything replaced them. Every call must be followed by posting the snapshot it feeds.
   * The values are copies, as the whole snapshot used to be.
   */
  changed(source: SlowFields): Partial<SlowFields> {
    const out: Partial<SlowFields> = {};
    if (this.line.changed(source.bestRacingLine)) out.bestRacingLine = source.bestRacingLine.map(p => ({ ...p }));
    if (this.speeds.changed(source.leaderCheckpointSpeeds)) out.leaderCheckpointSpeeds = [...source.leaderCheckpointSpeeds];
    if (this.history.changed(source.learningHistory)) out.learningHistory = source.learningHistory.map(h => ({ ...h }));
    if (this.gates.changed(source.timingGates)) out.timingGates = source.timingGates.map(g => ({ ...g }));
    return out;
  }
}

/**
 * Page side: completes a posted snapshot with the slow fields of the earlier ones. An unchanged
 * field is the same array object in every snapshot, so a consumer can tell "new data" by identity.
 */
export class SlowFieldCache {
  private readonly fields: SlowFields = { bestRacingLine: [], leaderCheckpointSpeeds: [], learningHistory: [], timingGates: [] };

  complete<W extends Partial<SlowFields>>(wire: W): W & SlowFields {
    const fields = this.fields;
    if (wire.bestRacingLine) fields.bestRacingLine = wire.bestRacingLine;
    if (wire.leaderCheckpointSpeeds) fields.leaderCheckpointSpeeds = wire.leaderCheckpointSpeeds;
    if (wire.learningHistory) fields.learningHistory = wire.learningHistory;
    if (wire.timingGates) fields.timingGates = wire.timingGates;
    return Object.assign(wire, fields);
  }
}
