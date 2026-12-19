import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { Car, TrajectoryPoint } from '../../physics/Car';
import { Track } from '../../track/Track';
import type { RacingLine } from '../../track/RacingLine';
import { Vector2 } from '../../math/Vector2';
import { TrackMesh } from './TrackMesh';
import { CarFleet, CarView } from './CarFleet';
import { Effects } from './Effects';
import { Overlays } from './Overlays';
import { CameraRig } from './Cameras';
import { Labels } from './Labels';
import { RaceHud } from './Hud';
import { Dashboard } from './Dashboard';
import { Textures } from './Textures';
import { Rain } from './Rain';
import { MicrophoneMarker } from './MicrophoneMarker';
import type { MicrophoneMark } from '../../ui/MicrophoneTool';
import { Look, PixelArt } from './PixelArt';
import { PixelPass } from './PixelPass';
import type { WeatherState } from '../../physics/Weather';

export interface FrameState {
  track: Track;
  cars: Car[];
  player: Car | null;
  leader: Car | null;
  selected: Car | null;
  racingLine: TrajectoryPoint[] | null;
  /** The precomputed line the drivers aim for (see RacingLine). */
  plannedLine: RacingLine | null;
  drawMode: boolean;
  /** Simulation not advancing (paused, finished session): wheels stop and no new smoke or marks. */
  frozen: boolean;
  drawing: { points: Vector2[]; mouse: Vector2 | null; anchor: Vector2 | null } | null;
  raceState: string;
  startLights: number;
  winner: string | null;
  /** Sky, rain and the water on the track. */
  weather: WeatherState;
  /** The trackside microphone, if one stands or is being placed. Read once the camera has moved: a dragged one follows it. */
  microphone: () => MicrophoneMark | null;
}

/** Sun direction (towards the light): high afternoon sun from the upper left of the top view. */
const SUN = new THREE.Vector3(-0.45, 1, -0.35).normalize();
const SHADOW_MAP = 2048;

export type SkyKind = 'day' | 'overcast' | 'night';

/** Each sky panorama and the light that goes with it (night: floodlights from above). */
const SKIES: Record<SkyKind, { file: string; sun: number; sunColor: number; hemi: number; env: number; fog: number }> = {
  day: { file: 'sky_day.webp', sun: 2.6, sunColor: 0xfff1dc, hemi: 0.9, env: 0.5, fog: 0xc4d0d7 },
  overcast: { file: 'sky_overcast.webp', sun: 1.1, sunColor: 0xe6eaee, hemi: 1.4, env: 0.7, fog: 0x989b99 },
  night: { file: 'sky_night.webp', sun: 2.6, sunColor: 0xeef2ff, hemi: 0.7, env: 0.6, fog: 0x2a2633 },
};

/** Side of one block of the pixel look (CSS pixels): finer on the map, where the whole circuit is in view. */
const PIXEL = { near: 3, map: 2, mapBelowZoom: 4 };
/** Haze of the pixel skies: the colour of their hills. */
const PIXEL_FOG: Record<SkyKind, number> = { day: 0x9cc6da, overcast: 0x9aa5ab, night: 0x2a2448 };

/** Cloud cover above which a day sky turns overcast, and below which it clears again. */
const OVERCAST_ON = 0.65, OVERCAST_OFF = 0.55;

/**
 * The 3D view of the circuit: Three.js scene with PBR materials, a shadow-casting sun that
 * follows the camera, a sky panorama for the backdrop and reflections, the instanced car fleet,
 * particles and the HTML label/HUD layers. Geometry is procedural; see Textures for the maps.
 * The pixel look swaps the maps and the car model (PixelArt, VoxelCar) and shows the scene in
 * large blocks (PixelPass); the simulation and the cameras are the same in both.
 */
