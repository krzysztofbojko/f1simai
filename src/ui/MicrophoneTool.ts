import { MicrophoneStore, type Point } from '../audio/SoundScene';

/** Grab radius around the 26 px badge (CSS pixels); a dragged badge stays this far inside the canvas. */
const GRAB_RADIUS = 17;
const DRAG_THRESHOLD = 4;
/** A press this short (ms) without moving the mouse is a tap, even if the camera moved meanwhile. */
const TAP_TIME = 250;
/** Farther from the track than this (m) there is nothing to record; it also rejects clicks near a 3D horizon. */
const MAX_TRACK_DISTANCE = 300;

/** How the microphone looks now: `idle` while the sound comes from the car. */
export type MicrophoneState = 'normal' | 'hot' | 'preview' | 'idle';
export interface MicrophoneMark extends Point { state: MicrophoneState }

/** What the tool needs from the view; screen positions are CSS pixels from the canvas corner. */
export interface MicrophoneHost {
  /** Point at `height` metres under a screen position, or null when there is none. */
  screenToWorld(sx: number, sy: number, height: number): Point | null;
  worldToScreen(x: number, y: number, height: number): Point | null;
  /** Height (m) at which the current camera shows the badge. */
  badgeHeight(): number;
  viewSize(): { width: number; height: number };
  /** Whether a panel over the map hides a badge of this radius at this place. */
  covered(sx: number, sy: number, radius: number): boolean;
  trackPoints(): readonly { center: Point }[];
  /** Placed by the user, or removed. Not called for moving it or for changing the circuit. */
  onChange(placed: boolean): void;
}

/**
 * The trackside microphone on the map: placing, dragging and remembering it per circuit. It has no DOM
 * access; the page passes pointer events on, and a method that returns true has used the event up.
 */
export class MicrophoneTool {
  private at: Point | null = null;
  private trackId = '';
  private preview: Point | null = null;
  private placingNow = false;
  private hover = false;
  /** `sx`, `sy`: the pointer now; `dx`, `dy`: from the pointer to the centre of the badge, as it was grabbed. */
  private drag: { startX: number; startY: number; sx: number; sy: number; dx: number; dy: number; from: Point; since: number; moved: boolean } | null = null;
  private swallowClick = false;
  private readonly host: MicrophoneHost;
  private readonly store: MicrophoneStore;

  constructor(host: MicrophoneHost, store: MicrophoneStore) {
    this.host = host;
    this.store = store;
  }

  get position(): Point | null { return this.at; }
  get placing(): boolean { return this.placingNow; }
  get cursor(): string { return this.placingNow ? 'crosshair' : this.drag?.moved ? 'grabbing' : this.hover ? 'grab' : ''; }

  mark(listening: boolean): MicrophoneMark | null {
    if (this.placingNow && this.preview) return { ...this.preview, state: 'preview' };
    return this.at && { ...this.at, state: this.drag || this.hover ? 'hot' : listening ? 'normal' : 'idle' };
  }

  /** Another circuit brings back its own microphone, if it had one. */
  setTrack(trackId: string): void {
    this.cancel();
    this.hover = false;
    this.trackId = trackId;
    this.at = this.store.get(trackId);
  }

  startPlacing(): void { this.cancel(); this.placingNow = true; }

  /** Ends placing, or puts a microphone being dragged back. Returns whether there was anything to cancel. */
  cancel(): boolean {
    const active = this.placingNow || this.drag !== null;
    if (this.drag) { this.at = this.drag.from; this.swallowClick = true; this.drag = null; }
    this.placingNow = false;
    this.preview = null;
    return active;
  }

  remove(): void {
    this.cancel();
    this.hover = false;
    this.at = null;
    this.store.set(this.trackId, null);
    this.host.onChange(false);
  }

  pointerDown(sx: number, sy: number, time = performance.now()): boolean {
    this.swallowClick = false;
    const badge = this.placingNow ? null : this.badge();
    if (!this.at || !badge || !this.hits(sx, sy)) return false;
    this.drag = { startX: sx, startY: sy, sx, sy, dx: badge.x - sx, dy: badge.y - sy, from: this.at, since: time, moved: false };
    return true;
  }

  /**
   * Keeps the grabbed badge under the pointer. Called for every frame as well, once the camera has moved:
   * otherwise a microphone held still would drift away with the view.
   */
  follow(): void {
    const { drag } = this;
    if (!drag) return;
    const { host } = this, { width, height } = host.viewSize();
    const inside = (v: number, size: number) => Math.max(GRAB_RADIUS, Math.min(size - GRAB_RADIUS, v));
    const x = inside(drag.sx + drag.dx, width), y = inside(drag.sy + drag.dy, height);
    if (!host.covered(x, y, GRAB_RADIUS)) this.at = this.nearTrack(x, y, host.badgeHeight()) ?? this.at;
  }

  /** `panning`: the view is being dragged, so nothing under the cursor lights up. */
  pointerMove(sx: number, sy: number, panning: boolean): boolean {
    const { drag } = this;
    if (drag) {
      drag.sx = sx;
      drag.sy = sy;
      if (Math.hypot(sx - drag.startX, sy - drag.startY) > DRAG_THRESHOLD) drag.moved = true;
      this.follow();
      return true;
    }
    if (this.placingNow) this.preview = panning ? null : this.placeAt(sx, sy);
    else this.hover = !panning && this.hits(sx, sy);
    return false;
  }

  pointerUp(time = performance.now()): void {
    const { drag, at } = this;
    if (!drag || !at) return;
    const carried = time - drag.since > TAP_TIME && Math.hypot(at.x - drag.from.x, at.y - drag.from.y) > 0.1;
    this.swallowClick = drag.moved || carried;
    if (this.swallowClick) this.store.set(this.trackId, at);
    else this.at = drag.from;
    this.drag = null;
  }

  pointerLeave(): void { this.preview = null; this.hover = false; }

  /** A tap on the badge is not used up: there may be a car under it. */
  click(sx: number, sy: number): boolean {
    if (this.swallowClick) { this.swallowClick = false; return true; }
    if (!this.placingNow) return false;
    const spot = this.placeAt(sx, sy);
    if (!spot) return true;
    this.cancel();
    this.at = spot;
    this.store.set(this.trackId, spot);
    this.host.onChange(true);
    return true;
  }

  private badge(): Point | null {
    return this.at && this.host.worldToScreen(this.at.x, this.at.y, this.host.badgeHeight());
  }

  private hits(sx: number, sy: number): boolean {
    const badge = this.badge();
    return !!badge && Math.hypot(badge.x - sx, badge.y - sy) <= GRAB_RADIUS;
  }

  /** Ground point under the pointer, unless a panel would hide the badge, which is drawn above that point. */
  private placeAt(sx: number, sy: number): Point | null {
    const { host } = this, spot = this.nearTrack(sx, sy, 0);
    const badge = spot && host.worldToScreen(spot.x, spot.y, host.badgeHeight());
    return badge && host.covered(badge.x, badge.y, GRAB_RADIUS) ? null : spot;
  }

  private nearTrack(sx: number, sy: number, height: number): Point | null {
    const p = this.host.screenToWorld(sx, sy, height);
    const near = p && this.host.trackPoints().some(t => Math.hypot(t.center.x - p.x, t.center.y - p.y) <= MAX_TRACK_DISTANCE);
    return near ? { x: p.x, y: p.y } : null;
  }
}
