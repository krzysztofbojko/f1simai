import * as THREE from 'three';
import type { Track } from '../../track/Track';
import { HEARING_RANGE } from '../../audio/SoundScene';
import type { MicrophoneMark } from '../../ui/MicrophoneTool';
import { icon } from '../../ui/icons';
import type { CameraRig } from './Cameras';
import { createMicrophone, disposeMicrophone } from './MicrophoneModel';
import type { Look } from './PixelArt';

/** Wider than this (CSS pixels) the range circle is left out: its edge is off screen anyway. */
const MAX_CIRCLE = 6000;

/**
 * The trackside microphone: a true-to-scale model facing the track, and over it a badge of constant
 * size, because on the map the model is smaller than a pixel. The top view also shows its range.
 */
export class MicrophoneMarker {
  readonly group = new THREE.Group();
  private model: ReturnType<typeof createMicrophone> | null = null;
  private look: Look = 'real';
  private readonly circle = document.createElement('div');
  private readonly badge = document.createElement('div');
  private track: Track | null = null;
  private x = NaN;
  private y = NaN;
  private readonly p = new THREE.Vector2();
  private readonly edge = new THREE.Vector2();

  constructor(layer: HTMLElement) {
    this.circle.className = 'mic-range';
    this.badge.className = 'mic-badge';
    this.badge.innerHTML = icon('mic');
    this.circle.hidden = this.badge.hidden = true;
    layer.append(this.circle, this.badge);
  }

  setLook(look: Look): void {
    if (look !== this.look) this.clear();
    this.look = look;
  }

  private clear(): void {
    if (!this.model) return;
    this.group.remove(this.model);
    disposeMicrophone(this.model);
    this.model = null;
  }

  update(mark: MicrophoneMark | null, track: Track): void {
    if (!mark) { this.clear(); return; }
    if (!this.model) this.group.add(this.model = createMicrophone(this.look));
    if (mark.x === this.x && mark.y === this.y && track === this.track) return;
    this.x = mark.x;
    this.y = mark.y;
    this.track = track;
    this.group.position.set(mark.x, 0, mark.y);
    let nearest = Infinity;
    for (const { center } of track.points) {
      const dx = center.x - mark.x, dy = center.y - mark.y, d = Math.hypot(dx, dy);
      if (d < nearest) { nearest = d; this.group.rotation.y = -Math.atan2(dy, dx); }
    }
  }

  /** Places the badge and the circle; after the cameras have moved. */
  updateOverlay(mark: MicrophoneMark | null, rig: CameraRig): void {
    const { badge, circle, p, edge } = this;
    badge.hidden = !mark || !rig.worldToScreen(mark.x, mark.y, rig.badgeHeight, p);
    if (mark && !badge.hidden) {
      badge.dataset.state = mark.state;
      badge.style.transform = `translate(${Math.round(p.x) - 13}px, ${Math.round(p.y) - 13}px)`;
    }
    circle.hidden = !mark || rig.isPerspective;
    if (!mark || circle.hidden) return;
    rig.worldToScreen(mark.x, mark.y, 0, p);
    rig.worldToScreen(mark.x + HEARING_RANGE, mark.y, 0, edge);
    const rx = Math.abs(edge.x - p.x);
    rig.worldToScreen(mark.x, mark.y + HEARING_RANGE, 0, edge);
    const ry = Math.abs(edge.y - p.y);
    circle.hidden = 2 * rx > MAX_CIRCLE;
    circle.dataset.state = mark.state;
    circle.style.width = `${2 * rx}px`;
    circle.style.height = `${2 * ry}px`;
    circle.style.transform = `translate(${p.x - rx}px, ${p.y - ry}px)`;
  }
}