export class SceneRenderer {
  showSensors = true;
  showCheckpoints = false;
  showRacingLine = true;
  showCarSpeed = true;
  readonly cameras = new CameraRig();

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly sun = new THREE.DirectionalLight(0xfff1dc, 2.6);
  private readonly hemi = new THREE.HemisphereLight(0xdde8ff, 0x3b4a2c, 0.9);
  private skyKind: SkyKind | null = null;
  /** The circuit's own sky; clouds turn a day into an overcast one. */
  private circuitSky: SkyKind = 'day';
  private readonly rain = new Rain();
  private readonly skies = new Map<string, { sky: THREE.Texture; env: THREE.Texture }>();
  private look: Look = 'real';
  private readonly pixelPass = new PixelPass();
  private width = 1;
  private height = 1;
  private readonly trackMesh = new TrackMesh();
  private readonly fleet = new CarFleet();
  private readonly effects = new Effects();
  private readonly overlays = new Overlays();
  private readonly microphone: MicrophoneMarker;
  private readonly labels: Labels;
  private readonly hud: RaceHud;
  private readonly dashboard: Dashboard;
  private sky: THREE.Texture = Textures.sky();
  private readonly groundColor = new THREE.Color(0x26331f);
  private readonly fog = new THREE.Fog(0xc4d0d7, 300, 2600);
  private readonly views: CarView[] = [];
  private readonly effectCars: Car[] = [];
  private readonly focusPoint = new THREE.Vector3();
  private readonly screen = new THREE.Vector2();
  private lastTime = performance.now();
  private fitPending = false;
  private framedBounds: { minX: number; maxX: number; minY: number; maxY: number } | null = null;

  constructor(canvas: HTMLCanvasElement, private readonly overlayRoot: HTMLElement, look: Look = 'pixel') {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    const pmrem = new THREE.PMREMGenerator(this.renderer), room = new RoomEnvironment();
    this.scene.environment = pmrem.fromScene(room, 0.04).texture;
    this.scene.environmentIntensity = 0.5;
    room.dispose();
    pmrem.dispose();
    this.scene.background = this.groundColor;
    const labelLayer = document.createElement('div');
    labelLayer.className = 'label-layer';
    overlayRoot.appendChild(labelLayer);
    this.microphone = new MicrophoneMarker(labelLayer);
    this.setLook(look);
    this.setSky('day');

    this.scene.add(this.hemi);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(SHADOW_MAP, SHADOW_MAP);
    this.sun.shadow.bias = -0.0003;
    this.scene.add(this.sun, this.sun.target);

    this.scene.add(this.trackMesh.group, this.trackMesh.checkpoints, this.effects.group, this.fleet.group, this.overlays.group, this.microphone.group, this.rain.mesh);

    this.labels = new Labels(labelLayer);
    this.hud = new RaceHud(overlayRoot);
    this.dashboard = new Dashboard(overlayRoot);
  }

  /** Switches the look at once; the photo textures load when that look is first shown. */
  setLook(look: Look): void {
    this.look = look;
    this.trackMesh.setLook(look);
    this.fleet.setLook(look);
    this.effects.setLook(look);
    this.overlays.setLook(look);
    this.microphone.setLook(look);
    this.overlayRoot.classList.toggle('look-pixel', look === 'pixel');
    if (!this.skyKind) return;
    const kind = this.skyKind;
    this.skyKind = null;
    this.setSky(kind);
  }

  /** Device pixels per block of the pixel look; 0 in the realistic look. */
  private blockSize(): number {
    if (this.look !== 'pixel') return 0;
    const ppm = this.cameras.pixelsPerMetre, css = ppm !== null && ppm < PIXEL.mapBelowZoom ? PIXEL.map : PIXEL.near;
    return Math.max(1, Math.round(css * this.renderer.getPixelRatio()));
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.cameras.setViewport(width, height);
  }

  get trackBounds() { return this.trackMesh.bounds; }

  screenToWorld(sx: number, sy: number, height = 0): Vector2 | null { return this.cameras.screenToWorld(sx, sy, height); }

  /** CSS pixels of a world point, or null behind the camera. */
  worldToScreen(x: number, y: number, height: number): { x: number; y: number } | null {
    return this.cameras.worldToScreen(x, y, height, this.screen) ? { x: this.screen.x, y: this.screen.y } : null;
  }

  /** Nearest live car within `radius` CSS pixels of a screen point, for any camera. */
  pickCar(sx: number, sy: number, cars: Car[], radius = 24): Car | null {
    let best: Car | null = null, bestDist = radius;
    for (const car of cars) {
      if (!car.isAlive || !this.cameras.worldToScreen(car.pos.x, car.pos.y, 0.4, this.screen)) continue;
      const d = Math.hypot(this.screen.x - sx, this.screen.y - sy);
      if (d < bestDist) { bestDist = d; best = car; }
    }
    return best;
  }

