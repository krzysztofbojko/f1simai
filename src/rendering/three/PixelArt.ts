import * as THREE from 'three';

/**
 * Pixel-art maps: each one is painted texel by texel from a small fixed palette and sampled with
 * nearest filtering, so the texels stay square up close. No files are loaded. A fixed-seed
 * generator keeps them identical between reloads.
 */

/** The two looks of the scene: chunky pixel art, or the photo textures with smooth lighting. */
export type Look = 'pixel' | 'real';

type Rand = () => number;

function seeded(seed: number): Rand {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return ((s ^ (s >>> 15)) >>> 0) / 4294967296;
  };
}

const pick = <T>(list: readonly T[], rand: Rand): T => list[Math.floor(rand() * list.length) % list.length];

/** A canvas addressed in whole texels; x wraps around, so shapes drawn over the edge tile. */
class Sheet {
  readonly canvas = document.createElement('canvas');
  private readonly ctx: CanvasRenderingContext2D;

  constructor(readonly w: number, readonly h: number, fill?: string) {
    this.canvas.width = w;
    this.canvas.height = h;
    this.ctx = this.canvas.getContext('2d')!;
    if (fill) this.rect(0, 0, w, h, fill);
  }

  rect(x: number, y: number, w: number, h: number, color: string): void {
    this.ctx.fillStyle = color;
    const x0 = ((Math.round(x) % this.w) + this.w) % this.w;
    this.ctx.fillRect(x0, Math.round(y), w, h);
    if (x0 + w > this.w) this.ctx.fillRect(x0 - this.w, Math.round(y), w, h);
  }

  dot(x: number, y: number, color: string): void { this.rect(x, y, 1, 1, color); }

  /** A ball lit from the upper left: `shades` run from shadow to highlight, with ragged edges between them. */
  ball(cx: number, cy: number, r: number, shades: readonly string[], rand: Rand, flat = 1): void {
    const ry = r * flat;
    for (let y = Math.floor(-ry); y <= ry; y++) {
      for (let x = Math.floor(-r); x <= r; x++) {
        const nx = x / r, ny = y / ry, d = nx * nx + ny * ny;
        if (d > 1 || (d > 0.8 && rand() < 0.3)) continue;
        const light = 0.5 - nx * 0.3 - ny * 0.45 + (rand() - 0.5) * 0.3;
        this.dot(cx + x, cy + y, shades[Math.max(0, Math.min(shades.length - 1, Math.floor(light * shades.length)))]);
      }
    }
  }

  texture(wrapV = true): THREE.CanvasTexture {
    const t = new THREE.CanvasTexture(this.canvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = wrapV ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    t.magFilter = THREE.NearestFilter;
    // Distant texels average out instead of shimmering. No anisotropy: some drivers then ignore "nearest".
    t.minFilter = THREE.NearestMipmapLinearFilter;
    return t;
  }
}

/** Tiling value noise (0..1) on a w × h sheet with `cell` texels between its random points. */
function noise(w: number, h: number, cell: number, rand: Rand): (x: number, y: number) => number {
  const cols = Math.round(w / cell), rows = Math.round(h / cell);
  const grid = Array.from({ length: cols * rows }, rand);
  const at = (x: number, y: number) => grid[(y % rows) * cols + x % cols];
  return (x, y) => {
    const gx = x / cell, gy = y / cell, x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0;
    return (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
  };
}

/** 3 × 5 letters for the sponsor boards, one octal digit per row. */
const FONT: Record<string, string> = {
  A: '25755', B: '65656', E: '74647', G: '34553', I: '72227', L: '44447', O: '25552',
  P: '65644', R: '65655', T: '72222', U: '55557', X: '55255',
};

const LEAVES = ['#1d4a34', '#2b6b3a', '#459242', '#74b84a'];
const NEEDLES = ['#143a36', '#1d5440', '#2c7349', '#489653'];

export class PixelArt {
  /** 16 m tile, 64 texels: calm charcoal tarmac with subtle texture. */
  static asphalt(): THREE.CanvasTexture {
    const n = 64, s = new Sheet(n, n), rand = seeded(5), patch = noise(n, n, 16, rand);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const v = patch(x, y), r = rand();
        s.dot(x, y, r < 0.01 ? '#50535a' : r < 0.025 ? '#3d4047' : v > 0.65 ? '#484b52' : v < 0.35 ? '#41444b' : '#45484f');
      }
    }
    return s.texture();
  }

