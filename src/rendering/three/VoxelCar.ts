import * as THREE from 'three';

/**
 * The pixel-art car: a small voxel model. Each layer is a plan view, nose to the right, one string
 * per row from the centre line outwards (the other side is its mirror image).
 *
 *   B bodywork in the team colour, D the same in shade, A trim in the second colour,
 *   C carbon, K black, S silver, H halo (belongs to the driver's parts)
 */
const LAYERS: string[][] = [
  [ // floor and front wing
    '..CCCCCCCCCCCCCCCCCCCCC......CBB',
    '..CCCCCCCCCCCCCCCCCCCCC......CBB',
    '..CCCCCCCCCCCCCCCCCCCC.......CAA',
    '........CCCCCCCCCCCCC........CAA',
    '........CCCCCCCCCCCC.........CAA',
    '.............................BBB',
  ],
  [ // gearbox, sidepods, nose; the suspension arms at the axles
    '..CCDDBBBBBBBBBBBBBBBBBBBBBBBBB.',
    '....DDDDBBBBBBBBBBBBBBBBBBCB....',
    '....C...DDDDBBBBBBBB.....C......',
    '....C....DDDBBBBBBBK.....C......',
    '..........DDBBBBBBK.............',
    '.............................BBB',
  ],
  [ // sidepod tops and the upper nose
    '..C.DBBBBBBBBBBBBBBBBBBBBBBA....',
    '.....DDBBBBBBBBBBBBBBBBBB.......',
    '.........DABBBBBBBBK............',
    '...........ABBBBBBK.............',
    '............AAAAA...............',
  ],
  [ // engine cover, cockpit opening
    '..C..DBBBBBBBBBKKKKKBA..........',
    '........DBBBBBBBBBBBB...........',
    '................................',
    'BBB.............................',
  ],
  [ // rear wing plane, airbox, halo
    'BBB..BBBBBBBBBBB....H...........',
    'BBB........BBBBB.HHHH...........',
    'BBB.............................',
    'BBB.............................',
  ],
  [ // rear wing flap, top of the airbox
    'AA.........ABBB.................',
    'AA..............................',
    'AA..............................',
    'BBB.............................',
  ],
];

/** Model length (m) over the 32 voxels of a row. */
const VOXEL = 5.5 / 32;
const BOTTOM = 0.04;

type Part = 'paint' | 'trim' | 'carbon' | 'driver';
/** Mesh and vertex colour of each letter; paint and trim are multiplied by the car's own colours. */
const LETTERS: Record<string, [Part, number]> = {
  B: ['paint', 0xffffff], D: ['paint', 0xd4d4d4], A: ['trim', 0xffffff],
  C: ['carbon', 0x2b2d3a], K: ['carbon', 0x0c0d14], S: ['carbon', 0x9aa1b5], H: ['driver', 0x3a3d4d],
};

/** The six faces: outward normal and the two edges that span it (counter-clockwise from outside). */
const FACES = [
  [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]],
  [[0, 1, 0], [0, 0, 1], [1, 0, 0]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
  [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [0, 1, 0], [1, 0, 0]],
] as const;

/** One geometry per material, with only the faces that can be seen. Axes as the car model: x forward, y up. */
export function voxelCar(): Record<Part, THREE.BufferGeometry> {
  const letter = (x: number, y: number, z: number) => LAYERS[y]?.[Math.abs(z)]?.[x] ?? '.';
  // The halo is hidden in the cockpit view, so it never hides a face of the bodywork.
  const solid = (c: string) => c !== '.' && c !== 'H';
  const out = {} as Record<Part, THREE.BufferGeometry>;
  for (const part of ['paint', 'trim', 'carbon', 'driver'] as const) {
    const pos: number[] = [], nrm: number[] = [], col: number[] = [], color = new THREE.Color();
    LAYERS.forEach((rows, y) => {
      for (let z = 1 - rows.length; z < rows.length; z++) {
        for (let x = 0; x < rows[Math.abs(z)].length; x++) {
          const c = letter(x, y, z), spec = LETTERS[c];
          if (!spec || spec[0] !== part) continue;
          color.set(spec[1]);
          for (const [n, u, v] of FACES) {
            const next = letter(x + n[0], y + n[1], z + n[2]);
            if (solid(next) || (c === 'H' && next === 'H')) continue;
            const corner = (a: number, b: number) => {
              const p = [0, 1, 2].map(k => n[k] * 0.5 + u[k] * a + v[k] * b);
              pos.push((x + 0.5 + p[0]) * VOXEL - 2.75, BOTTOM + (y + 0.5 + p[1]) * VOXEL, (z + p[2]) * VOXEL);
              nrm.push(...n);
              col.push(color.r, color.g, color.b);
            };
            for (const [a, b] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]) corner(a, b);
          }
        }
      }
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    out[part] = g;
  }
  return out;
}
