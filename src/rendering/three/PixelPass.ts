import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

const vertexShader = /* glsl */`
  void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const fragmentShader = /* glsl */`
  precision highp float;
  uniform sampler2D tColor;
  uniform highp sampler2D tDepth;
  uniform ivec2 uSize;
  uniform vec2 uShift;
  uniform float uPixel;
  uniform float uNear;
  uniform float uFar;
  uniform bool uPerspective;
  uniform float uTexel;
  uniform float uExposure;

  const float LEVELS = 28.0;

  ivec2 inside(ivec2 p) { return clamp(p, ivec2(0), uSize - 1); }

  // Both are linear across the screen on any flat surface: distance (orthographic), 1 / distance (perspective).
  float depthAt(ivec2 p) {
    float d = texelFetch(tDepth, inside(p), 0).r;
    return uPerspective ? mix(1.0 / uNear, 1.0 / uFar, d) : mix(uNear, uFar, d);
  }

  // How far (m) this pixel lies behind the mean of two opposite neighbours: zero on a plane.
  float behind(float here, float a, float b) {
    float mean = (a + b) * 0.5;
    return uPerspective ? (mean - here) / (here * here) : here - mean;
  }

  float bayer(ivec2 p) {
    int x = p.x & 3, y = p.y & 3, m = x ^ y;
    return float(((m & 1) << 3) | ((y & 1) << 2) | (m & 2) | ((y & 2) >> 1)) / 16.0 - 0.47;
  }

  void main() {
    ivec2 p = inside(ivec2(floor((gl_FragCoord.xy - uShift) / uPixel)));
    vec3 c = texelFetch(tColor, p, 0).rgb * uExposure;

    // A dark outline around whatever stands in front of this pixel.
    if (texelFetch(tDepth, p, 0).r < 0.9999999) {
      float here = depthAt(p);
      float gap = max(
        behind(here, depthAt(p + ivec2(1, 0)), depthAt(p - ivec2(1, 0))),
        behind(here, depthAt(p + ivec2(0, 1)), depthAt(p - ivec2(0, 1))));
      float limit = uPerspective ? 0.1 + 0.012 / here : max(0.18, 0.3 * uTexel);
      if (gap > limit) c *= 0.34;
    }

    // Too bright: scaled down as a whole, so the hue stays.
    c /= max(1.0, max(c.r, max(c.g, c.b)));
    float grey = dot(c, vec3(0.2126, 0.7152, 0.0722));
    c = max(vec3(0.0), mix(vec3(grey), c, 1.12));
    c = mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
    // Few steps per channel, with a slight ordered dither where two steps meet.
    c = floor(c * LEVELS + 0.5 + bayer(p) * 0.18) / LEVELS;
    gl_FragColor = vec4(c, 1.0);
  }
`;

/**
 * Draws the scene into a small buffer and shows each of its pixels as a square block on the
 * canvas, with dark outlines and a reduced set of colours.
 */
export class PixelPass {
  private readonly target = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    depthTexture: new THREE.DepthTexture(1, 1, THREE.FloatType),
  });
  private readonly material = new THREE.ShaderMaterial({
    uniforms: {
      tColor: { value: this.target.texture }, tDepth: { value: this.target.depthTexture },
      uSize: { value: new THREE.Vector2(1, 1) }, uShift: { value: new THREE.Vector2() }, uPixel: { value: 1 },
      uNear: { value: 1 }, uFar: { value: 1 }, uPerspective: { value: false }, uTexel: { value: 1 }, uExposure: { value: 0.88 },
    },
    vertexShader, fragmentShader, depthTest: false, depthWrite: false, toneMapped: false,
  });
  private readonly quad = new FullScreenQuad(this.material);

  /** Size of the small buffer (pixels) for a canvas of width × height device pixels. */
  resize(width: number, height: number, pixel: number): { cols: number; rows: number } {
    const cols = Math.max(1, Math.round(width / pixel)), rows = Math.max(1, Math.round(height / pixel));
    if (cols !== this.target.width || rows !== this.target.height) this.target.setSize(cols, rows);
    this.material.uniforms.uPixel.value = pixel;
    this.material.uniforms.uSize.value.set(cols, rows);
    return { cols, rows };
  }

  /** `shiftX`, `shiftY`: the picture's offset on the canvas (device pixels, up positive), less than one block. */
  render(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, shiftX: number, shiftY: number): void {
    const u = this.material.uniforms;
    u.uShift.value.set(shiftX, shiftY);
    if (camera instanceof THREE.PerspectiveCamera || camera instanceof THREE.OrthographicCamera) {
      u.uNear.value = camera.near;
      u.uFar.value = camera.far;
      u.uPerspective.value = camera instanceof THREE.PerspectiveCamera;
      if (camera instanceof THREE.OrthographicCamera) u.uTexel.value = (camera.right - camera.left) / this.target.width;
    }
    renderer.setRenderTarget(this.target);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    this.quad.render(renderer);
  }
}