  /** 16 m tile, 64 texels: mown stripes across the circuit, with tufts and a few flowers. */
  static grass(): THREE.CanvasTexture {
    const n = 64, s = new Sheet(n, n), rand = seeded(9);
    s.rect(0, 0, n / 2, n, '#5fae45');
    s.rect(n / 2, 0, n / 2, n, '#4f9b40');
    for (let i = 0; i < 150; i++) {
      const x = Math.floor(rand() * n), y = Math.floor(rand() * n), light = x < n / 2;
      s.rect(x, y, 1, 2, rand() < 0.5 ? (light ? '#7cc653' : '#5fae45') : (light ? '#4f9b40' : '#3f8539'));
    }
    for (let i = 0; i < 9; i++) s.dot(rand() * n, rand() * n, pick(['#fff3b0', '#ffffff', '#ffd24a'], rand));
    return s.texture();
  }

  /** 48 m tile, 128 texels: natural meadow in varied greens with subtle earth patches and shrubs. */
  static ground(): THREE.CanvasTexture {
    const n = 128, s = new Sheet(n, n), rand = seeded(21);
    const wide = noise(n, n, 64, rand), mid = noise(n, n, 32, rand), fine = noise(n, n, 8, rand);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const v = wide(x, y) * 0.45 + mid(x, y) * 0.35 + fine(x, y) * 0.2 + (rand() - 0.5) * 0.05;
        s.dot(x, y, v > 0.8 ? '#6d7c45' : v > 0.64 ? '#569143' : v > 0.46 ? '#48823f' : v > 0.3 ? '#3d733c' : '#356639');
      }
    }
    for (let i = 0; i < 28; i++) {
      const x = rand() * n, y = 4 + rand() * (n - 8);
      s.ball(x + 1, y + 1, 2.4, ['#27502f'], rand);
      s.ball(x, y, 2.0, LEAVES, rand);
    }
    return s.texture();
  }

  /** 8 m tile, 32 texels: sand with pebbles and their shadows. */
  static gravel(): THREE.CanvasTexture {
    const n = 32, s = new Sheet(n, n, '#dcb873'), rand = seeded(33);
    for (let i = 0; i < 130; i++) s.dot(rand() * n, rand() * n, pick(['#cda562', '#e9cb8b', '#cda562', '#bd9454'], rand));
    for (let i = 0; i < 16; i++) {
      const x = rand() * n, y = rand() * (n - 1);
      s.dot(x, y + 1, '#9d7845');
      s.dot(x, y, '#f7e2ae');
    }
    return s.texture();
  }

  /** 4 m tile: two pairs of red and white blocks of 1 m, with a shaded edge. */
  static kerb(): THREE.CanvasTexture {
    const s = new Sheet(16, 4);
    for (let x = 0; x < 16; x += 4) {
      const red = x % 8 === 0;
      s.rect(x, 0, 4, 4, red ? '#e5303a' : '#fbf6ee');
      s.rect(x + 3, 0, 1, 4, red ? '#b31f38' : '#cfc9d4');
    }
    return s.texture();
  }

  /** 3 m tile, 8 texels high: blue and white blocks under a red cap. */
  static barrier(): THREE.CanvasTexture {
    const s = new Sheet(24, 8);
    for (const [x, base, dark, light] of [[0, '#2f5fd0', '#234596', '#5b8cf0'], [12, '#eef0f7', '#b9bed2', '#ffffff']] as const) {
      s.rect(x, 0, 12, 8, base);
      s.rect(x, 1, 12, 1, light);
      s.rect(x + 11, 1, 1, 7, dark);
      s.rect(x, 7, 12, 1, dark);
    }
    s.rect(0, 0, 24, 1, '#e5303a');
    return s.texture();
  }

  /** 12 m tile, 16 texels high: three crisp boards with made-up sponsors. */
  static barrierAds(): THREE.CanvasTexture {
    const s = new Sheet(192, 16);
    const boards: [string, string, string][] = [['PIXEL GP', '#1d2238', '#ffd24a'], ['TURBO', '#d92b36', '#ffffff'], ['APEX', '#ffd24a', '#1d2238']];
    boards.forEach(([text, back, ink], k) => {
      const bx = k * 64;
      s.rect(bx, 0, 64, 16, back);
      s.rect(bx, 0, 64, 2, '#fbf6ee');
      s.rect(bx, 14, 64, 2, '#141624');
      const left = bx + Math.floor((64 - text.length * 7 + 1) / 2);
      [...text].forEach((ch, i) => {
        [...(FONT[ch] ?? '00000')].forEach((row, y) => {
          for (let x = 0; x < 3; x++) if (Number(row) & (4 >> x)) s.rect(left + i * 7 + x * 2, 3 + y * 2, 2, 2, ink);
        });
      });
    });
    return s.texture();
  }

  /** 64 × 16 m strip, 4 texels per metre: round trees and firs over a hedge. */
  static trees(): THREE.CanvasTexture {
    const s = new Sheet(256, 64), rand = seeded(41);
    for (const back of [true, false]) {
      for (let x = back ? 8 : 0; x < 256; x += 13 + Math.floor(rand() * 8)) {
        const size = back ? 1 : 0.78;
        if (rand() < 0.4) {
          // Fir: stacked triangles, each wider than the one above.
          const h = Math.floor((46 + rand() * 14) * size), top = 64 - h;
          s.rect(x - 1, 54, 3, 10, '#5a3b2e');
          for (let y = 0; y < h - 5; y++) {
            const half = Math.floor((y % 12) * 0.5 + y * 0.12) + 1;
            for (let i = -half; i <= half; i++) {
              const k = i < -half * 0.35 ? 3 : i < half * 0.25 ? 2 : 1;
              s.dot(x + i, top + y, NEEDLES[Math.max(0, k - (y % 12 > 9 ? 1 : 0) - (rand() < 0.15 ? 1 : 0))]);
            }
          }
        } else {
          const r = (9 + rand() * 4) * size, cy = 64 - Math.floor((34 + rand() * 12) * size);
          s.rect(x - 1, cy, 3, 64 - cy, '#6b4632');
          s.rect(x + 1, cy, 1, 64 - cy, '#4a2f28');
          s.ball(x - r * 0.45, cy + r * 0.35, r * 0.72, LEAVES, rand);
          s.ball(x + r * 0.5, cy + r * 0.3, r * 0.7, LEAVES.slice(0, 3), rand);
          s.ball(x, cy - r * 0.25, r, LEAVES, rand);
        }
      }
    }
    for (let x = 0; x < 256; x += 7) s.ball(x, 60, 5 + rand() * 3, LEAVES.slice(0, 3), rand);
    return s.texture(false);
  }

  /** 48 × 12 m strip, 4 texels per metre: the same trees from above. */
  static canopy(): THREE.CanvasTexture {
    const s = new Sheet(192, 48), rand = seeded(43);
    for (let i = 0; i < 46; i++) {
      const r = 5 + rand() * 5, y = r + rand() * (47 - 2 * r);
      s.ball(i * 192 / 46, y, r, i % 3 ? LEAVES : NEEDLES, rand);
    }
    return s.texture(false);
  }

  /** 180 × 45 m strip, 2 texels per metre: blocks of flats and towers, with lit windows at night. */
  static city(night: boolean): THREE.CanvasTexture {
    const s = new Sheet(360, 90), rand = seeded(57);
    const walls = night
      ? [['#262a4d', '#1c1f3b'], ['#30305a', '#232344'], ['#1f3050', '#17243d'], ['#3a2c52', '#2a203d']]
      : [['#d9a066', '#b27a4e'], ['#8fa3c4', '#6c7fa3'], ['#c9ccd9', '#9ea3b8'], ['#c96f5b', '#9c5149'], ['#7fb3b0', '#5c8d90']];
    const lit = ['#ffd86b', '#ffefb0', '#ff9e57', '#7fe6ff'], glass = ['#4b6a94', '#3b5479', '#a9d7ee'];
    for (const back of [true, false]) {
      for (let x = back ? -10 : 0; x < 350;) {
        const w = 18 + Math.floor(rand() * 5) * 4, h = back ? 52 + Math.floor(rand() * 34) : 24 + Math.floor(rand() * 32), top = 90 - h;
        const [wall, dark] = pick(walls, rand);
        s.rect(x, top, w, h, back ? dark : wall);
        s.rect(x + w - 3, top, 3, h, dark);
        s.rect(x, top, w, 2, night ? '#4a4d80' : '#f4efe4');
        if (back && rand() < 0.5) { s.rect(x + w / 2, top - 6, 1, 6, dark); s.dot(x + w / 2, top - 6, '#ff4655'); }
        for (let wy = top + 5; wy < 86; wy += 5) {
          for (let wx = x + 3; wx < x + w - 5; wx += 4) s.rect(wx, wy, 2, 3, night ? (rand() < 0.42 ? pick(lit, rand) : '#131529') : pick(glass, rand));
        }
        x += w + (back ? 4 : Math.floor(rand() * 10));
      }
    }
    return s.texture(false);
  }

  /** 160 × 40 m strip, 2 texels per metre: flat roofs with vents, seen from above, and the streets between. */
  static rooftops(): THREE.CanvasTexture {
    const s = new Sheet(320, 80, '#4c4f61'), rand = seeded(61);
    for (const [y, h] of [[3, 35], [43, 34]]) {
      for (let x = 2; x < 316;) {
        const w = Math.min(22 + Math.floor(rand() * 22), 318 - x);
        const [roof, rim] = pick([['#b9bdcb', '#e6e8f0'], ['#c98a63', '#e8b48b'], ['#8d99b5', '#b9c5dd'], ['#a8655c', '#cf8d7e'], ['#86a59a', '#b0ccc0']], rand);
        s.rect(x + 2, y + 2, w, h, '#33354a');
        s.rect(x, y, w, h, rim);
        s.rect(x + 2, y + 2, w - 4, h - 4, roof);
        for (let i = 0; i < 3 && w > 16; i++) {
          const ax = x + 4 + Math.floor(rand() * (w - 14)), ay = y + 5 + Math.floor(rand() * (h - 16));
          s.rect(ax + 1, ay + 1, 6, 5, '#5b5f75');
          s.rect(ax, ay, 6, 5, '#e6e8f0');
          s.rect(ax + 2, ay + 1, 2, 2, '#8d99b5');
        }
        x += w + 5;
      }
    }
    return s.texture(false);
  }

  /** The whole stand: striped roof, posts, a crowd in rows of coloured dots, and a board below. */
  static grandstand(): THREE.CanvasTexture {
    const s = new Sheet(320, 60), rand = seeded(71);
    s.rect(0, 10, 320, 50, '#2a2d44');
    for (let row = 0; row < 11; row++) {
      const y = 12 + row * 3;
      s.rect(0, y + 2, 320, 1, '#5a5f7d');
      for (let x = 0; x < 320; x += 2) {
        if (rand() < 0.14) continue;
        s.dot(x, y, pick(['#f2c39b', '#d99a6c', '#8a5a44', '#f7d7b5'], rand));
        s.rect(x, y + 1, 1, 1, pick(['#e5303a', '#ffd24a', '#3f7cf0', '#ffffff', '#ff8a2a', '#35c79a', '#b45bd6'], rand));
      }
    }
    for (let x = 0; x < 320; x += 40) { s.rect(x, 6, 2, 40, '#c3c8da'); s.rect(x + 2, 6, 1, 40, '#7f86a3'); }
    for (let x = 0; x < 320; x += 8) s.rect(x, 2, 8, 6, x % 16 ? '#fbf6ee' : '#e5303a');
    s.rect(0, 8, 320, 2, '#8c1f36');
    s.rect(0, 45, 320, 15, '#eef0f7');
    for (let x = 0; x < 320; x += 4) for (let y = 0; y < 2; y++) s.rect(x + y * 2, 47 + y * 2, 2, 2, '#20223a');
    s.rect(0, 56, 320, 4, '#9aa0b8');
    return s.texture(false);
  }

  /** 72 × 18 m: the stand's roof from above, striped like its front. */
  static standRoof(): THREE.CanvasTexture {
    const s = new Sheet(144, 36);
    for (let x = 0; x < 144; x += 8) {
      const red = x % 16 === 0;
      s.rect(x, 0, 8, 36, red ? '#e5303a' : '#fbf6ee');
      s.rect(x + 7, 0, 1, 36, red ? '#b31f38' : '#cfc9d4');
    }
    for (const y of [0, 17, 35]) s.rect(0, y, 144, 1, '#8c1f36');
    return s.texture(false);
  }

  /** Wheel face, 12 texels: four light spokes, so the rotation is visible. */
  static rim(): THREE.CanvasTexture {
    const s = new Sheet(12, 12, '#20222e');
    s.rect(5, 0, 2, 12, '#b9c0d2');
    s.rect(0, 5, 12, 2, '#b9c0d2');
    s.rect(5, 0, 2, 4, '#ffffff');
    s.rect(4, 4, 4, 4, '#ffd24a');
    return s.texture(false);
  }

  /** Smoke, dust and sparks: a wispy pixel-art puff with soft edges. */
  static puff(): THREE.CanvasTexture {
    const s = new Sheet(16, 16), rand = seeded(91);
    s.ball(6, 9, 4.2, ['#d8dce6', '#eef0f5', '#ffffff'], rand);
    s.ball(10, 7, 3.8, ['#d8dce6', '#eef0f5', '#ffffff'], rand);
    s.ball(7, 6, 3.2, ['#eef0f5', '#ffffff'], rand);
    return s.texture(false);
  }

  /** Equirectangular sky in flat bands: hills on the horizon, blocky clouds, or stars and a moon. */
  static sky(kind: 'day' | 'overcast' | 'night'): THREE.CanvasTexture {
    const w = 1024, h = 512, horizon = h / 2, s = new Sheet(w, h), rand = seeded(83);
    const look = {
      day: { bands: ['#2f6fd6', '#3b82e2', '#4c96ea', '#62abf0', '#7dc0f4', '#9cd3f7', '#bce4f8', '#d9f1f7'], hills: ['#8fbcd0', '#6ea394'], land: '#6f9c62', cloud: ['#a9cfe8', '#dceefa', '#ffffff'] },
      overcast: { bands: ['#7c8799', '#8590a1', '#8e99a9', '#98a2b0', '#a2abb7', '#acb4bd', '#b5bcc3', '#bec4c8'], hills: ['#94a0a6', '#7c8c88'], land: '#75866f', cloud: ['#8893a2', '#a5afba', '#c4cbd1'] },
      night: { bands: ['#0c0d24', '#10112c', '#151535', '#1c1a40', '#25204b', '#322856', '#433260', '#573c66'], hills: ['#2a2448', '#1c1a36'], land: '#1a1e2c', cloud: ['#1c1a3c', '#282450', '#383062'] },
    }[kind];
    const band = horizon / look.bands.length;
    for (let y = 0; y < horizon; y++) {
      const k = Math.min(look.bands.length - 1, Math.floor(y / band)), next = look.bands[Math.min(look.bands.length - 1, k + 1)];
      s.rect(0, y, w, 1, look.bands[k]);
      // A checkered row or two between neighbouring bands.
      if (y % band > band - 5) for (let x = (Math.floor(y / 2) % 2) * 2; x < w; x += 4) s.rect(x, y, 2, 1, next);
    }
    s.rect(0, horizon, w, horizon, look.land);
    if (kind === 'night') {
      for (let i = 0; i < 420; i++) s.rect(rand() * w, rand() * horizon * 0.85, rand() < 0.12 ? 2 : 1, 1, pick(['#ffffff', '#a9b8ff', '#ffe9b0'], rand));
      s.ball(700, 105, 16, ['#cfd3ea', '#f2f2ff', '#ffffff'], () => 0.5);
      for (const [x, y, r] of [[695, 101, 3], [706, 109, 2], [701, 115, 2]]) s.ball(x, y, r, ['#b3b8d6'], () => 0.5);
    }
    for (let i = 0; i < (kind === 'overcast' ? 46 : kind === 'day' ? 20 : 9); i++) {
      const cx = rand() * w, cy = horizon * (kind === 'overcast' ? 0.2 + rand() * 0.62 : 0.42 + rand() * 0.4), size = 10 + rand() * 18;
      for (let b = 0; b < 5; b++) {
        const t = (b - 2) / 2, r = size * (1 - Math.abs(t) * 0.5) * (0.7 + rand() * 0.4);
        s.ball(cx + t * size * 1.7, cy - r * 0.2, r, look.cloud, () => 0.5, 0.5);
      }
    }
    look.hills.forEach((color, layer) => {
      const a = rand() * 6, b = rand() * 6;
      for (let x = 0; x < w; x += 2) {
        const t = x / w * Math.PI * 2, top = Math.round(((layer ? 7 : 14) + 5 * Math.sin(t * (5 + layer * 4) + a) + 4 * Math.sin(t * (11 + layer * 6) + b)) / 2) * 2;
        s.rect(x, horizon - Math.max(2, top), 2, Math.max(2, top), color);
      }
    });
    const t = s.texture(false);
    t.minFilter = THREE.LinearFilter;
    t.generateMipmaps = false;
    t.mapping = THREE.EquirectangularReflectionMapping;
    return t;
  }
}
