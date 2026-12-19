import * as THREE from 'three';
import type { Look } from './PixelArt';

/**
 * Directional trackside shotgun microphone on a tripod stand.
 * Units: metres, base at y = 0, microphone capsule pointing along +X.
 */
export function createMicrophone(look: Look): THREE.Object3D {
  return look === 'pixel' ? createPixelMicrophone() : createRealMicrophone();
}

/** Disposes all geometries and materials created for a microphone instance. */
export function disposeMicrophone(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      if (obj.geometry) geometries.add(obj.geometry);
      if (Array.isArray(obj.material)) obj.material.forEach((m) => materials.add(m));
      else if (obj.material) materials.add(obj.material);
    }
  });
  geometries.forEach((g) => g.dispose());
  materials.forEach((m) => m.dispose());
}

function addBox(
  parent: THREE.Object3D,
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  material: THREE.Material,
  rx = 0,
  ry = 0,
  rz = 0,
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  mesh.position.set(x, y, z);
  if (rx || ry || rz) mesh.rotation.set(rx, ry, rz);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

function createPixelMicrophone(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = 'trackside-microphone-pixel';

  const darkMetal = new THREE.MeshStandardMaterial({ color: 0x1e222d, roughness: 0.9, metalness: 0.1 });
  const steel = new THREE.MeshStandardMaterial({ color: 0x8f9ab0, roughness: 0.8, metalness: 0.2 });
  const accent = new THREE.MeshStandardMaterial({ color: 0x22d3ee, roughness: 0.75 });
  const windscreen = new THREE.MeshStandardMaterial({ color: 0x5c6475, roughness: 0.95 });
  const windscreenTip = new THREE.MeshStandardMaterial({ color: 0x3b414f, roughness: 0.95 });

  // Stepped voxel tripod legs (base at y = 0)
  for (let i = 0; i < 3; i++) {
    const angle = (i * Math.PI * 2) / 3;
    const leg = new THREE.Group();
    leg.rotation.y = angle;
    addBox(leg, 0.14, 0.08, 0.08, 0.34, 0.04, 0, darkMetal);
    addBox(leg, 0.14, 0.14, 0.08, 0.24, 0.15, 0, darkMetal);
    addBox(leg, 0.14, 0.16, 0.08, 0.14, 0.30, 0, darkMetal);
    addBox(leg, 0.14, 0.12, 0.08, 0.06, 0.42, 0, darkMetal);
    root.add(leg);
  }

  // Central hub & vertical pole
  addBox(root, 0.14, 0.12, 0.14, 0, 0.48, 0, darkMetal);
  addBox(root, 0.07, 0.72, 0.07, 0, 0.90, 0, steel);
  addBox(root, 0.12, 0.08, 0.12, 0, 1.28, 0, darkMetal);

  // Shock mount & cyan status ring
  addBox(root, 0.18, 0.12, 0.14, 0.02, 1.38, 0, darkMetal);
  addBox(root, 0.08, 0.14, 0.14, -0.10, 1.44, 0, accent);

  // Shotgun microphone body & stepped windscreen pointing +X
  addBox(root, 0.36, 0.16, 0.16, 0.14, 1.44, 0, windscreen);
  addBox(root, 0.12, 0.12, 0.12, 0.36, 1.44, 0, windscreenTip);

  return root;
}

function createRealMicrophone(): THREE.Object3D {
  const root = new THREE.Group();
  root.name = 'trackside-microphone-real';

  const darkMetal = new THREE.MeshStandardMaterial({ color: 0x1b1e26, roughness: 0.6, metalness: 0.5 });
  const steel = new THREE.MeshStandardMaterial({ color: 0x9aa3b2, roughness: 0.4, metalness: 0.7 });
  const accent = new THREE.MeshStandardMaterial({ color: 0x22d3ee, roughness: 0.45, metalness: 0.2 });
  const windscreen = new THREE.MeshStandardMaterial({ color: 0x4b5260, roughness: 0.95, metalness: 0.0 });

  // Three angled tripod legs (base at y = 0)
  const legGeo = new THREE.CylinderGeometry(0.018, 0.022, 0.62, 6);
  for (let i = 0; i < 3; i++) {
    const angle = (i * Math.PI * 2) / 3;
    const leg = new THREE.Mesh(legGeo, darkMetal);
    leg.position.set(Math.cos(angle) * 0.22, 0.24, Math.sin(angle) * 0.22);
    leg.rotation.order = 'YXZ';
    leg.rotation.y = -angle;
    leg.rotation.z = 0.66;
    leg.castShadow = true;
    root.add(leg);
  }

  // Central hub & telescopic pole
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.09, 8), darkMetal);
  hub.position.y = 0.48;
  hub.castShadow = true;
  root.add(hub);

  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.024, 0.84, 8), steel);
  pole.position.y = 0.93;
  pole.castShadow = true;
  root.add(pole);

  // Shock mount
  const mount = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, 0.14, 8), darkMetal);
  mount.rotation.z = Math.PI / 2;
  mount.position.set(0.02, 1.38, 0);
  mount.castShadow = true;
  root.add(mount);

  // Cyan identification ring at rear of mic
  const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, 0.05, 10), accent);
  ring.rotation.z = Math.PI / 2;
  ring.position.set(-0.08, 1.44, 0);
  root.add(ring);

  // Shotgun windscreen (capsule-like cylinder + rounded front tip) pointing +X
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.068, 0.36, 10), windscreen);
  body.rotation.z = Math.PI / 2;
  body.position.set(0.14, 1.44, 0);
  body.castShadow = true;
  root.add(body);

  const tip = new THREE.Mesh(new THREE.SphereGeometry(0.068, 10, 6), windscreen);
  tip.position.set(0.32, 1.44, 0);
  tip.castShadow = true;
  root.add(tip);

  return root;
}