  render(f: FrameState): void {
    const now = performance.now(), dt = Math.min(0.1, (now - this.lastTime) / 1000);
    this.lastTime = now;
    const rig = this.cameras;

    if (this.trackMesh.update(f.track)) {
      rig.setTrack(f.track);
      this.effects.clear();
      // Frame a different circuit; a width change of the same one keeps the user's view.
      this.fitPending = this.isNewLayout(this.trackMesh.bounds);
    }
    rig.setDrawMode(f.drawMode);
    if (this.fitPending && !f.drawMode) {
      rig.fit(this.trackMesh.bounds);
      this.framedBounds = { ...this.trackMesh.bounds };
      this.fitPending = false;
    }

    this.views.length = 0;
    this.effectCars.length = 0;
    if (!f.drawMode) {
      for (const car of f.cars) {
        this.views.push({ car, isLeader: car === f.leader, isPlayer: car.isManual, isSelected: car === f.selected });
        this.effectCars.push(car);
      }
      if (f.player && f.player.isAlive) {
        this.views.push({ car: f.player, isLeader: false, isPlayer: true, isSelected: f.player === f.selected });
        this.effectCars.push(f.player);
      }
    }
    const block = this.blockSize(), ratio = this.renderer.getPixelRatio();
    const grid = block ? this.pixelPass.resize(this.width * ratio, this.height * ratio, block) : { cols: 0, rows: 0 };
    rig.setPixelGrid(grid.cols, grid.rows);
    const focus = f.selected ?? (f.player?.isAlive ? f.player : null) ?? f.leader ?? f.cars[0] ?? null;
    rig.update(dt, f.drawMode ? null : focus);
    const cockpit = rig.mode === 'cockpit' && !f.drawMode ? focus : null;
    for (const view of this.views) view.isCockpit = view.car === cockpit;

    this.fleet.group.visible = !f.drawMode;
    this.fleet.update(this.views, f.frozen ? 0 : dt, rig.pixelsPerMetre);
    this.effects.group.visible = !f.drawMode;
    if (!f.drawMode) this.effects.update(this.effectCars, f.weather, dt, !f.frozen);
    this.effects.setProjection(rig.spriteScale(block ? ratio / block : ratio), rig.isPerspective);

    this.overlays.setRacingLine(this.showRacingLine && !f.drawMode ? f.racingLine : null);
    this.overlays.setPlannedLine(this.showRacingLine && !f.drawMode ? f.track : null, f.plannedLine);
    const sensorCar = this.showSensors && !f.drawMode ? (f.selected ?? f.leader) : null;
    // From the cockpit the car's own sensor rays would fill the windscreen.
    this.overlays.setSensors(sensorCar && sensorCar.isAlive && sensorCar !== cockpit ? sensorCar : null, sensorCar ? this.fleet.halfLength(sensorCar, rig.pixelsPerMetre) + 0.4 : 0);
    const badge = this.overlays.setDrawing(f.drawMode && f.drawing ? f.drawing.points : null, f.drawing?.mouse ?? null, f.drawing?.anchor ?? null);
    this.trackMesh.checkpoints.visible = this.showCheckpoints;
    const microphone = f.drawMode ? null : f.microphone();
    this.microphone.update(microphone, f.track);

    const view = this.updateSun();
    this.applyWeather(f.weather, view, f.drawMode, f.frozen ? 0 : dt);
    const perspective = rig.isPerspective;
    this.scene.background = perspective ? this.sky : this.groundColor;
    this.scene.fog = perspective ? this.fog : null;

    if (block) this.pixelPass.render(this.renderer, this.scene, rig.active, perspective ? 0 : rig.snapOffset.x * ratio, perspective ? 0 : -rig.snapOffset.y * ratio);
    else this.renderer.render(this.scene, rig.active);

    const ppm = rig.pixelsPerMetre, anyCar = this.views[0]?.car;
    const carHalf = this.look === 'pixel' && ppm && anyCar ? this.fleet.halfLength(anyCar, ppm) * ppm : 0;
    this.labels.update(rig, this.views, this.showCarSpeed, f.drawMode ? [] : this.trackMesh.staticLabels, badge, carHalf);
    this.microphone.updateOverlay(microphone, rig);
    this.hud.update(f.raceState, f.startLights, f.winner, f.drawMode, rig.pixelsPerMetre);
    this.dashboard.update(cockpit, dt);
  }

  /**
   * Setting for a circuit file from tracks/ (none: presets and drawn tracks): night races under
   * lights, a grey sky for some European rounds, a city skyline around street circuits.
   */
  setCircuit(trackFile = ''): void {
    const sky: SkyKind = /^(sg|ae|bh|sa|qa)-|las-vegas/.test(trackFile) ? 'night'
      : /^(gb|be|de|nl)-/.test(trackFile) ? 'overcast' : 'day';
    this.circuitSky = sky;
    this.setSky(sky);
    this.trackMesh.setScenery(/^(mc|sg|az|sa)-|las-vegas|miami/.test(trackFile), sky === 'night');
  }

