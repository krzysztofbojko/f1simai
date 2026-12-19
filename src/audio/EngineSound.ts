/**
 * F1 engine sound: one voice per car, built from pitch-following loops, plus a shared limiter.
 * The caller owns the AudioContext and feeds snapshots (30 or 60 per second) to `EngineSound.update`;
 * everything is smoothed between them. Sound only: `Math.random` here never touches the simulation.
 */
import { audibleRpm, CLEAR_AIR_HZ, placeCar, type CarSoundState, type Listener } from './SoundScene';

const IDLE_RPM = 4000;
const REV_LIMIT = 15000;
const SHIFT_CUT = 0.048;       // s, same as Car.SHIFT_CUT
const DOWNSHIFT_BLIP = 0.09;   // s
const OUTPUT_CEILING = 0.89;   // about -1 dBFS
/** Without updates for this long (a blocked page, a track change) the sound fades out instead of droning on. */
const STALL_TIME = 0.4;

/**
 * engine-loops.s16: two loops of 16-bit little-endian mono samples, throttle on and then off. Both hold
 * the same 191 whole engine cycles (720 degrees) of 655 samples, so they stay in phase.
 * They mix synthetic exhaust with "Monza track side.wav" by wandererscapes, published under CC0 1.0:
 * https://freesound.org/people/wandererscapes/sounds/410894/
 */
