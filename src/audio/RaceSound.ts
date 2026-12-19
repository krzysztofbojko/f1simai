import loopsUrl from './engine-loops.s16?url';
import { EngineSound, LOOP_FILE_BYTES } from './EngineSound';
import { nearestCars, type CarSoundState, type Listener } from './SoundScene';

/** What to play now: one car on board, or whatever the microphone picks up. */
export type SoundScene = { car: CarSoundState } | { microphone: Listener; cars: readonly CarSoundState[] };

/** The audio device is let go after this much silence (ms): enough for the fades and the echo. */
const IDLE_MS = 1000;
const RETRY_MS = 10000;

/**
 * The page's sound output. Nothing is created or downloaded until something is to be heard, and never
 * before the user's first click or key, which browsers require.
 */
export class RaceSound {
  private ctx: AudioContext | null = null;
  private engine: EngineSound | null = null;
  private loading = false;
  private retryAt = 0;
  private quietSince = 0;
  private gesture = false;
  private scene: SoundScene | null = null;

  constructor(private volume: number) {
    // After the page's own handlers, so a click that picks a car also starts its sound.
    const onGesture = () => { this.gesture = true; if (this.scene) this.start(); };
    for (const type of ['pointerup', 'click', 'keydown']) window.addEventListener(type, onGesture);
  }

  setVolume(volume: number): void {
    this.volume = volume;
    this.engine?.setVolume(volume);
  }

  /** Call for every snapshot; `null` is silence. */
  update(scene: SoundScene | null): void {
    this.scene = scene;
    const { ctx, engine } = this;
    if (!scene) {
      if (!ctx || ctx.state !== 'running') return;
      engine?.update([], null);
      const now = performance.now();
      this.quietSince ||= now;
      if (now - this.quietSince > IDLE_MS) void ctx.suspend();
      return;
    }
    this.quietSince = 0;
    if (!ctx || !engine || ctx.state !== 'running') { this.start(); return; }
    if ('car' in scene) engine.update([scene.car], null);
    else engine.update(nearestCars(scene.cars, scene.microphone, id => engine.isPlaying(id)), scene.microphone);
  }

  private start(): void {
    if (!(navigator.userActivation?.hasBeenActive ?? this.gesture) || typeof AudioContext === 'undefined') return;
    this.ctx ??= new AudioContext();
    if (this.ctx.state !== 'running') void this.ctx.resume().catch(() => {});
    if (!this.engine && !this.loading && performance.now() >= this.retryAt) void this.load(this.ctx);
  }

  private async load(ctx: AudioContext): Promise<void> {
    this.loading = true;
    try {
      const response = await fetch(loopsUrl), file = await response.arrayBuffer();
      // A dev server answers a missing file with a page, so the status alone proves nothing.
      if (!response.ok || file.byteLength !== LOOP_FILE_BYTES) throw new Error(`HTTP ${response.status}, ${file.byteLength} B`);
      this.engine = new EngineSound(ctx, file, this.volume);
    } catch (e) {
      this.retryAt = performance.now() + RETRY_MS;
      console.warn('Nie udało się wczytać dźwięku silnika:', e);
    } finally { this.loading = false; }
  }
}