  /**
   * Switches the lighting at once; the panorama (backdrop and reflections, in place of the studio
   * environment) follows when it has loaded. Loaded skies are kept for the next switch.
   */
  private setSky(kind: SkyKind): void {
    if (kind === this.skyKind) return;
    this.skyKind = kind;
    const look = SKIES[kind], pixel = this.look === 'pixel', key = `${this.look} ${kind}`;
    this.sun.intensity = look.sun;
    this.sun.color.set(look.sunColor);
    this.hemi.intensity = look.hemi;
    this.scene.environmentIntensity = look.env;
    this.fog.color.set(pixel ? PIXEL_FOG[kind] : look.fog);
    const show = (loaded: { sky: THREE.Texture; env: THREE.Texture }) => {
      if (this.skyKind !== kind || (this.look === 'pixel') !== pixel) return;
      this.sky = loaded.sky;
      this.scene.environment = loaded.env;
    };
    const cached = this.skies.get(key);
    if (cached) { show(cached); return; }
    const loadedSky = (sky: THREE.Texture) => {
      const pmrem = new THREE.PMREMGenerator(this.renderer);
      const loaded = { sky, env: pmrem.fromEquirectangular(sky).texture };
      pmrem.dispose();
      this.skies.set(key, loaded);
      show(loaded);
    };
    if (pixel) loadedSky(PixelArt.sky(kind));
    else Textures.skyPanorama(look.file, loadedSky);
  }

  private isNewLayout(b: { minX: number; maxX: number; minY: number; maxY: number }): boolean {
    const a = this.framedBounds;
    if (!a) return true;
    const size = Math.max(a.maxX - a.minX, a.maxY - a.minY, 1);
    const shift = Math.hypot((a.minX + a.maxX - b.minX - b.maxX) / 2, (a.minY + a.maxY - b.minY - b.maxY) / 2);
    const resize = Math.abs((b.maxX - b.minX) - (a.maxX - a.minX)) + Math.abs((b.maxY - b.minY) - (a.maxY - a.minY));
    return shift > size * 0.1 || resize > size * 0.25;
  }

  /**
   * Weather on screen: heavy cloud swaps a day sky for the overcast one and dims the sun, rain
   * falls around the focus and thickens the haze, water darkens the asphalt and makes it shine.
   * The overcast sky comes above OVERCAST_ON cloud cover and leaves below OVERCAST_OFF, so cover
   * drifting around one threshold does not swap the sky back and forth.
   */
  private applyWeather(w: WeatherState, view: number, drawMode: boolean, dt: number): void {
    const overcast = this.skyKind === 'overcast' ? w.cloud > OVERCAST_OFF : w.cloud > OVERCAST_ON;
    this.setSky(this.circuitSky === 'day' && overcast ? 'overcast' : this.circuitSky);
    const look = SKIES[this.skyKind ?? 'day'];
    const dim = this.skyKind === 'night' ? 1 - 0.15 * w.rain : 1 - 0.35 * w.cloud - 0.2 * w.rain;
    this.sun.intensity = look.sun * dim;
    this.hemi.intensity = look.hemi * (1 - 0.15 * w.rain);
    this.fog.near = 300 - 220 * w.rain;
    this.fog.far = 2600 - 1800 * w.rain;
    this.trackMesh.setWetness(w.wetness);
    this.rain.update(drawMode ? 0 : w.rain, this.focusPoint, THREE.MathUtils.clamp(view * 0.6, 20, 1200), w.windX, w.windY, dt);
  }

  /** The shadow frustum covers what is in view, so a close camera gets sharp car shadows. Returns the view size. */
  private updateSun(): number {
    const view = this.cameras.focus(this.focusPoint);
    const extent = THREE.MathUtils.clamp(view * 0.6, 30, 1400);
    const cam = this.sun.shadow.camera;
    if (cam.right !== extent) {
      cam.left = -extent; cam.right = extent; cam.top = extent; cam.bottom = -extent;
      cam.near = 1; cam.far = 3000;
      cam.updateProjectionMatrix();
      this.sun.shadow.normalBias = extent * 2 / SHADOW_MAP * 1.5;
    }
    this.sun.target.position.copy(this.focusPoint);
    this.sun.position.copy(this.focusPoint).addScaledVector(SUN, 1200);
    this.sun.target.updateMatrixWorld();
    return view;
  }
}