const LOOP_RATE = 48000;
const LOOP_SAMPLES = 191 * 655;
const LOOP_RPM = 120 * LOOP_RATE / 655;
const LOOP_GAIN = 2.02;
export const LOOP_FILE_BYTES = LOOP_SAMPLES * 2 * 2;
/** The recording is distant and dull; this brings back the rasp of a car close by: frequency in Hz, Q, gain in dB. */
const RESONANCES = [[1700, 0.7, 8], [4200, 0.7, 8]] as const;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Small deterministic generator, so the noise and the room are the same on every run. */
function noiseSource(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Piecewise linear automation that only appends events, so it never jumps and needs no cancelling. */
class Ramp {
  private end = 0;
  constructor(private readonly ctx: BaseAudioContext, private readonly param: AudioParam, private last: number, holdUntil = 0) {
    param.value = last;
    if (holdUntil) { param.setValueAtTime(last, holdUntil); this.end = holdUntil; }
  }
  to(value: number, duration: number): void {
    if (value === this.last) return;
    const start = this.ctx.currentTime + 0.005;
    if (this.end < start) { this.param.setValueAtTime(this.last, start); this.end = start; }
    this.end = Math.max(start + duration, this.end + 0.003);
    this.param.linearRampToValueAtTime(value, this.end);
    this.last = value;
  }
}

/** Exponential approach; skips changes too small to hear. */
class Glide {
  constructor(private readonly ctx: BaseAudioContext, private readonly param: AudioParam, private last: number, private readonly tau: number) { param.value = last; }
  to(value: number): void {
    if (value === this.last || (value !== 0 && Math.abs(value - this.last) <= 0.002 * Math.abs(this.last))) return;
    this.param.setTargetAtTime(value, this.ctx.currentTime, this.tau);
    this.last = value;
  }
}

interface LoopBuffers { on: AudioBuffer; off: AudioBuffer }

/** The buffers keep their own sample rate: resampling them to the context would break the loop seam. */
function decodeLoops(ctx: BaseAudioContext, file: ArrayBuffer): LoopBuffers {
  const samples = new Int16Array(file);
  const loop = (start: number) => {
    const buffer = ctx.createBuffer(1, LOOP_SAMPLES, LOOP_RATE), data = buffer.getChannelData(0);
    for (let i = 0; i < LOOP_SAMPLES; i++) data[i] = samples[start + i] / 32768;
    return buffer;
  };
  return { on: loop(0), off: loop(LOOP_SAMPLES) };
}

function createNoise(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const random = noiseSource(7);
  const buffer = ctx.createBuffer(1, Math.round(ctx.sampleRate * seconds), ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = random() * 2 - 1;
  return buffer;
}

/** Short trackside reflections (walls, grandstands), shared by all cars. */
function createRoom(ctx: BaseAudioContext): AudioBuffer {
  const buffer = ctx.createBuffer(2, Math.round(ctx.sampleRate * 0.7), ctx.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const random = noiseSource(101 + channel);
    const data = buffer.getChannelData(channel);
    const delay = Math.round(ctx.sampleRate * 0.018);
    let smooth = 0;
    for (let i = delay; i < data.length; i++) {
      const t = (i - delay) / ctx.sampleRate;
      smooth += ((random() * 2 - 1) - smooth) * 0.45;
      data[i] = smooth * Math.exp(-t / 0.14) * Math.min(1, t / 0.004);
    }
  }
  return buffer;
}

interface VoiceInput { rpm: number; load: number; turbo: number; doppler: number }

const playbackRate = (i: VoiceInput) => i.rpm / LOOP_RPM * i.doppler;
const brightness = (i: VoiceInput) => clamp((2200 + 7500 * i.load + 4000 * (i.rpm / REV_LIMIT)) * i.doppler, 400, 14000);
/** Equal-power mix of throttle on and off. */
const loopLevel = (i: VoiceInput, load: 'on' | 'off') =>
  (load === 'on' ? Math.sin(i.load * Math.PI / 2) : 0.42 * Math.cos(i.load * Math.PI / 2)) * Math.pow(i.rpm / 12000, 0.6);

/** One car: engine, gear shifts, distance, stereo position and Doppler. */
class CarVoice {
  private readonly nodes: AudioNode[] = [];
  private readonly sources: AudioScheduledSourceNode[] = [];
  private readonly loops: { load: 'on' | 'off'; rate: Ramp; level: Glide }[] = [];
  private readonly resonances: { base: number; frequency: Glide }[] = [];
  private readonly brightness: Glide;
  private readonly intake: Glide;
  private readonly intakeFrequency: Glide;
  private readonly whistle: Glide;
  private readonly whistleFrequency: Ramp;
  private readonly shift: GainNode;
  private readonly air: BiquadFilterNode;
  private readonly airCutoff: Glide;
  private readonly pan: Glide;
  private readonly level: Ramp;
  private gear: number;
  private rpm: number;
  private turbo = 0;
  private load = 0;
  private wander = 0;
  private blipUntil = 0;
  private lastTime: number;

  constructor(private readonly ctx: BaseAudioContext, loops: LoopBuffers, private readonly noise: AudioBuffer,
    dry: AudioNode, room: AudioNode, car: CarSoundState, listener: Listener | null) {
    const at = placeCar(car, listener);
    this.gear = car.gear;
    this.rpm = car.rpm;
    this.lastTime = ctx.currentTime - 0.02;
    const first: VoiceInput = { rpm: clamp(car.rpm, IDLE_RPM / 2, REV_LIMIT), load: 0, turbo: 0, doppler: at.doppler };

    const mix = this.add(ctx.createGain());
    mix.gain.value = LOOP_GAIN;
    const startAt = ctx.currentTime + 0.02, cycle = Math.floor(Math.random() * 190);
    for (const load of ['on', 'off'] as const) {
      const source = this.add(ctx.createBufferSource()), gain = this.add(ctx.createGain());
      source.buffer = loops[load];
      source.loop = true;
      source.connect(gain).connect(mix);
      source.start(startAt, cycle * 120 / LOOP_RPM);
      this.sources.push(source);
      this.loops.push({ load, rate: new Ramp(ctx, source.playbackRate, playbackRate(first), startAt), level: new Glide(ctx, gain.gain, loopLevel(first, load), 0.025) });
    }

    // Resonances stay put while the pitch moves, as in a real exhaust; only Doppler shifts them.
    let tail: AudioNode = mix;
    for (const [base, q, db] of RESONANCES) {
      const filter = this.add(ctx.createBiquadFilter());
      filter.type = 'peaking';
      filter.Q.value = q;
      filter.gain.value = db;
      tail.connect(filter);
      tail = filter;
      this.resonances.push({ base, frequency: new Glide(ctx, filter.frequency, base * at.doppler, 0.03) });
    }
    const lowpass = this.add(ctx.createBiquadFilter());
    lowpass.type = 'lowpass';
    lowpass.Q.value = 0.5;
    this.brightness = new Glide(ctx, lowpass.frequency, brightness(first), 0.03);
    const trim = this.add(ctx.createGain());
    trim.gain.value = 0.42;
    const engine = this.add(ctx.createGain());
    new Ramp(ctx, engine.gain, 0, startAt).to(1, 0.07);
    tail.connect(lowpass).connect(trim).connect(engine);

    const hiss = this.add(ctx.createBufferSource());
    hiss.buffer = noise;
    hiss.loop = true;
    const band = this.add(ctx.createBiquadFilter());
    band.type = 'bandpass';
    band.Q.value = 0.8;
    this.intakeFrequency = new Glide(ctx, band.frequency, 1500, 0.04);
    const intake = this.add(ctx.createGain());
    this.intake = new Glide(ctx, intake.gain, 0, 0.04);
    hiss.connect(band).connect(intake).connect(engine);
    hiss.start(0, Math.random() * noise.duration);

    const whistle = this.add(ctx.createOscillator());
    this.whistleFrequency = new Ramp(ctx, whistle.frequency, 900);
    const whistleGain = this.add(ctx.createGain());
    this.whistle = new Glide(ctx, whistleGain.gain, 0, 0.06);
    whistle.connect(whistleGain).connect(engine);
    whistle.start();
    this.sources.push(hiss, whistle);

    this.shift = this.add(ctx.createGain());
    this.air = this.add(ctx.createBiquadFilter());
    this.air.type = 'lowpass';
    this.air.Q.value = 0.5;
    this.airCutoff = new Glide(ctx, this.air.frequency, at.cutoff, 0.05);
    const panner = this.add(ctx.createStereoPanner());
    this.pan = new Glide(ctx, panner.pan, at.pan, 0.02);
    const level = this.add(ctx.createGain());
    this.level = new Ramp(ctx, level.gain, 0);
    engine.connect(this.shift).connect(this.air).connect(panner).connect(level);
    level.connect(dry);
    level.connect(room);
  }

  private add<T extends AudioNode>(node: T): T { this.nodes.push(node); return node; }

  update(car: CarSoundState, listener: Listener | null): void {
    const now = this.ctx.currentTime;
    const dt = clamp(now - this.lastTime, 0.004, 0.1);
    this.lastTime = now;
    const step = clamp(dt * 1.25, 0.012, 0.06);

    this.rpm = audibleRpm(this.rpm, car.rpm, car.gear === 1 && this.gear === 1, dt);
    if (car.gear > this.gear) this.cutIgnition(now);
    else if (car.gear < this.gear) this.blipUntil = now + DOWNSHIFT_BLIP;
    this.gear = car.gear;

    const wanted = clamp(now < this.blipUntil ? Math.max(car.throttle, 0.65) : car.throttle, 0, 1);
    this.load += (wanted - this.load) * (1 - Math.exp(-dt / 0.03));
    // A real engine never holds a perfectly steady speed; about 0.3% of slow drift.
    this.wander += (Math.random() * 2 - 1) * 0.012 * Math.sqrt(dt) - this.wander * Math.min(1, dt * 6);
    const rpm = clamp(this.rpm, IDLE_RPM / 2, REV_LIMIT) * (1 + this.wander);
    const turboTarget = this.load * clamp((rpm - IDLE_RPM) / 6500, 0, 1);
    this.turbo += (turboTarget - this.turbo) * (1 - Math.exp(-dt / (turboTarget > this.turbo ? 0.25 : 0.6)));

    const at = placeCar(car, listener), { load, turbo } = this, { doppler } = at;
    const input: VoiceInput = { rpm, load, turbo, doppler };
    for (const loop of this.loops) {
      loop.rate.to(playbackRate(input), step);
      loop.level.to(loopLevel(input, loop.load));
    }
    for (const r of this.resonances) r.frequency.to(r.base * doppler);
    this.brightness.to(brightness(input));
    this.intake.to(0.012 + 0.11 * load * (rpm / REV_LIMIT) ** 1.5 + 0.03 * turbo);
    this.intakeFrequency.to((900 + 2600 * rpm / REV_LIMIT) * doppler);
    this.whistle.to(0.022 * turbo ** 2);
    this.whistleFrequency.to((900 + 2300 * turbo) * doppler, Math.max(step, 0.04));
    this.level.to(at.gain, step);
    this.airCutoff.to(Math.min(at.cutoff, CLEAR_AIR_HZ));
    this.pan.to(at.pan);
  }

  private cutIgnition(now: number): void {
    const gain = this.shift.gain;
    gain.setTargetAtTime(0.12, now, 0.005);
    gain.setTargetAtTime(1, now + SHIFT_CUT, 0.008);
    // The unburnt charge lights up when the ignition returns.
    const crack = this.ctx.createBufferSource(), band = this.ctx.createBiquadFilter(), level = this.ctx.createGain();
    crack.buffer = this.noise;
    band.type = 'bandpass';
    band.frequency.value = 700;
    band.Q.value = 0.7;
    const at = now + SHIFT_CUT;
    level.gain.value = 0;
    level.gain.setValueAtTime(0, at);
    level.gain.linearRampToValueAtTime(0.35, at + 0.003);
    level.gain.setTargetAtTime(0, at + 0.004, 0.012);
    crack.connect(band).connect(level).connect(this.air);
    crack.start(at, Math.random() * (this.noise.duration - 0.2), 0.1);
    crack.onended = () => { crack.disconnect(); band.disconnect(); level.disconnect(); };
  }

  /** Fades out and frees the nodes once nothing of the fade is left to play. */
  release(seconds: number): void {
    this.level.to(0, seconds);
    let left = this.sources.length;
    for (const source of this.sources) {
      source.onended = () => { if (--left === 0) for (const node of this.nodes) node.disconnect(); };
      source.stop(this.ctx.currentTime + seconds + 0.1);
    }
  }
}

export class EngineSound {
  private readonly loops: LoopBuffers;
  private readonly noise: AudioBuffer;
  private readonly bus: GainNode;
  private readonly roomSend: GainNode;
  private readonly guard: GainNode;
  private readonly volume: Ramp;
  private readonly voices = new Map<string, CarVoice>();
  private guardedAt = -1;

  constructor(private readonly ctx: BaseAudioContext, loopFile: ArrayBuffer, volume: number) {
    this.loops = decodeLoops(ctx, loopFile);
    this.noise = createNoise(ctx, 2.7);
    this.bus = ctx.createGain();
    this.bus.gain.value = 0.9;
    this.roomSend = ctx.createGain();
    this.roomSend.gain.value = 0.22;
    const room = ctx.createConvolver();
    room.buffer = createRoom(ctx);
    const rumble = ctx.createBiquadFilter();
    rumble.type = 'highpass';
    rumble.frequency.value = 45;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -9;
    limiter.knee.value = 6;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.12;
    // Safety net behind the limiter: straight up to 0.6, then bends and never exceeds the ceiling.
    const quarter = ctx.createGain();
    quarter.gain.value = 0.25;
    const ceiling = ctx.createWaveShaper();
    const curve = new Float32Array(8193);
    for (let i = 0; i < curve.length; i++) {
      const v = (i / 4096 - 1) * 4, a = Math.abs(v), headroom = OUTPUT_CEILING - 0.6;
      curve[i] = Math.sign(v) * (a < 0.6 ? a : 0.6 + headroom * Math.tanh((a - 0.6) / headroom));
    }
    ceiling.curve = curve;
    this.guard = ctx.createGain();
    this.guard.gain.value = 0;
    const output = ctx.createGain();
    this.volume = new Ramp(ctx, output.gain, volume ** 2);
    this.bus.connect(rumble);
    this.roomSend.connect(room).connect(rumble);
    rumble.connect(limiter).connect(quarter).connect(ceiling).connect(this.guard).connect(output).connect(ctx.destination);
  }

  isPlaying(id: string): boolean { return this.voices.has(id); }

  /** Plays exactly `cars`; the ones missing from the list fade out. */
  update(cars: readonly CarSoundState[], listener: Listener | null): void {
    this.holdGuard();
    const ids = new Set(cars.map(c => c.id));
    for (const [id, voice] of this.voices) if (!ids.has(id)) { voice.release(0.15); this.voices.delete(id); }
    for (const car of cars) {
      let voice = this.voices.get(car.id);
      if (!voice) this.voices.set(car.id, voice = new CarVoice(this.ctx, this.loops, this.noise, this.bus, this.roomSend, car, listener));
      voice.update(car, listener);
    }
  }

  private holdGuard(): void {
    const now = this.ctx.currentTime, { gain } = this.guard;
    if (this.guardedAt >= 0 && now - this.guardedAt < 0.1) return;
    this.guardedAt = now;
    gain.cancelScheduledValues(now);
    gain.setTargetAtTime(1, now, 0.015);
    gain.setTargetAtTime(0, now + STALL_TIME, 0.04);
  }

  setVolume(volume: number): void { this.volume.to(clamp(volume, 0, 1) ** 2, 0.04); }
}
