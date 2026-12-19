// Sound without a browser: when it must be silent, which cars the trackside microphone hears and how,
// and the microphone on the map (placing, dragging, one per circuit).
import { build } from 'vite';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const dir = await mkdtemp(join(tmpdir(), 'f1-sound-'));
try {
  await build({
    configFile: false, logLevel: 'silent',
    build: {
      outDir: dir, emptyOutDir: true,
      lib: {
        entry: { scene: resolve('src/audio/SoundScene.ts'), engine: resolve('src/audio/EngineSound.ts'), tool: resolve('src/ui/MicrophoneTool.ts'), controls: resolve('src/ui/SoundControls.ts'), cameras: resolve('src/rendering/three/Cameras.ts') },
        formats: ['es'], fileName: (_, name) => `${name}.mjs`,
      },
    },
  });
  const load = name => import(pathToFileURL(join(dir, `${name}.mjs`)));
  const { silenceReason, nearestCars, placeCar, audibleRpm, MicrophoneStore, HEARING_RANGE, MAX_CARS_HEARD } = await load('scene');
  const { LOOP_FILE_BYTES } = await load('engine');
  const { MicrophoneTool } = await load('tool');
  const { storedVolume } = await load('controls');
  const { CameraRig } = await load('cameras');

  const car = (id, x, y, over = {}) => ({ id, rpm: 11000, gear: 6, throttle: 1, x, y, angle: 0, speedKmh: 250, isAlive: true, ...over });

  // 1. Silence
  const heard = { muted: false, hidden: false, paused: false, raceState: 'RACING', speed: 1, profile: 'balanced', source: 'car', car: { isAlive: true } };
  const why = over => silenceReason({ ...heard, ...over });
  assert.equal(why({}), null);
  assert.equal(why({ speed: 2 }), null);
  assert.equal(why({ raceState: 'IDLE' }), null, 'training laps are heard too');
  assert.equal(why({ source: 'microphone', car: null }), null, 'the microphone needs no chosen car');
  for (const [over, reason] of [
    [{ muted: true }, 'muted'], [{ hidden: true }, 'hidden'], [{ paused: true }, 'paused'],
    [{ raceState: 'FINISHED' }, 'finished'], [{ raceState: 'QUALI_FINISHED' }, 'finished'],
    [{ speed: 5 }, 'tempo'], [{ speed: 'max' }, 'tempo'], [{ profile: 'turbo' }, 'profile'],
    [{ car: null }, 'no-car'], [{ car: { isAlive: false } }, 'car-out'],
    [{ source: 'microphone', muted: true }, 'muted'], [{ source: 'microphone', speed: 5 }, 'tempo'],
  ]) assert.equal(why(over), reason, JSON.stringify(over));

  // 2. The six nearest moving cars
  const field = Array.from({ length: 12 }, (_, i) => car(`c${i}`, (12 - i) * 20, 0));
  assert.equal(MAX_CARS_HEARD, 6);
  assert.deepEqual(nearestCars(field, { x: 0, y: 0 }).map(c => c.id), ['c11', 'c10', 'c9', 'c8', 'c7', 'c6']);
  const skipped = [car('wreck', 1, 0, { isAlive: false }), car('parked', 2, 0, { speedKmh: 0 }), car('far', HEARING_RANGE + 1, 0), car('ok', 50, 0)];
  assert.deepEqual(nearestCars(skipped, { x: 0, y: 0 }).map(c => c.id), ['ok']);
  const pair = [car('a', 100, 0), car('b', -95, 0)];
  assert.deepEqual(nearestCars(pair, { x: 0, y: 0 }, id => id === 'a', 1).map(c => c.id), ['a'], 'an almost equal car does not take over');

  // 3. Doppler, distance and sides (y grows down the screen; the top view looks up, at -90 degrees)
  const mic = { x: 0, y: 0, angle: -Math.PI / 2 };
  const coming = placeCar(car('a', -100, 5), mic), going = placeCar(car('a', 100, 5), mic);
  assert.ok(coming.doppler > 1.2 && going.doppler < 0.85, `${coming.doppler} ${going.doppler}`);
  assert.ok(Math.abs(placeCar(car('a', 0, 5), mic).doppler - 1) < 1e-9, 'no shift abeam');
  assert.ok(coming.pan < -0.5 && going.pan > 0.5, 'left on screen is left in the ears');
  const back = { ...mic, angle: Math.PI / 2 };
  assert.ok(placeCar(car('a', -100, 5), back).pan > 0.5, 'turning the view round swaps the sides');
  const gains = [10, 50, 150, 300, 390].map(x => placeCar(car('a', x, 0), mic).gain);
  assert.ok(gains.every((g, i) => i === 0 || g < gains[i - 1]) && gains[4] < 0.01 * gains[0], gains.join(' '));
  assert.equal(placeCar(car('a', HEARING_RANGE, 0), mic).gain, 0, 'no step at the edge of the range');
  const onBoard = placeCar(car('a', 500, 0), null);
  assert.deepEqual([onBoard.doppler, onBoard.pan], [1, 0]);

  // 4. The clutch drop in first gear is smoothed; gear changes and rising revs are not
  const smooth = audibleRpm(11000, 5000, true, 1 / 60);
  assert.ok(smooth > 9000 && smooth < 11000, `${smooth}`);
  assert.equal(audibleRpm(11000, 8000, false, 1 / 60), 8000);
  assert.equal(audibleRpm(8000, 9000, true, 1 / 60), 9000);

  // 5. One microphone per circuit, remembered
  const memory = new Map(), storage = { getItem: k => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, v) };
  const shape = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 80 }], other = [...shape.slice(0, 2), { x: 100, y: 90 }];
  assert.equal(MicrophoneStore.customTrackId(shape), MicrophoneStore.customTrackId(shape.map(p => ({ ...p }))));
  assert.notEqual(MicrophoneStore.customTrackId(shape), MicrophoneStore.customTrackId(other));
  for (const broken of ['nonsense', '[]', 'null', '{"gp":[1]}', '{"gp":"x"}']) {
    memory.set(MicrophoneStore.KEY, broken);
    assert.equal(new MicrophoneStore(storage).get('gp'), null, broken);
  }
  memory.clear();
  const many = new MicrophoneStore(storage);
  many.set('gp', { x: 1, y: 1 });
  for (let i = 0; i < 30; i++) many.set(`custom:3:${i}`, { x: i, y: 0 });
  assert.equal(many.get('custom:3:0'), null);
  assert.equal(many.get('custom:3:29').x, 29);
  assert.equal(many.get('gp').x, 1, 'drawn circuits never push out the real ones');
  assert.doesNotThrow(() => new MicrophoneStore(null).set('gp', { x: 1, y: 1 }));
  memory.clear();

  for (const [saved, level] of [[null, 70], ['', 70], [' ', 70], ['NaN', 70], ['x', 70], ['0', 0], ['37.5', 37.5], ['150', 100], ['-5', 0]]) {
    assert.equal(storedVolume(saved), level, `volume ${JSON.stringify(saved)}`);
  }

  // 6. The tool on a map of 2 px per metre; above screen y = 0 is sky
  const changes = [], scroll = { x: 0 }, size = { width: 6000, height: 6000 }, panel = { width: -100, height: -100 };
  const host = {
    screenToWorld: (sx, sy, height) => sy < 0 ? null : { x: sx / 2 + scroll.x, y: (sy + height * 4) / 2 },
    worldToScreen: (x, y, height) => ({ x: (x - scroll.x) * 2, y: y * 2 - height * 4 }),
    badgeHeight: () => 2,
    viewSize: () => size,
    covered: (sx, sy, radius) => sx < panel.width + radius && sy < panel.height + radius,
    trackPoints: () => [{ center: { x: 100, y: 100 } }],
    onChange: placed => changes.push(placed),
  };
  const make = () => new MicrophoneTool(host, new MicrophoneStore(storage));
  const click = (tool, x, y) => { const used = tool.pointerDown(x, y); tool.pointerUp(); return tool.click(x, y) || used; };
  const tool = make();
  tool.setTrack('gp');
  assert.equal(click(tool, 200, 200), false, 'without placing, clicks go to the cars');
  tool.startPlacing();
  tool.pointerMove(210, 200, false);
  assert.equal(tool.mark(true).state, 'preview');
  assert.equal(click(tool, 200, -20), true);
  assert.equal(click(tool, 5000, 200), true);
  assert.deepEqual([tool.position, tool.placing], [null, true], 'sky or far from the track: nothing happens');
  assert.equal(tool.cancel(), true);
  assert.deepEqual([tool.position, tool.placing, tool.mark(true)], [null, false, null]);
  tool.startPlacing();
  assert.equal(click(tool, 200, 200), true);
  assert.deepEqual([tool.position, tool.placing, changes], [{ x: 100, y: 100 }, false, [true]]);
  assert.equal(tool.mark(true).state, 'normal');
  assert.equal(tool.mark(false).state, 'idle');

  const badgeY = 192;
  tool.pointerMove(205, badgeY, false);
  assert.equal(tool.mark(true).state, 'hot');
  assert.equal(tool.pointerDown(205, badgeY), true, 'the badge is grabbed, not the map');
  tool.pointerUp();
  assert.equal(tool.click(205, badgeY), false, 'a tap on the badge may still pick a car under it');
  tool.pointerDown(205, badgeY);
  tool.pointerMove(265, badgeY + 20, false);
  assert.deepEqual(tool.position, { x: 130, y: 110 }, 'it moves with the pointer, without a jump');
  tool.cancel();
  assert.deepEqual(tool.position, { x: 100, y: 100 }, 'Esc puts it back');
  assert.equal(tool.click(265, badgeY + 20), true, 'the click that ends a drag picks nothing');
  tool.pointerDown(205, badgeY);
  tool.pointerMove(265, badgeY + 20, false);
  tool.pointerUp();
  assert.equal(tool.click(265, badgeY + 20), true);
  assert.equal(tool.click(265, badgeY + 20), false);
  assert.equal(tool.pointerDown(400, 400), false, 'elsewhere the map pans');

  // The canvas edge stops the badge, which can then be grabbed again
  const visible = make();
  visible.setTrack('gp');
  Object.assign(size, { width: 400, height: 300 });
  visible.pointerDown(260, 212);
  visible.pointerMove(900, 700, false);
  visible.pointerUp();
  assert.deepEqual(host.worldToScreen(visible.position.x, visible.position.y, 2), { x: 383, y: 283 });
  assert.equal(visible.pointerDown(383, 283), true, 'still within reach');
  visible.pointerMove(-50, -50, false);
  assert.deepEqual(host.worldToScreen(visible.position.x, visible.position.y, 2), { x: 17, y: 17 });
  visible.pointerMove(260, 212, false);
  Object.assign(panel, { width: 100, height: 60 });
  visible.pointerMove(60, 40, false);
  assert.deepEqual(host.worldToScreen(visible.position.x, visible.position.y, 2), { x: 260, y: 212 }, 'never hidden under a panel');
  Object.assign(panel, { width: -100, height: -100 });

  // Placing: the badge counts, 8 px above the pointer here, not the pointer itself
  const placed = [], hidden = new MicrophoneTool({ ...host, onChange: on => placed.push(on) }, { get: () => null, set() {} });
  hidden.setTrack('gp');
  Object.assign(panel, { width: 100, height: 60 });
  hidden.startPlacing();
  for (const [x, y] of [[60, 40], [110, 80]]) {
    hidden.pointerMove(200, 200, false);
    assert.equal(hidden.mark(true).state, 'preview');
    hidden.pointerMove(x, y, false);
    assert.equal(hidden.mark(true), null, 'no preview under a panel');
    assert.equal(click(hidden, x, y), true);
    assert.deepEqual([hidden.position, hidden.placing, placed], [null, true, []], 'nor a microphone; placing goes on');
  }
  hidden.pointerMove(110, 90, false);
  assert.equal(hidden.mark(true).state, 'preview');
  assert.equal(click(hidden, 110, 90), true);
  assert.deepEqual([hidden.position, hidden.placing, placed], [{ x: 55, y: 45 }, false, [true]]);
  Object.assign(panel, { width: -100, height: -100 });

  // The view moves while the mouse does not
  visible.pointerUp();
  const held = visible.position;
  visible.pointerDown(260, 212, 0);
  scroll.x = 10;
  visible.follow();
  assert.deepEqual(visible.position, { x: held.x + 10, y: held.y }, 'held still, it stays under the pointer');
  visible.pointerUp(100);
  assert.deepEqual(visible.position, held, 'a tap does not carry it off');
  assert.equal(visible.click(260, 212), false);
  scroll.x = 0;
  visible.pointerDown(260, 212, 0);
  scroll.x = 10;
  visible.follow();
  visible.pointerUp(1000);
  assert.deepEqual(visible.position, { x: held.x + 10, y: held.y });
  assert.equal(visible.click(260, 212), true);
  visible.follow();
  assert.deepEqual(visible.position, { x: held.x + 10, y: held.y }, 'let go, it stays in the world');
  scroll.x = 0;
  Object.assign(size, { width: 6000, height: 6000 });
  new MicrophoneStore(storage).set('gp', { x: 130, y: 110 });

  // Real cameras: the badge keeps to the pointer in both directions
  for (const mode of ['top', 'chase', 'cockpit']) {
    const rig = new CameraRig(), out = { x: 0, y: 0, set(x, y) { this.x = x; this.y = y; } };
    const driver = { heading: 0, pos: { x: 0, y: 0 }, angle: 0, pitch: 0, roll: 0, heave: 0 };
    rig.setViewport(1000, 700);
    rig.mode = mode;
    if (mode === 'cockpit') {
      rig.persp.position.set(0, 0.8, 0);
      rig.persp.lookAt(30, 0.55, 0);
      rig.persp.updateMatrixWorld();
    } else rig.update(0, driver);
    const real = new MicrophoneTool({
      screenToWorld: (sx, sy, height) => rig.screenToWorld(sx, sy, height),
      worldToScreen: (x, y, height) => rig.worldToScreen(x, y, height, out) ? { x: out.x, y: out.y } : null,
      badgeHeight: () => rig.badgeHeight, covered: () => false, viewSize: () => ({ width: 1000, height: 700 }),
      trackPoints: () => [{ center: { x: 0, y: 0 } }], onChange() {},
    }, { get: () => ({ x: 14, y: 2 }), set() {} });
    real.setTrack('gp');
    const badge = () => { rig.worldToScreen(real.position.x, real.position.y, rig.badgeHeight, out); return [out.x, out.y]; };
    const [x, y] = badge();
    assert.equal(real.pointerDown(x + 5, y - 3), true, mode);
    real.pointerMove(x + 55, y + 22, false);
    const [x2, y2] = badge();
    assert.ok(Math.hypot(x2 - x - 50, y2 - y - 25) < 0.01, `${mode}: the badge moved by ${x2 - x}, ${y2 - y}`);
  }

  tool.setTrack('oval');
  assert.equal(tool.position, null);
  const reloaded = make();
  reloaded.setTrack('gp');
  assert.deepEqual(reloaded.position, { x: 130, y: 110 }, 'it is back after a reload');
  reloaded.remove();
  assert.deepEqual([reloaded.position, reloaded.mark(true), changes], [null, null, [true, false]]);
  reloaded.setTrack('gp');
  assert.equal(reloaded.position, null);

  assert.equal((await readFile('src/audio/engine-loops.s16')).length, LOOP_FILE_BYTES);
  console.log('PASS: sound (silence, nearest cars, Doppler and sides, microphone per circuit and on the map)');
} finally {
  await rm(dir, { recursive: true, force: true });
}
