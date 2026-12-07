"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";

const EYE_HEIGHT = 1.72;
const WALK_SPEED = 7;
const JUMP_SPEED = 7.5;
const GRAVITY = 20;
const MOUSE_SENSITIVITY = 0.0022;
const SKY: Vec3 = [0.88, 0.14, 0.18];
const NETHER_SKY: Vec3 = [0.28, 0.055, 0.045];
const GRASSLANDS_GATE_X = 10;
const NETHER_GATE_X = 10000;
const isNether = (x: number) => x >= NETHER_GATE_X / 2;

type Vec3 = [number, number, number];
type Mesh = { buffer: WebGLBuffer; vertexCount: number; mode: number };
type ChatMessage = { role: "user" | "assistant"; text: string };
type NetworkPlayer = { id: string; position: Vec3; yaw: number; pitch: number; health: number; tokens: number; heldItem: string | null; dead: boolean; updatedAt: number };
type NetworkDrop = { id: string; position: Vec3; amount: number; createdAt: number };
type NetworkAttack = { targetId: string; damage: number; nonce: string };
type BrowserSession = { position: Vec3; yaw: number; pitch: number; health: number; tokens: number; inventory: string[]; hotbar: Array<string | null> };
const validSession = (value: BrowserSession) => Array.isArray(value.position) && value.position.length === 3
  && value.position.every(Number.isFinite) && Number.isFinite(value.yaw) && Number.isFinite(value.pitch)
  && Number.isFinite(value.health) && Number.isFinite(value.tokens) && Array.isArray(value.inventory)
  && Array.isArray(value.hotbar) && value.hotbar.length === 9;
async function reloadWhenDeployed(commit: string): Promise<void> {
  if (!/^[a-f0-9]{40}$/i.test(commit)) return;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolve) => window.setTimeout(resolve, 4000));
    try {
      const response = await fetch(`/api/version?t=${Date.now()}`, { cache: "no-store" });
      const version = await response.json() as { commit?: string };
      if (version.commit === commit) { window.location.reload(); return; }
    } catch {}
  }
}
type RuntimeMod = {
  name: string;
  announcement: string | null;
  skyColor: Vec3 | null;
  walkSpeed: number | null;
  jumpSpeed: number | null;
  gravity: number | null;
  mobSpeed: number | null;
  tokenReward: number | null;
};
type RuntimeConfig = { skyColor: Vec3; walkSpeed: number; jumpSpeed: number; gravity: number; mobSpeed: number; tokenReward: number };
type PersistentGameState = {
  tokens: number;
  player: { position: Vec3; yaw: number; pitch: number };
  placedItems: Array<{ item: string; position: Vec3; durability: number; metadata?: Record<string, unknown> }>;
  mob: { alive: boolean; health: number; position: Vec3 };
  tokenDrop: { active: boolean; position: Vec3 };
  inventory?: string[];
  hotbar?: Array<string | null>;
};

class Item {
  constructor(
    readonly name: string,
    readonly hotbarSlot: number,
    readonly iconClass: string,
    readonly damage: number,
    readonly strength: number,
    readonly maxDurability: number,
    readonly size: number,
    private readonly modelFactory: (gl: WebGLRenderingContext, size: number) => Mesh,
  ) {}

  createModel(gl: WebGLRenderingContext): Mesh {
    return this.modelFactory(gl, this.size);
  }

}

type PlacedItem = { item: Item; position: Vec3; durability: number; metadata?: Record<string, unknown> };

function subtract(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function normalize(value: Vec3): Vec3 {
  const length = Math.hypot(value[0], value[1], value[2]);
  return length > 0.000001
    ? [value[0] / length, value[1] / length, value[2] / length]
    : [0, 0, 0];
}

function perspective(fovY: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovY / 2);
  const rangeInverse = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (near + far) * rangeInverse, -1,
    0, 0, near * far * rangeInverse * 2, 0,
  ]);
}

function lookAt(eye: Vec3, target: Vec3): Float32Array {
  const forward = normalize(subtract(target, eye));
  const side = normalize(cross(forward, [0, 1, 0]));
  const up = cross(side, forward);
  return new Float32Array([
    side[0], up[0], -forward[0], 0,
    side[1], up[1], -forward[1], 0,
    side[2], up[2], -forward[2], 0,
    -dot(side, eye), -dot(up, eye), dot(forward, eye), 1,
  ]);
}

function identityMatrix(): Float32Array {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
}

function translationMatrix(x: number, y: number, z: number): Float32Array {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    x, y, z, 1,
  ]);
}

function translationRotationYMatrix(x: number, y: number, z: number, angle: number): Float32Array {
  const cosine = Math.cos(angle);
  const sine = Math.sin(angle);
  return new Float32Array([
    cosine, 0, -sine, 0,
    0, 1, 0, 0,
    sine, 0, cosine, 0,
    x, y, z, 1,
  ]);
}

function hashCell(x: number, z: number): number {
  let value = (Math.imul(x, 0x8da6b343) ^ Math.imul(z, 0xd8163841)) >>> 0;
  value ^= value >>> 13;
  value = Math.imul(value, 0x85ebca6b) >>> 0;
  return (value ^ (value >>> 16)) >>> 0;
}

function random01(value: number): number {
  return (value & 0xffff) / 0xffff;
}

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Could not create a WebGL shader.");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader) ?? "Unknown shader error";
    gl.deleteShader(shader);
    throw new Error(message);
  }
  return shader;
}

function createProgram(gl: WebGLRenderingContext): WebGLProgram {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, `
    attribute vec3 aPosition;
    attribute vec3 aColor;
    uniform mat4 uProjection;
    uniform mat4 uView;
    uniform mat4 uModel;
    varying vec3 vColor;
    varying float vDistance;

    void main() {
      vec4 viewPosition = uView * uModel * vec4(aPosition, 1.0);
      gl_Position = uProjection * viewPosition;
      vColor = aColor;
      vDistance = length(viewPosition.xyz);
    }
  `);
  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, `
    precision mediump float;
    varying vec3 vColor;
    varying float vDistance;
    uniform vec3 uSkyColor;

    void main() {
      float fog = smoothstep(52.0, 108.0, vDistance);
      vec3 shaded = mix(vColor, uSkyColor, fog);
      vec3 palette = floor(shaded * 24.0 + 0.5) / 24.0;
      gl_FragColor = vec4(mix(palette, uSkyColor, smoothstep(0.85, 1.0, fog)), 1.0);
    }
  `);

  const program = gl.createProgram();
  if (!program) throw new Error("Could not create a WebGL program.");
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.bindAttribLocation(program, 0, "aPosition");
  gl.bindAttribLocation(program, 1, "aColor");
  gl.linkProgram(program);
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) ?? "Could not link WebGL shaders.");
  }
  return program;
}

function pushVertex(output: number[], position: Vec3, color: Vec3): void {
  output.push(...position, ...color);
}

function uploadMesh(
  gl: WebGLRenderingContext,
  existing: Mesh | null,
  vertices: number[],
  mode: number,
): Mesh {
  const buffer = existing?.buffer ?? gl.createBuffer();
  if (!buffer) throw new Error("Could not create a WebGL vertex buffer.");
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW);
  return { buffer, vertexCount: vertices.length / 6, mode };
}

function makeGround(gl: WebGLRenderingContext, centerX: number, centerZ: number, existing: Mesh | null): Mesh {
  const vertices: number[] = [];
  const radius = 28;
  const tileSize = 4;
  for (let z = centerZ - radius; z <= centerZ + radius; z += 1) {
    for (let x = centerX - radius; x <= centerX + radius; x += 1) {
      const variation = random01(hashCell(x, z));
      const color: Vec3 = isNether(x * tileSize)
        ? [0.25 + variation * 0.17, 0.05 + variation * 0.05, 0.045 + variation * 0.035]
        : [0.08 + variation * 0.025, 0.36 + variation * 0.08, 0.065 + variation * 0.02];
      const left = x * tileSize;
      const back = z * tileSize;
      const a: Vec3 = [left, 0, back];
      const b: Vec3 = [left + tileSize, 0, back];
      const c: Vec3 = [left + tileSize, 0, back + tileSize];
      const d: Vec3 = [left, 0, back + tileSize];
      pushVertex(vertices, a, color);
      pushVertex(vertices, b, color);
      pushVertex(vertices, c, color);
      pushVertex(vertices, a, color);
      pushVertex(vertices, c, color);
      pushVertex(vertices, d, color);
    }
  }
  return uploadMesh(gl, existing, vertices, gl.TRIANGLES);
}

function makeGrass(gl: WebGLRenderingContext, centerX: number, centerZ: number, existing: Mesh | null): Mesh {
  const vertices: number[] = [];
  const radius = 13;
  const patchSize = 2;
  for (let z = centerZ - radius; z <= centerZ + radius; z += 1) {
    for (let x = centerX - radius; x <= centerX + radius; x += 1) {
      let seed = hashCell(x, z);
      for (let blade = 0; blade < 3; blade += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const px = (x + random01(seed)) * patchSize;
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const pz = (z + random01(seed)) * patchSize;
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const height = 0.18 + random01(seed) * 0.24;
        if (isNether(px)) {
          if (blade === 0) {
            pushVertex(vertices, [px, 0.008, pz], [0.36, 0.045, 0.025]);
            pushVertex(vertices, [px + 0.09, height * 0.65, pz + 0.04], [1, 0.34, 0.06]);
          }
        } else {
          pushVertex(vertices, [px, 0.008, pz], [0.075, 0.32, 0.045]);
          pushVertex(vertices, [px + 0.035, height, pz + 0.02], [0.12, 0.48 + height * 0.22, 0.07]);
        }
      }
    }
  }
  return uploadMesh(gl, existing, vertices, gl.LINES);
}

function makeCylinder(gl: WebGLRenderingContext): Mesh {
  const vertices: number[] = [];
  const segments = 24;
  const radius = 0.55;
  const height = 1.8;
  const capColor: Vec3 = [0.012, 0.014, 0.012];

  for (let segment = 0; segment < segments; segment += 1) {
    const angleA = (segment / segments) * Math.PI * 2;
    const angleB = ((segment + 1) / segments) * Math.PI * 2;
    const ax = Math.cos(angleA) * radius;
    const az = Math.sin(angleA) * radius;
    const bx = Math.cos(angleB) * radius;
    const bz = Math.sin(angleB) * radius;
    const shade = 0.025 + 0.02 * Math.max(0, Math.cos((angleA + angleB) * 0.5));
    const sideColor: Vec3 = [shade, shade, shade];

    pushVertex(vertices, [ax, 0, az], sideColor);
    pushVertex(vertices, [bx, 0, bz], sideColor);
    pushVertex(vertices, [bx, height, bz], sideColor);
    pushVertex(vertices, [ax, 0, az], sideColor);
    pushVertex(vertices, [bx, height, bz], sideColor);
    pushVertex(vertices, [ax, height, az], sideColor);

    pushVertex(vertices, [0, height, 0], capColor);
    pushVertex(vertices, [ax, height, az], capColor);
    pushVertex(vertices, [bx, height, bz], capColor);

    pushVertex(vertices, [0, 0, 0], capColor);
    pushVertex(vertices, [bx, 0, bz], capColor);
    pushVertex(vertices, [ax, 0, az], capColor);
  }

  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

function makeHandCylinder(gl: WebGLRenderingContext): Mesh {
  const vertices: number[] = [];
  const segments = 20;
  const radius = 0.14;
  const height = 0.72;
  const capColor: Vec3 = [0.72, 0.45, 0.29];

  for (let segment = 0; segment < segments; segment += 1) {
    const angleA = (segment / segments) * Math.PI * 2;
    const angleB = ((segment + 1) / segments) * Math.PI * 2;
    const ax = Math.cos(angleA) * radius;
    const az = Math.sin(angleA) * radius;
    const bx = Math.cos(angleB) * radius;
    const bz = Math.sin(angleB) * radius;
    const light = 0.88 + Math.cos((angleA + angleB) * 0.5) * 0.1;
    const sideColor: Vec3 = [0.79 * light, 0.52 * light, 0.34 * light];

    pushVertex(vertices, [ax, 0, az], sideColor);
    pushVertex(vertices, [bx, 0, bz], sideColor);
    pushVertex(vertices, [bx, height, bz], sideColor);
    pushVertex(vertices, [ax, 0, az], sideColor);
    pushVertex(vertices, [bx, height, bz], sideColor);
    pushVertex(vertices, [ax, height, az], sideColor);

    pushVertex(vertices, [0, height, 0], capColor);
    pushVertex(vertices, [ax, height, az], capColor);
    pushVertex(vertices, [bx, height, bz], capColor);
    pushVertex(vertices, [0, 0, 0], capColor);
    pushVertex(vertices, [bx, 0, bz], capColor);
    pushVertex(vertices, [ax, 0, az], capColor);
  }

  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

function makeTokenSprite(gl: WebGLRenderingContext): Mesh {
  const vertices: number[] = [];
  const segments = 28;
  const radius = 0.3;
  const halfThickness = 0.055;
  const faceColor: Vec3 = [1, 0.72, 0.08];

  for (let segment = 0; segment < segments; segment += 1) {
    const angleA = (segment / segments) * Math.PI * 2;
    const angleB = ((segment + 1) / segments) * Math.PI * 2;
    const ax = Math.cos(angleA) * radius;
    const ay = Math.sin(angleA) * radius;
    const bx = Math.cos(angleB) * radius;
    const by = Math.sin(angleB) * radius;
    const edgeLight = 0.72 + Math.max(0, Math.cos((angleA + angleB) * 0.5)) * 0.18;
    const edgeColor: Vec3 = [edgeLight, edgeLight * 0.56, 0.025];

    pushVertex(vertices, [ax, ay, -halfThickness], edgeColor);
    pushVertex(vertices, [bx, by, -halfThickness], edgeColor);
    pushVertex(vertices, [bx, by, halfThickness], edgeColor);
    pushVertex(vertices, [ax, ay, -halfThickness], edgeColor);
    pushVertex(vertices, [bx, by, halfThickness], edgeColor);
    pushVertex(vertices, [ax, ay, halfThickness], edgeColor);

    pushVertex(vertices, [0, 0, halfThickness], faceColor);
    pushVertex(vertices, [ax, ay, halfThickness], faceColor);
    pushVertex(vertices, [bx, by, halfThickness], faceColor);
    pushVertex(vertices, [0, 0, -halfThickness], faceColor);
    pushVertex(vertices, [bx, by, -halfThickness], faceColor);
    pushVertex(vertices, [ax, ay, -halfThickness], faceColor);
  }

  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

function makeTokenLogo(
  gl: WebGLRenderingContext,
  outerRadius = 0.17,
  innerRadius = 0.08,
  color: Vec3 = [0.035, 0.22, 0.16],
): Mesh {
  const vertices: number[] = [];

  const basePath: Array<[number, number]> = [
    [0, -outerRadius],
    [outerRadius * 0.42, -outerRadius * 1.08],
    [outerRadius * 0.82, -outerRadius * 0.62],
    [outerRadius * 0.82, -innerRadius * 0.08],
    [outerRadius * 0.42, innerRadius * 0.46],
  ];
  for (let arm = 0; arm < 6; arm += 1) {
    const rotation = (arm / 6) * Math.PI * 2;
    const cosine = Math.cos(rotation);
    const sine = Math.sin(rotation);
    const rotated = basePath.map(([x, y]): Vec3 => [
      x * cosine - y * sine,
      x * sine + y * cosine,
      0.061,
    ]);
    for (let point = 0; point < rotated.length - 1; point += 1) {
      pushVertex(vertices, rotated[point], color);
      pushVertex(vertices, rotated[point + 1], color);
    }
  }

  return uploadMesh(gl, null, vertices, gl.LINES);
}

function makeSphere(gl: WebGLRenderingContext, radius: number, baseColor: Vec3): Mesh {
  const vertices: number[] = [];
  const latitudeSegments = 14;
  const longitudeSegments = 24;

  const point = (latitude: number, longitude: number): Vec3 => {
    const verticalAngle = (latitude / latitudeSegments) * Math.PI - Math.PI / 2;
    const horizontalAngle = (longitude / longitudeSegments) * Math.PI * 2;
    const ringRadius = Math.cos(verticalAngle) * radius;
    return [
      Math.cos(horizontalAngle) * ringRadius,
      Math.sin(verticalAngle) * radius,
      Math.sin(horizontalAngle) * ringRadius,
    ];
  };

  for (let latitude = 0; latitude < latitudeSegments; latitude += 1) {
    for (let longitude = 0; longitude < longitudeSegments; longitude += 1) {
      const a = point(latitude, longitude);
      const b = point(latitude, longitude + 1);
      const c = point(latitude + 1, longitude + 1);
      const d = point(latitude + 1, longitude);
      const light = 0.7 + ((a[1] + radius) / (radius * 2)) * 0.3;
      const color: Vec3 = [baseColor[0] * light, baseColor[1] * light, baseColor[2] * light];
      pushVertex(vertices, a, color);
      pushVertex(vertices, b, color);
      pushVertex(vertices, c, color);
      pushVertex(vertices, a, color);
      pushVertex(vertices, c, color);
      pushVertex(vertices, d, color);
    }
  }
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

const RED_SPHERE_ITEM = new Item(
  "Red Sphere",
  1,
  "red-sphere",
  10,
  4,
  80,
  0.8,
  (gl, size) => makeSphere(gl, size / 2, [0.96, 0.055, 0.035]),
);

const GRASS_BLOCK = new Item("Grass Block", 2, "grass-block", 4, 1, 20, 1,
  (gl, size) => makeVoxelBlock(gl, size, [0.35, 0.22, 0.12], [0.31, 0.65, 0.15]));
const STONE_BLOCK = new Item("Stone Block", 3, "stone-block", 4, 2, 30, 1,
  (gl, size) => makeVoxelBlock(gl, size, [0.47, 0.49, 0.5], [0.59, 0.61, 0.62]));
const isVoxelBlock = (item: Item): boolean => item === GRASS_BLOCK || item === STONE_BLOCK;

const ROCKET_LAUNCHER = new Item("Rocket Launcher", 4, "rocket-launcher", 16, 1, 1, 0.9,
  (gl, size) => makeBox(gl, [-0.14, -0.14, -size / 2], [0.14, 0.14, size / 2], [0.24, 0.5, 0.31]));
const HOTBAR_ITEMS: Array<Item | null> = [null, RED_SPHERE_ITEM, GRASS_BLOCK, STONE_BLOCK, ROCKET_LAUNCHER, null, null, null, null];
const ITEM_CATALOG: Item[] = [RED_SPHERE_ITEM, GRASS_BLOCK, STONE_BLOCK, ROCKET_LAUNCHER];
const itemByName = (name: string | null): Item | null => ITEM_CATALOG.find((item) => item.name === name) ?? null;

function appendBox(vertices: number[], minimum: Vec3, maximum: Vec3, color: Vec3): void {
  const [x0, y0, z0] = minimum;
  const [x1, y1, z1] = maximum;
  const faces: Vec3[][] = [
    [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
    [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]],
    [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]],
    [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]],
    [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]],
    [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
  ];

  for (const [a, b, c, d] of faces) {
    pushVertex(vertices, a, color);
    pushVertex(vertices, b, color);
    pushVertex(vertices, c, color);
    pushVertex(vertices, a, color);
    pushVertex(vertices, c, color);
    pushVertex(vertices, d, color);
  }
}

function makeBox(gl: WebGLRenderingContext, minimum: Vec3, maximum: Vec3, color: Vec3): Mesh {
  const vertices: number[] = [];
  appendBox(vertices, minimum, maximum, color);
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

const CITY_X = 24;
const CITY_Z = -34;

function makeRoyalCity(gl: WebGLRenderingContext): { mesh: Mesh; solids: Array<{ min: Vec3; max: Vec3 }> } {
  const vertices: number[] = [];
  const solids: Array<{ min: Vec3; max: Vec3 }> = [];
  const stone: Vec3 = [0.59, 0.52, 0.40];
  const trim: Vec3 = [0.76, 0.67, 0.51];
  const brick: Vec3 = [0.52, 0.18, 0.14];
  const gold: Vec3 = [0.96, 0.68, 0.19];
  const box = (a: Vec3, b: Vec3, color: Vec3, solid = true) => {
    const min: Vec3 = [a[0] + CITY_X, a[1], a[2] + CITY_Z];
    const max: Vec3 = [b[0] + CITY_X, b[1], b[2] + CITY_Z];
    appendBox(vertices, min, max, color);
    if (solid) solids.push({ min, max });
  };
  box([-2.2, 0.01, -12], [2.2, 0.035, 20], [0.48, 0.43, 0.36], false);
  box([-7, 0.01, -12], [7, 0.04, -6], [0.62, 0.55, 0.45], false);
  for (const side of [-1, 1]) {
    const x = side * 12;
    box([x - 0.55, 0, -13], [x + 0.55, 4, 12], stone);
    for (let z = -11; z < 12; z += 2) box([x - 0.55, 4, z], [x + 0.55, 4.7, z + 0.85], trim);
    for (const z of [-13, 12]) {
      box([x - 1.4, 0, z - 1.4], [x + 1.4, 6, z + 1.4], stone);
      box([x - 1.6, 5.7, z - 1.6], [x + 1.6, 6.2, z + 1.6], trim);
    }
    const inner = Math.min(side * 2.1, x), outer = Math.max(side * 2.1, x);
    box([inner, 0, 11.4], [outer, 4, 12.5], stone);
    for (let p = 3; p < 11; p += 2) box([side * p - 0.42, 4, 11.4], [side * p + 0.42, 4.7, 12.5], trim);
    const bannerX = side * 2.8;
    box([bannerX - 0.42, 1.3, 12.51], [bannerX + 0.42, 3.7, 12.56], brick, false);
    box([bannerX - 0.16, 2.35, 12.56], [bannerX + 0.16, 2.7, 12.6], gold, false);
    for (let i = 0; i < 3; i += 1) {
      const z = 6 - i * 4.2, hx = side * 7.7, h = 2.8 + i * 0.45;
      box([hx - 1.6, 0, z - 1.4], [hx + 1.6, h, z + 1.4], i === 1 ? trim : stone);
      for (let tier = 0; tier < 4; tier += 1) {
        const w = 1.78 - tier * 0.42;
        box([hx - w, h + tier * 0.23, z - 1.6], [hx + w, h + (tier + 1) * 0.23, z + 1.6], brick);
      }
      box([hx - 0.35, 0.1, z + 1.4], [hx + 0.35, 1.65, z + 1.44], [0.20, 0.12, 0.08], false);
      const stallX = side * 3.7;
      box([stallX - 0.75, 0, z - 0.52], [stallX + 0.75, 0.82, z + 0.52], [0.37, 0.23, 0.13]);
      for (const post of [-0.67, 0.67]) box([stallX + post - 0.05, 0.82, z - 0.46], [stallX + post + 0.05, 2.16, z - 0.36], stone);
      for (let stripe = 0; stripe < 6; stripe += 1) box([stallX - 0.9 + stripe * 0.3, 2.06, z - 0.65], [stallX - 0.6 + stripe * 0.3, 2.18, z + 0.65], stripe % 2 ? trim : brick);
    }
  }
  box([-12, 0, -13.5], [12, 4, -12.4], stone);
  box([-2.1, 3.1, 11.4], [2.1, 4.45, 12.5], trim);
  box([-5.2, 0, -12], [5.2, 6, -7.2], brick);
  box([-5.5, 5.75, -12.2], [5.5, 6.25, -7], trim);
  for (const x of [-5, 0, 5]) {
    const height = x === 0 ? 10 : 8.4;
    box([x - 1.2, 0, -10.8], [x + 1.2, height, -7], brick);
    box([x - 1.35, height - 0.24, -11], [x + 1.35, height, -6.8], trim);
    for (const dx of [-1, 1]) for (const z of [-10.7, -7.1]) {
      box([x + dx - 0.26, height, z - 0.26], [x + dx + 0.26, height + 0.62, z + 0.26], trim);
    }
    box([x - 0.23, 4.7, -6.98], [x + 0.23, 5.75, -6.92], [0.19, 0.07, 0.06], false);
  }
  box([-0.06, 10, -9], [0.06, 12, -8.9], gold, false);
  box([0.06, 11.05, -9.04], [1.55, 11.95, -8.87], brick, false);
  box([0.64, 11.3, -8.86], [0.97, 11.7, -8.82], gold, false);
  return { mesh: uploadMesh(gl, null, vertices, gl.TRIANGLES), solids };
}

function makeVoxelBlock(gl: WebGLRenderingContext, size: number, side: Vec3, top: Vec3): Mesh {
  const vertices: number[] = [];
  const half = size / 2;
  for (let axis = 0; axis < 3; axis += 1) {
    for (const sign of [-1, 1]) {
      const base = axis === 1 && sign > 0 ? top : side;
      const shade = axis === 1 ? (sign > 0 ? 1 : 0.58) : axis === 0 ? 0.76 : 0.89;
      const color: Vec3 = [base[0] * shade, base[1] * shade, base[2] * shade];
      for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]) {
        const point: Vec3 = [0, 0, 0];
        point[axis] = sign * half;
        point[(axis + 1) % 3] = u * half;
        point[(axis + 2) % 3] = v * half;
        pushVertex(vertices, point, color);
      }
    }
  }
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

function voxelHitDistance(origin: Vec3, direction: Vec3, center: Vec3, radius: number): number {
  let entry = -Infinity, exit = Infinity;
  for (let axis = 0; axis < 3; axis += 1) {
    const offset = origin[axis] - center[axis];
    const velocity = direction[axis];
    if (Math.abs(velocity) < 0.000001) {
      if (Math.abs(offset) > radius) return Infinity;
      continue;
    }
    const a = (-radius - offset) / velocity, b = (radius - offset) / velocity;
    entry = Math.max(entry, Math.min(a, b));
    exit = Math.min(exit, Math.max(a, b));
  }
  return entry <= exit ? (entry > 0.05 ? entry : exit) : Infinity;
}

function drawMesh(gl: WebGLRenderingContext, mesh: Mesh): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
  gl.enableVertexAttribArray(0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  gl.drawArrays(mesh.mode, 0, mesh.vertexCount);
}

function makePlayerSkin(gl: WebGLRenderingContext, guide = false): Mesh {
  const vertices: number[] = [];
  const box = (minimum: Vec3, maximum: Vec3, color: Vec3) => {
    const [x0, y0, z0] = minimum, [x1, y1, z1] = maximum;
    const faces: Vec3[][] = [
      [[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]], [[x1,y0,z0],[x0,y0,z0],[x0,y1,z0],[x1,y1,z0]],
      [[x0,y0,z0],[x0,y0,z1],[x0,y1,z1],[x0,y1,z0]], [[x1,y0,z1],[x1,y0,z0],[x1,y1,z0],[x1,y1,z1]],
      [[x0,y1,z1],[x1,y1,z1],[x1,y1,z0],[x0,y1,z0]], [[x0,y0,z0],[x1,y0,z0],[x1,y0,z1],[x0,y0,z1]],
    ];
    for (const [a,b,c,d] of faces) { pushVertex(vertices,a,color); pushVertex(vertices,b,color); pushVertex(vertices,c,color); pushVertex(vertices,a,color); pushVertex(vertices,c,color); pushVertex(vertices,d,color); }
  };
  box([-0.28,0.72,-0.16],[0.28,1.32,0.16],guide ? [0.42,0.09,0.29] : [0.1,0.42,0.82]); box([-0.22,1.32,-0.15],[0.22,1.76,0.15],[0.88,0.64,0.44]);
  box([-0.23,1.66,-0.16],[0.23,1.8,0.16],[0.12,0.07,0.035]); box([-0.22,0.05,-0.14],[-0.02,0.72,0.14],[0.11,0.16,0.3]);
  box([0.02,0.05,-0.14],[0.22,0.72,0.14],[0.11,0.16,0.3]); box([-0.48,0.72,-0.12],[-0.28,1.28,0.12],[0.88,0.64,0.44]); box([0.28,0.72,-0.12],[0.48,1.28,0.12],[0.88,0.64,0.44]);
  if (guide) {
    const hair: Vec3 = [0.055, 0.038, 0.052];
    box([-0.245,1.72,-0.19],[0.245,1.84,0.17],hair);
    box([-0.245,1.12,-0.21],[0.245,1.75,-0.16],hair);
    box([-0.25,1.29,-0.16],[-0.19,1.76,0.16],hair);
    box([0.19,1.36,-0.16],[0.25,1.76,0.16],hair);
    const gold: Vec3 = [1,0.76,0.32];
    const jade: Vec3 = [0.11,0.62,0.49];
    const petal: Vec3 = [1,0.62,0.76];
    box([0.10,1.70,0.17],[0.23,1.72,0.19],gold);
    for (let i = 0; i < 5; i += 1) {
      const angle = i * Math.PI * 2 / 5;
      const x = 0.18 + Math.cos(angle) * 0.032;
      const y = 1.72 + Math.sin(angle) * 0.032;
      box([x-0.015,y-0.015,0.19],[x+0.015,y+0.015,0.21],petal);
    }
    box([0.166,1.706,0.205],[0.194,1.734,0.221],gold);
    box([-0.285,0.79,-0.165],[0.285,0.88,0.165],jade);
    box([-0.045,0.805,0.166],[0.045,0.865,0.188],gold);
    box([-0.28,1.285,0.161],[-0.055,1.31,0.174],gold);
    box([0.055,1.285,0.161],[0.28,1.31,0.174],gold);
    for (const x of [-0.09, 0.09]) box([x-0.024,1.55,0.15],[x+0.024,1.58,0.163],hair);
    box([-0.045,1.43,0.15],[0.045,1.45,0.163],[0.58,0.23,0.22]);
    box([-0.027,0.88,0.161],[0.027,1.29,0.177],[0.95,0.84,0.76]);
  }
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

const GAME_SOUNDS = {
  hurt: [185, 55, 0.24, 0.19, 'sawtooth'],
  step: [92, 44, 0.065, 0.065, 'triangle'],
  jump: [145, 340, 0.13, 0.11, 'triangle'],
  land: [116, 42, 0.11, 0.12, 'triangle'],
  punch: [130, 62, 0.09, 0.10, 'triangle'],
  hit: [245, 75, 0.12, 0.14, 'square'],
  launch: [110, 390, 0.21, 0.13, 'sawtooth'],
  blast: [86, 28, 0.32, 0.19, 'sawtooth'],
  place: [210, 105, 0.10, 0.12, 'triangle'],
  break: [290, 48, 0.16, 0.12, 'sawtooth'],
  pickup: [490, 980, 0.19, 0.13, 'sine'],
  portal: [105, 610, 0.43, 0.12, 'triangle'],
  flightOn: [240, 570, 0.19, 0.10, 'sine'],
  flightOff: [570, 240, 0.19, 0.10, 'sine'],
  select: [525, 430, 0.055, 0.085, 'sine'],
  respawn: [255, 765, 0.30, 0.12, 'sine'],
} as const;

export default function GrasslandsGame() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mobLabelRef = useRef<HTMLDivElement>(null);
  const playSoundRef = useRef<(sound: keyof typeof GAME_SOUNDS) => void>(() => {});

  useEffect(() => {
    let audio: AudioContext | null = null;
    let output: DynamicsCompressorNode | null = null;
    const unlock = () => {
      try {
        if (!audio) {
          audio = new AudioContext();
          output = audio.createDynamicsCompressor();
          output.connect(audio.destination);
        }
        if (audio.state !== 'running') void audio.resume().catch(() => {});
      } catch { /* Audio is optional. */ }
    };
    playSoundRef.current = (sound) => {
      if (!audio || !output || audio.state !== 'running') return;
      const [start, end, duration, volume, waveform] = GAME_SOUNDS[sound];
      const now = audio.currentTime;
      const oscillator = audio.createOscillator();
      const envelope = audio.createGain();
      oscillator.type = waveform;
      oscillator.frequency.setValueAtTime(start, now);
      oscillator.frequency.exponentialRampToValueAtTime(end, now + duration);
      envelope.gain.setValueAtTime(0.001, now);
      envelope.gain.linearRampToValueAtTime(volume, now + 0.008);
      envelope.gain.exponentialRampToValueAtTime(0.001, now + duration);
      oscillator.connect(envelope);
      envelope.connect(output);
      oscillator.onended = () => { oscillator.disconnect(); envelope.disconnect(); };
      oscillator.start(now);
      oscillator.stop(now + duration);
    };
    window.addEventListener('keydown', unlock, true);
    window.addEventListener('pointerdown', unlock, true);
    return () => {
      window.removeEventListener('keydown', unlock, true);
      window.removeEventListener('pointerdown', unlock, true);
      playSoundRef.current = () => {};
      if (audio) void audio.close().catch(() => {});
    };
  }, []);
  const pausedRef = useRef(false);
  const chatOpenRef = useRef(false);
  const inventoryOpenRef = useRef(false);
  const tokenCountRef = useRef(0);
  const selectedSlotRef = useRef(0);
  const hotbarItemsRef = useRef<Array<Item | null>>([...HOTBAR_ITEMS]);
  const inventoryItemsRef = useRef<Item[]>([]);
  const localPlayerRef = useRef<{ position: Vec3; yaw: number; pitch: number }>({ position: [0, EYE_HEIGHT, 5], yaw: -Math.PI / 2, pitch: -0.14 });
  const remotePlayersRef = useRef<NetworkPlayer[]>([]);
  const networkDropsRef = useRef<NetworkDrop[]>([]);
  const pendingAttackRef = useRef<NetworkAttack | null>(null);
  const networkCombatRef = useRef({ health: 100, respawn: false });
  const networkSelfRef = useRef<{ health: number; tokens: number; dead: boolean } | null>(null);
  const networkPoseRef = useRef<{ position: Vec3; yaw: number; pitch: number } | null>(null);
  const runtimeConfigRef = useRef<RuntimeConfig>({ skyColor: SKY, walkSpeed: WALK_SPEED, jumpSpeed: JUMP_SPEED, gravity: GRAVITY, mobSpeed: 2.2, tokenReward: 500 });
  const [paused, setPaused] = useState(false);
  const [mouseCaptured, setMouseCaptured] = useState(false);
  const [tokenCount, setTokenCount] = useState(0);
  const [health, setHealth] = useState(100);
  const [selectedSlot, setSelectedSlot] = useState(0);
  const [inventoryOpen, setInventoryOpen] = useState(false);
  const [inventorySearch, setInventorySearch] = useState("");
  const [inventoryItems, setInventoryItems] = useState<Item[]>([]);
  const [hotbarItems, setHotbarItems] = useState<Array<Item | null>>([...HOTBAR_ITEMS]);
  const [itemRefreshVersion, setItemRefreshVersion] = useState(0);
  const [placedItemStatus, setPlacedItemStatus] = useState<string | null>(null);
  const [nearComputer, setNearComputer] = useState(false);
  const [gateDestination, setGateDestination] = useState<string | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isSending, setIsSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeMod, setActiveMod] = useState<{ name: string; announcement: string | null } | null>(null);
  const [onlinePlayers, setOnlinePlayers] = useState(1);

  const estimatedPromptTokens = prompt.trim() ? Math.max(1, Math.ceil(prompt.trim().length / 4) + 10) : 0;
  const tokensAfterPrompt = Math.max(0, tokenCount - estimatedPromptTokens);
  const selectedItem = hotbarItems[selectedSlot];
  const filteredCatalog = ITEM_CATALOG.filter((item) => item.name.toLowerCase().includes(inventorySearch.trim().toLowerCase()));
  const itemCatalogSignature = ITEM_CATALOG.map((item) => [item.name, item.damage, item.strength, item.maxDurability, item.size].join(":")) .join("|");

  const updateHotbar = (next: Array<Item | null>) => { hotbarItemsRef.current = next; setHotbarItems(next); };
  const updateInventory = (next: Item[]) => { inventoryItemsRef.current = next; setInventoryItems(next); };
  const closeInventory = () => {
    inventoryOpenRef.current = false; setInventoryOpen(false); pausedRef.current = false;
    canvasRef.current?.focus(); void canvasRef.current?.requestPointerLock().catch(() => {});
  };
  const addCatalogItem = (item: Item) => { if (inventoryItemsRef.current.length < 27) updateInventory([...inventoryItemsRef.current, item]); };
  const moveInventoryItemToHotbar = (index: number) => {
    const slot = hotbarItemsRef.current.findIndex((item) => item === null), item = inventoryItemsRef.current[index];
    if (slot < 0 || !item) return;
    const next = [...hotbarItemsRef.current]; next[slot] = item; updateHotbar(next);
    updateInventory(inventoryItemsRef.current.filter((_, itemIndex) => itemIndex !== index));
  };
  const moveHotbarItemToInventory = (slot: number) => {
    const item = hotbarItemsRef.current[slot];
    if (!item || inventoryItemsRef.current.length >= 27) return;
    const next = [...hotbarItemsRef.current]; next[slot] = null; updateHotbar(next); updateInventory([...inventoryItemsRef.current, item]);
  };
  const refreshItems = () => {
    updateInventory(inventoryItemsRef.current.map((item) => itemByName(item.name)).filter((item): item is Item => item !== null));
    updateHotbar(hotbarItemsRef.current.map((item) => item ? itemByName(item.name) : null));
    setItemRefreshVersion((version) => version + 1);
  };

  const resumeGame = () => {
    pausedRef.current = false;
    setPaused(false);
    canvasRef.current?.focus();
    void canvasRef.current?.requestPointerLock().catch(() => {
      // Mouse movement over the canvas remains available as a fallback.
    });
  };

  const closeChat = () => {
    chatOpenRef.current = false;
    setChatOpen(false);
    pausedRef.current = false;
    canvasRef.current?.focus();
    void canvasRef.current?.requestPointerLock().catch(() => {
      // Embedded browsers can continue with fallback mouse-look.
    });
  };

  const sendPrompt = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt || isSending || estimatedPromptTokens > tokenCountRef.current) return;

    setIsSending(true);
    setChatError(null);
    setMessages((current) => [...current, { role: "user", text: trimmedPrompt }]);
    setPrompt("");
    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: trimmedPrompt }),
      });
      const data = await response.json() as { reply?: string; error?: string; patchId?: string };
      if (!response.ok || !data.reply) throw new Error(data.error || "ChatGPT could not answer.");

      tokenCountRef.current = Math.max(0, tokenCountRef.current - estimatedPromptTokens);
      setTokenCount(tokenCountRef.current);
      setMessages((current) => [...current, { role: "assistant", text: data.reply as string }]);
      if (data.patchId) void reloadWhenDeployed(data.patchId);
      window.dispatchEvent(new Event("mods-updated"));
    } catch (reason) {
      setChatError(reason instanceof Error ? reason.message : "ChatGPT could not answer.");
    } finally {
      setIsSending(false);
    }
  };

  useEffect(() => {
    let disposed = false;
    const loadMods = async () => {
      try {
        const manifestResponse = await fetch(`/mods/manifest.json?t=${Date.now()}`, { cache: "no-store" });
        if (!manifestResponse.ok) return;
        const manifest = await manifestResponse.json() as Array<{ name: string; file: string }>;
        const config: RuntimeConfig = { skyColor: SKY, walkSpeed: WALK_SPEED, jumpSpeed: JUMP_SPEED, gravity: GRAVITY, mobSpeed: 2.2, tokenReward: 500 };
        let latest: RuntimeMod | null = null;
        for (const entry of manifest) {
          const moduleResponse = await fetch(`${entry.file}?t=${Date.now()}`, { cache: "no-store" });
          if (!moduleResponse.ok) continue;
          const source = await moduleResponse.text();
          const json = source.replace(/^\s*export\s+default\s+/, "").replace(/;\s*$/, "");
          const mod = JSON.parse(json) as RuntimeMod;
          if (mod.skyColor) config.skyColor = mod.skyColor;
          if (mod.walkSpeed !== null) config.walkSpeed = mod.walkSpeed;
          if (mod.jumpSpeed !== null) config.jumpSpeed = mod.jumpSpeed;
          if (mod.gravity !== null) config.gravity = mod.gravity;
          if (mod.mobSpeed !== null) config.mobSpeed = mod.mobSpeed;
          if (mod.tokenReward !== null) config.tokenReward = mod.tokenReward;
          latest = mod;
        }
        if (!disposed) {
          runtimeConfigRef.current = config;
          setActiveMod(latest ? { name: latest.name, announcement: latest.announcement } : null);
        }
      } catch {
        // A partially-written or invalid mod is ignored; the last valid config remains active.
      }
    };
    void loadMods();
    const interval = window.setInterval(loadMods, 2000);
    window.addEventListener("mods-updated", loadMods);
    return () => { disposed = true; window.clearInterval(interval); window.removeEventListener("mods-updated", loadMods); };
  }, []);

  useEffect(() => {
    const storageKey = "grasslands-session-v1";
    try {
      const saved = JSON.parse(window.localStorage.getItem(storageKey) ?? "null") as BrowserSession | null;
      if (saved && validSession(saved)) {
        localPlayerRef.current = { position: [...saved.position], yaw: saved.yaw, pitch: saved.pitch };
        networkCombatRef.current.health = saved.health; tokenCountRef.current = saved.tokens;
        setHealth(saved.health); setTokenCount(saved.tokens);
        updateInventory(saved.inventory.map(itemByName).filter((item): item is Item => item !== null).slice(0, 27));
        updateHotbar(Array.from({ length: 9 }, (_, index) => itemByName(saved.hotbar[index] ?? null)));
      }
    } catch {}
    const save = () => window.localStorage.setItem(storageKey, JSON.stringify({ ...localPlayerRef.current, health: networkCombatRef.current.health, tokens: tokenCountRef.current, inventory: inventoryItemsRef.current.map((item) => item.name), hotbar: hotbarItemsRef.current.map((item) => item?.name ?? null) } satisfies BrowserSession));
    const timer = window.setInterval(save, 500); window.addEventListener("pagehide", save);
    return () => { save(); window.clearInterval(timer); window.removeEventListener("pagehide", save); };
  }, []);

  useEffect(() => {
    const storageKey = "grasslands-player-id";
    let persistentPlayerId = window.localStorage.getItem(storageKey);
    if (!persistentPlayerId) { persistentPlayerId = `player_${crypto.randomUUID().replaceAll("-", "")}`; window.localStorage.setItem(storageKey, persistentPlayerId); }
    const presenceKey = "grasslands-presence-id";
    let playerId = window.sessionStorage.getItem(presenceKey);
    if (!playerId) { playerId = `${persistentPlayerId}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`; window.sessionStorage.setItem(presenceKey, playerId); }
    let stopped = false, sending = false;
    const syncPlayers = async () => {
      if (sending || stopped) return; sending = true;
      try {
        const pose = localPlayerRef.current;
        const equipped = hotbarItemsRef.current[selectedSlotRef.current];
        const attack = pendingAttackRef.current; pendingAttackRef.current = null;
        const respawnRequested = networkCombatRef.current.respawn;
        const response = await fetch("/api/multiplayer", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: playerId, position: pose.position, yaw: pose.yaw, pitch: pose.pitch, health: networkCombatRef.current.health, tokens: tokenCountRef.current, heldItem: equipped?.name ?? null, dead: networkCombatRef.current.health <= 0, respawn: respawnRequested, ...(attack ? { attack } : {}) }) });
        if (response.ok) {
          const data = await response.json() as { self?: NetworkPlayer; players?: NetworkPlayer[]; drops?: NetworkDrop[] };
          remotePlayersRef.current = Array.isArray(data.players) ? data.players : [];
          networkDropsRef.current = Array.isArray(data.drops) ? data.drops : [];
          const staleDeath = Boolean(data.self?.dead && networkCombatRef.current.respawn && !respawnRequested);
          if (data.self && !staleDeath) networkSelfRef.current = { health: data.self.health, tokens: data.self.tokens, dead: data.self.dead };
          if (respawnRequested && data.self && !data.self.dead) networkCombatRef.current.respawn = false;
          setOnlinePlayers(remotePlayersRef.current.length + 1);
        } else if (attack) pendingAttackRef.current = attack;
      } catch {} finally { sending = false; }
    };
    void syncPlayers(); const timer = window.setInterval(syncPlayers, 125);
    return () => { stopped = true; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl", { antialias: false, alpha: false });
    if (!gl) {
      setError("WebGL is unavailable. Enable hardware acceleration or try a modern browser.");
      return;
    }

    let program: WebGLProgram;
    try {
      program = createProgram(gl);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "WebGL could not start.");
      return;
    }

    const projectionLocation = gl.getUniformLocation(program, "uProjection");
    const viewLocation = gl.getUniformLocation(program, "uView");
    const modelLocation = gl.getUniformLocation(program, "uModel");
    const skyLocation = gl.getUniformLocation(program, "uSkyColor");
    const keys = new Set<string>();
    const position: Vec3 = [...localPlayerRef.current.position];
    const mobPosition: Vec3 = [3.5, 0, -9];
    const tokenPosition: Vec3 = [0, 0.5, 0];
    let mobAlive = true;
    let mobHealth = 10;
    let tokenActive = false;
    let yaw = localPlayerRef.current.yaw;
    let pitch = localPlayerRef.current.pitch;
    let verticalSpeed = 0;
    let flying = false;
    let jumpWasDown = false;
    let groundMesh: Mesh | null = null;
    let grassMesh: Mesh | null = null;
    const mobMesh = makeCylinder(gl);
    const royalCity = makeRoyalCity(gl);
    const baddieMesh = makeBox(gl, [-0.4, 0, -0.32], [0.4, 1.32, 0.32], [0.83, 0.25, 0.09]);
    const baddieEyeMesh = makeBox(gl, [-0.075, -0.07, 0], [0.075, 0.07, 0.04], [1, 0.88, 0.21]);
    const baddies: Array<{ home: Vec3; position: Vec3; health: number; respawn: number; cooldown: number; heading: number }> =
      ([[7, 0, -5], [-8, 0, -4], [2, 0, -15]] as Vec3[]).map((home) => ({
        home, position: [...home], health: 12, respawn: 0, cooldown: 0, heading: 0,
      }));
    const superman = { position: [0, 3, -5] as Vec3, health: 32, heading: 0, cooldown: 2, aim: null as Vec3 | null, beam: 0 };
    const supermanMesh = (() => {
      const vertices: number[] = [];
      const blue: Vec3 = [0.06, 0.29, 0.94], red: Vec3 = [0.9, 0.025, 0.065];
      appendBox(vertices, [-0.28, 0.55, -0.15], [0.28, 1.28, 0.15], blue);
      appendBox(vertices, [-0.23, 1.28, -0.17], [0.23, 1.74, 0.17], [0.91, 0.67, 0.47]);
      appendBox(vertices, [-0.24, 1.65, -0.18], [0.24, 1.82, 0.18], [0.035, 0.035, 0.06]);
      appendBox(vertices, [-0.36, 0.13, -0.31], [0.36, 1.26, -0.16], red);
      appendBox(vertices, [-0.19, 0.93, 0.15], [0.19, 1.19, 0.18], red);
      appendBox(vertices, [-0.09, 0.99, 0.18], [0.09, 1.13, 0.2], [1, 0.83, 0.1]);
      for (const side of [-1, 1]) {
        const x = side * 0.14, arm = side * 0.38, eye = side * 0.09;
        appendBox(vertices, [x - 0.10, 0.18, -0.12], [x + 0.10, 0.56, 0.12], blue);
        appendBox(vertices, [x - 0.11, 0, -0.12], [x + 0.11, 0.2, 0.17], red);
        appendBox(vertices, [arm - 0.10, 0.73, -0.11], [arm + 0.10, 1.26, 0.11], blue);
        appendBox(vertices, [eye - 0.032, 1.49, 0.17], [eye + 0.032, 1.54, 0.19], red);
      }
      return uploadMesh(gl, null, vertices, gl.TRIANGLES);
    })();
    const supermanLaser = uploadMesh(gl, null, [0, 0, 0, 1, 0.1, 0.14, 0, 0, 1, 1, 0.45, 0.35], gl.LINES);
    const god = { position: [7, 4, -9] as Vec3, health: 30, heading: 0 };
    const godMesh = (() => {
      const vertices: number[] = [];
      const gold: Vec3 = [1, 0.78, 0.2];
      appendBox(vertices, [-0.37, 0, -0.24], [0.37, 1.25, 0.24], [0.92, 0.9, 0.98]);
      appendBox(vertices, [-0.38, 0.68, -0.25], [0.38, 0.84, 0.25], gold);
      appendBox(vertices, [-0.23, 1.25, -0.19], [0.23, 1.73, 0.19], [0.89, 0.63, 0.42]);
      appendBox(vertices, [-0.24, 1.24, 0.17], [0.24, 1.46, 0.25], [1, 0.98, 0.89]);
      for (let i = 0; i < 16; i += 1) {
        const angle = i * Math.PI / 8;
        const x = Math.cos(angle) * 0.36, z = Math.sin(angle) * 0.36;
        appendBox(vertices, [x - 0.077, 1.92, z - 0.077], [x + 0.077, 1.98, z + 0.077], gold);
      }
      return uploadMesh(gl, null, vertices, gl.TRIANGLES);
    })();
    const godBeam = uploadMesh(gl, null, [0, 0, 0, 1, 0.93, 0.53, 0, 0, 1, 1, 0.67, 0.08], gl.LINES);
    let duelClock = 0;
    let duelTurn = 0;
    const duelCounterDamage = Math.random() < 0.5 ? 8 : 6;
    let duelCooldown = 1.5;
    let duelBeam: { start: Vec3; end: Vec3; golden: boolean; remaining: number } | null = null;
    let duelAnnounced = false;
    const supermanEyes = (): Vec3 => [superman.position[0], superman.position[1] + 1.52, superman.position[2]];
    const dropCreatureTokens = ([x, , z]: Vec3) => {
      placedItems.push({ item: RED_SPHERE_ITEM, position: [x, 0.5, z], durability: RED_SPHERE_ITEM.maxDurability, metadata: { collectible: true, tokenReward: runtimeConfigRef.current.tokenReward } });
      void saveGameState();
    };
    const damageSuperman = (damage: number) => {
      if (superman.health <= 0) return;
      superman.health = Math.max(0, superman.health - damage);
      if (superman.health === 0) {
        placedItems.push({ item: RED_SPHERE_ITEM, position: [superman.position[0], 0.5, superman.position[2]], durability: RED_SPHERE_ITEM.maxDurability, metadata: { collectible: true } });
        dropCreatureTokens(superman.position);
      }
      playSound('hit');
      setPlacedItemStatus(superman.health ? `Superman: ${superman.health}/32 health` : 'Superman defeated! Walk over the Red Sphere to collect it.');
    };
    const playerSkinMesh = makePlayerSkin(gl);
    const guideMesh = makePlayerSkin(gl, true);
    const guidePosition: Vec3 = [2.5, 0, 0];
    const guideHitDistance = () => voxelHitDistance(position, [Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch), Math.sin(yaw) * Math.cos(pitch)], [guidePosition[0], 0.92, guidePosition[2]], 0.92);
    const handMesh = makeHandCylinder(gl);
    const gatePillar = makeBox(gl, [-0.17, 0.28, -0.2], [0.17, 2.9, 0.2], [0.085, 0.045, 0.13]);
    const gateBeam = makeBox(gl, [-1.12, 0, -0.22], [1.12, 0.28, 0.22], [0.13, 0.07, 0.19]);
    const gateField = makeBox(gl, [-0.78, 0.28, -0.06], [0.78, 2.9, 0.06], [0.43, 0.09, 0.75]);
    const gateGlint = makeBox(gl, [-0.022, -0.22, -0.075], [0.022, 0.22, 0.075], [0.86, 0.52, 1]);
    const nearGate = () => Math.hypot(position[0] - (isNether(position[0]) ? NETHER_GATE_X : GRASSLANDS_GATE_X), position[2]) < 3
      && Math.abs(position[1] - EYE_HEIGHT) < 1.25;
    let lastGateDestination: string | null = null;
    const tokenMesh = makeTokenSprite(gl);
    const tokenLogoMesh = makeTokenLogo(gl);
    const computerBodyMesh = makeBox(gl, [-0.9, 0.65, -0.12], [0.9, 1.85, 0.18], [0.075, 0.085, 0.08]);
    const computerScreenMesh = makeBox(gl, [-0.72, 0.82, 0.185], [0.72, 1.68, 0.23], [0.025, 0.18, 0.14]);
    const computerStandMesh = makeBox(gl, [-0.1, 0.15, -0.04], [0.1, 0.65, 0.1], [0.1, 0.11, 0.1]);
    const computerBaseMesh = makeBox(gl, [-0.42, 0.08, -0.2], [0.42, 0.15, 0.28], [0.095, 0.105, 0.095]);
    const computerKeyboardMesh = makeBox(gl, [-0.52, 0.08, 0.34], [0.52, 0.14, 0.76], [0.07, 0.08, 0.07]);
    const computerLogoMesh = makeTokenLogo(gl, 0.38, 0.18, [0.72, 1, 0.88]);
    const itemModels = new Map<Item, Mesh>();
    for (const item of ITEM_CATALOG) {
      if (item && !itemModels.has(item)) itemModels.set(item, item.createModel(gl));
    }
    const getItemModel = (item: Item): Mesh => {
      const existing = itemModels.get(item);
      if (existing) return existing;
      const created = item.createModel(gl); itemModels.set(item, created); return created;
    };
    const placedItems: PlacedItem[] = [];
    let groundCenterX = Number.NaN;
    let groundCenterZ = Number.NaN;
    let grassCenterX = Number.NaN;
    let grassCenterZ = Number.NaN;
    let animationFrame = 0;
    let stateSaveInterval = 0;
    let previousTime = performance.now();
    let pointerWasLocked = false;
    let punchStartedAt = Number.NEGATIVE_INFINITY;
    const rocketMesh = makeSphere(gl, 0.13, [1, 0.57, 0.08]);
    const blastMesh = makeSphere(gl, 1, [1, 0.32, 0.05]);
    let rocket: { position: Vec3; direction: Vec3; remaining: number } | null = null;
    let blast: { position: Vec3; remaining: number } | null = null;
    let wasNearComputer = false;
    let fallbackMouseX: number | null = null;
    let fallbackMouseY: number | null = null;
    let fallbackTurnX = 0;
    let fallbackTurnY = 0;
    let playerHealth = networkCombatRef.current.health;
    let respawnIn = 0;
    let stepDistance = 0;
    const playSound = (sound: keyof typeof GAME_SOUNDS) => playSoundRef.current(sound);
    const takeDamage = (nextHealth: number) => {
      if (nextHealth < playerHealth) playSound('hurt');
      playerHealth = nextHealth;
      networkCombatRef.current.health = nextHealth;
      setHealth(nextHealth);
      if (nextHealth === 0) { respawnIn = 1.8; keys.clear(); }
    };

    const saveGameState = async () => {
      const state: PersistentGameState = {
        tokens: tokenCountRef.current,
        player: { position: [...position] as Vec3, yaw, pitch },
        placedItems: placedItems.map((placed) => ({ item: placed.item.name, position: [...placed.position] as Vec3, durability: placed.durability, ...(placed.metadata ? { metadata: placed.metadata } : {}) })),
        mob: { alive: mobAlive, health: mobHealth, position: [...mobPosition] as Vec3 },
        tokenDrop: { active: tokenActive, position: [...tokenPosition] as Vec3 },
        inventory: inventoryItemsRef.current.map((item) => item.name),
        hotbar: hotbarItemsRef.current.map((item) => item?.name ?? null),
      };
      try { await fetch("/api/game-state", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(state) }); } catch {}
    };
    void fetch("/api/game-state", { cache: "no-store" }).then((response) => response.ok ? response.json() as Promise<PersistentGameState> : Promise.reject()).then((state) => {
      mobAlive = state.mob.alive; mobHealth = state.mob.health; mobPosition.splice(0, 3, ...state.mob.position);
      tokenActive = state.tokenDrop.active; tokenPosition.splice(0, 3, ...state.tokenDrop.position);
      placedItems.splice(0, placedItems.length, ...state.placedItems.map((saved) => {
        const item = itemByName(saved.item);
        return item ? { item, position: [...saved.position] as Vec3, durability: saved.durability, ...(saved.metadata ? { metadata: saved.metadata } : {}) } : null;
      }).filter((placed): placed is PlacedItem => placed !== null));
    }).catch(() => {});
    stateSaveInterval = window.setInterval(() => { void saveGameState(); }, 3000);

    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(SKY[0], SKY[1], SKY[2], 1);
    gl.uniform3f(skyLocation, ...SKY);

    const clearKeys = () => keys.clear();
    const pauseGame = () => {
      pausedRef.current = true;
      setPaused(true);
      clearKeys();
      fallbackMouseX = null;
      fallbackMouseY = null;
      fallbackTurnX = 0;
      fallbackTurnY = 0;
    };
    const captureMouse = () => {
      if (!pausedRef.current && document.pointerLockElement !== canvas) {
        void canvas.requestPointerLock().catch(() => {
          // Pointer lock can be blocked by an embedded browser host.
        });
      }
    };
    const travelThroughGate = () => {
      const returning = isNether(position[0]);
      position.splice(0, 3, returning ? GRASSLANDS_GATE_X : NETHER_GATE_X, EYE_HEIGHT, 2.4);
      verticalSpeed = 0;
      clearKeys();
      yaw = Math.PI / 2;
      pitch = 0;
      localPlayerRef.current = { position: [...position], yaw, pitch };
      stepDistance = 0;
      playSound('portal');
      setPlacedItemStatus(returning ? "Returned to the grasslands" : "Entered the Nether");
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.code === "KeyE" && !chatOpenRef.current) {
        event.preventDefault();
        if (inventoryOpenRef.current) closeInventory();
        else { inventoryOpenRef.current = true; pausedRef.current = true; clearKeys(); setPaused(false); setInventoryOpen(true); if (document.pointerLockElement === canvas) document.exitPointerLock(); }
        return;
      }
      if (inventoryOpenRef.current) { if (event.code === "Escape") { event.preventDefault(); closeInventory(); } return; }
      if (chatOpenRef.current) {
        if (event.code === "Escape") {
          event.preventDefault();
          closeChat();
        }
        return;
      }
      if (event.code === "KeyF" && !event.repeat && !pausedRef.current && playerHealth > 0 && nearGate()) {
        event.preventDefault();
        travelThroughGate();
        return;
      }
      if (event.code === "KeyG" && !event.repeat && !pausedRef.current && playerHealth > 0) {
        event.preventDefault();
        flying = !flying;
        playSound(flying ? 'flightOn' : 'flightOff');
        verticalSpeed = 0;
        jumpWasDown = keys.has("Space");
        setPlacedItemStatus(flying ? "Flight on · Space to rise, Left Shift to descend" : "Flight off");
        return;
      }
      if (/^Digit[1-9]$/.test(event.code)) {
        const slot = Number(event.code.slice(-1)) - 1;
        if (selectedSlotRef.current !== slot) playSound('select');
        selectedSlotRef.current = slot;
        setSelectedSlot(slot);
        event.preventDefault();
        return;
      }
      if (event.code === "Escape" && !pausedRef.current) {
        event.preventDefault();
        pauseGame();
        if (document.pointerLockElement === canvas) document.exitPointerLock();
        return;
      }
      if (["KeyW", "KeyA", "KeyS", "KeyD", "Space", "ShiftLeft"].includes(event.code)) {
        event.preventDefault();
        if (!pausedRef.current) {
          captureMouse();
          keys.add(event.code);
        }
      }
    };
    const handleKeyUp = (event: KeyboardEvent) => keys.delete(event.code);
    const handleMouseMove = (event: MouseEvent) => {
      if (pausedRef.current) return;
      if (document.pointerLockElement === canvas) {
        yaw += event.movementX * MOUSE_SENSITIVITY;
        pitch = Math.max(-Math.PI * 0.494, Math.min(Math.PI * 0.494, pitch - event.movementY * MOUSE_SENSITIVITY));
        return;
      }

      // Fallback for embedded browsers that block Pointer Lock. Normal mouse
      // movement still rotates the view, while edge pressure keeps turning so
      // reaching the physical screen boundary never freezes the camera.
      if (event.target !== canvas) {
        fallbackMouseX = null;
        fallbackMouseY = null;
        fallbackTurnX = 0;
        fallbackTurnY = 0;
        return;
      }
      if (fallbackMouseX !== null && fallbackMouseY !== null) {
        yaw += (event.clientX - fallbackMouseX) * MOUSE_SENSITIVITY;
        pitch = Math.max(
          -Math.PI * 0.494,
          Math.min(Math.PI * 0.494, pitch - (event.clientY - fallbackMouseY) * MOUSE_SENSITIVITY),
        );
      }
      fallbackMouseX = event.clientX;
      fallbackMouseY = event.clientY;

      const bounds = canvas.getBoundingClientRect();
      const normalizedX = ((event.clientX - bounds.left) / bounds.width) * 2 - 1;
      const normalizedY = ((event.clientY - bounds.top) / bounds.height) * 2 - 1;
      const edgePressure = (value: number) => {
        const amount = Math.max(0, (Math.abs(value) - 0.72) / 0.28);
        return Math.sign(value) * Math.min(amount, 1);
      };
      fallbackTurnX = edgePressure(normalizedX) * 1.9;
      fallbackTurnY = edgePressure(normalizedY) * 1.45;
    };
    const handlePointerLock = () => {
      const isLocked = document.pointerLockElement === canvas;
      setMouseCaptured(isLocked);
      if (isLocked) {
        fallbackMouseX = null;
        fallbackMouseY = null;
        fallbackTurnX = 0;
        fallbackTurnY = 0;
      }
      if (!isLocked && pointerWasLocked && !chatOpenRef.current && !inventoryOpenRef.current) pauseGame();
      pointerWasLocked = isLocked;
    };
    const hitNetworkPlayer = (range: number, damage: number): boolean => {
      const direction: Vec3 = [Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch), Math.sin(yaw) * Math.cos(pitch)];
      let nearest: { player: NetworkPlayer; distance: number } | null = null;
      for (const remote of remotePlayersRef.current) {
        if (remote.dead || remote.health <= 0) continue;
        const center: Vec3 = [remote.position[0], remote.position[1] - EYE_HEIGHT + 0.95, remote.position[2]];
        const offset = subtract(center, position), along = dot(offset, direction);
        if (along <= 0 || along > range) continue;
        const miss = Math.hypot(offset[0] - direction[0] * along, offset[1] - direction[1] * along, offset[2] - direction[2] * along);
        if (miss <= 0.58 && (!nearest || along < nearest.distance)) nearest = { player: remote, distance: along };
      }
      if (!nearest) return false;
      pendingAttackRef.current = { targetId: nearest.player.id, damage, nonce: crypto.randomUUID() };
      setPlacedItemStatus(`Hit player for ${damage} damage`);
      return true;
    };
    const handleCanvasPointerDown = (event: PointerEvent) => {
      event.preventDefault();
      canvas.focus();
      if (event.button === 0 && !pausedRef.current && playerHealth > 0) {
        const guideDistance = guideHitDistance();
        if (guideDistance > 0 && guideDistance <= 2.8) {
          setPlacedItemStatus("Mei: Welcome to the grasslands! The computer next to me can help you change the world.");
          captureMouse();
          return;
        }
        const toComputerX = -position[0];
        const toComputerZ = -position[2];
        const distanceToComputer = Math.hypot(toComputerX, toComputerZ);
        const facingComputer = distanceToComputer > 0
          ? (Math.cos(yaw) * toComputerX + Math.sin(yaw) * toComputerZ) / distanceToComputer
          : 1;
        if (distanceToComputer <= 2.8 && facingComputer > 0.78) {
          chatOpenRef.current = true;
          pausedRef.current = true;
          clearKeys();
          setPaused(false);
          setChatOpen(true);
          setChatError(null);
          if (document.pointerLockElement === canvas) document.exitPointerLock();
          return;
        }

        const equippedItem = hotbarItemsRef.current[selectedSlotRef.current];
        if (equippedItem === ROCKET_LAUNCHER) {
          if (!rocket && !blast) {
            playSound('launch');
            rocket = { position: [...position], direction: [Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch), Math.sin(yaw) * Math.cos(pitch)], remaining: 32 };
          }
          captureMouse();
          return;
        }
        punchStartedAt = performance.now();
        if (hitNetworkPlayer(2.8, equippedItem?.damage ?? 4)) { playSound('hit'); captureMouse(); return; }
        if (!equippedItem) playSound('punch');

        const aim: Vec3 = [Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch), Math.sin(yaw) * Math.cos(pitch)];
        if (superman.health > 0) {
          const distance = voxelHitDistance(position, aim, [superman.position[0], superman.position[1] + 0.9, superman.position[2]], 0.78);
          if (distance > 0 && distance <= 2.8) { damageSuperman(equippedItem?.damage ?? 4); captureMouse(); return; }
        }
        let targetBaddie: typeof baddies[number] | undefined;
        let closestBaddie = 2.8;
        for (const baddie of baddies) {
          if (baddie.health <= 0) continue;
          const offset = subtract([baddie.position[0], 0.72, baddie.position[2]], position);
          const along = dot(offset, aim);
          if (along > 0 && along < closestBaddie && dot(offset, offset) - along * along <= 0.62 ** 2) {
            closestBaddie = along;
            targetBaddie = baddie;
          }
        }
        if (targetBaddie) {
          playSound('hit');
          targetBaddie.health = Math.max(0, targetBaddie.health - (equippedItem?.damage ?? 4));
          if (targetBaddie.health === 0) {
            targetBaddie.respawn = 20;
            dropCreatureTokens(targetBaddie.position);
          }
          setPlacedItemStatus(targetBaddie.health ? `Baddie: ${targetBaddie.health}/12 health` : "Baddie defeated!");
          captureMouse();
          return;
        }

        if (mobAlive) {
          const toMobX = mobPosition[0] - position[0];
          const toMobZ = mobPosition[2] - position[2];
          const distanceToMob = Math.hypot(toMobX, toMobZ);
          const facingMob = distanceToMob > 0
            ? (Math.cos(yaw) * toMobX + Math.sin(yaw) * toMobZ) / distanceToMob
            : 1;
          if (distanceToMob <= 2.5 && facingMob > 0.82) {
            playSound('hit');
            mobHealth -= equippedItem ? equippedItem.damage : 4;
            if (mobHealth <= 0) {
              mobAlive = false;
              tokenActive = true;
              tokenPosition[0] = mobPosition[0];
              tokenPosition[1] = 0.5;
              tokenPosition[2] = mobPosition[2];
            }
            captureMouse();
            return;
          }
        }

        const lookX = Math.cos(yaw) * Math.cos(pitch);
        const lookY = Math.sin(pitch);
        const lookZ = Math.sin(yaw) * Math.cos(pitch);
        const distanceToGround = lookY < -0.025 ? -position[1] / lookY : Number.POSITIVE_INFINITY;
        let nearestDistance = distanceToGround > 0 ? distanceToGround : Number.POSITIVE_INFINITY;
        let targetedItem: PlacedItem | null = null;

        for (const placedItem of placedItems) {
          if (placedItem.metadata?.collectible === true) continue;
          const radius = placedItem.item.size / 2;
          const offsetX = position[0] - placedItem.position[0];
          const offsetY = position[1] - placedItem.position[1];
          const offsetZ = position[2] - placedItem.position[2];
          const alongRay = offsetX * lookX + offsetY * lookY + offsetZ * lookZ;
          const fromCenterSquared = offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ;
          const discriminant = alongRay * alongRay - (fromCenterSquared - radius * radius);
          const hitDistance = isVoxelBlock(placedItem.item)
            ? voxelHitDistance(position, aim, placedItem.position, radius)
            : discriminant < 0 ? Infinity : -alongRay - Math.sqrt(discriminant);
          if (hitDistance > 0.05 && hitDistance < nearestDistance && hitDistance <= 18) {
            nearestDistance = hitDistance;
            targetedItem = placedItem;
          }
        }

        if (!equippedItem && targetedItem) {
          const durabilityDamage = Math.max(1, Math.ceil(10 / Math.max(1, targetedItem.item.strength)));
          targetedItem.durability = Math.max(0, targetedItem.durability - durabilityDamage);
          setPlacedItemStatus(
            `${targetedItem.item.name}: ${targetedItem.durability}/${targetedItem.item.maxDurability} durability`,
          );
          if (targetedItem.durability === 0) {
            playSound('break');
            placedItems.splice(placedItems.indexOf(targetedItem), 1);
          }
          captureMouse();
          return;
        }

        if (equippedItem) {
          if (nearestDistance <= (isVoxelBlock(equippedItem) ? 6 : 18)) {
            const gridCenter = (value: number) => Math.floor(value) + 0.5;
            let placementPosition: Vec3;
            if (targetedItem) {
              const hitPoint: Vec3 = [
                position[0] + lookX * nearestDistance,
                position[1] + lookY * nearestDistance,
                position[2] + lookZ * nearestDistance,
              ];
              const delta = subtract(hitPoint, targetedItem.position);
              const axis = Math.abs(delta[0]) >= Math.abs(delta[1]) && Math.abs(delta[0]) >= Math.abs(delta[2])
                ? 0 : Math.abs(delta[1]) >= Math.abs(delta[2]) ? 1 : 2;
              const face: Vec3 = [0, 0, 0];
              face[axis] = Math.sign(delta[axis]) || 1;
              placementPosition = [
                gridCenter(targetedItem.position[0]) + face[0],
                Math.max(0.5, gridCenter(targetedItem.position[1]) + face[1]),
                gridCenter(targetedItem.position[2]) + face[2],
              ];
            } else {
              placementPosition = [
                gridCenter(position[0] + lookX * nearestDistance),
                0.5,
                gridCenter(position[2] + lookZ * nearestDistance),
              ];
            }
            if (isVoxelBlock(equippedItem) &&
                Math.abs(position[0] - placementPosition[0]) < 0.77 &&
                Math.abs(position[2] - placementPosition[2]) < 0.77 &&
                position[1] > placementPosition[1] - 0.5 &&
                position[1] - EYE_HEIGHT < placementPosition[1] + 0.5) {
              setPlacedItemStatus("You can't place a block inside yourself");
              captureMouse();
              return;
            }
            const insideCity = royalCity.solids.some(({ min, max }) => placementPosition.every((coordinate, axis) =>
              coordinate + equippedItem.size / 2 > min[axis] && coordinate - equippedItem.size / 2 < max[axis]));
            const occupied = insideCity || placedItems.some((placed) =>
              Math.abs(placed.position[0] - placementPosition[0]) < 0.01
              && Math.abs(placed.position[1] - placementPosition[1]) < 0.01
              && Math.abs(placed.position[2] - placementPosition[2]) < 0.01,
            );
            if (occupied) {
              setPlacedItemStatus("That grid cell is already occupied");
              captureMouse();
              return;
            }
            placedItems.push({
              item: equippedItem,
              position: placementPosition,
              durability: equippedItem.maxDurability,
            });
            playSound('place');
            setPlacedItemStatus(`Placed ${equippedItem.name}: ${equippedItem.maxDurability}/${equippedItem.maxDurability} durability`);
            captureMouse();
            return;
          }
        }

      }
      captureMouse();
    };

    window.addEventListener("keydown", handleKeyDown, { passive: false });
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", clearKeys);
    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("pointerlockchange", handlePointerLock);
    canvas.addEventListener("pointerdown", handleCanvasPointerDown);

    const frame = (time: number) => {
      const deltaTime = Math.min((time - previousTime) / 1000, 0.05);
      previousTime = time;

      const networkSelf = networkSelfRef.current; networkSelfRef.current = null;
      const networkPose = networkPoseRef.current; networkPoseRef.current = null;
      if (networkPose) { position.splice(0, 3, ...networkPose.position); yaw = networkPose.yaw; pitch = networkPose.pitch; verticalSpeed = 0; }
      if (networkSelf) {
        if (networkSelf.tokens !== tokenCountRef.current) { tokenCountRef.current = networkSelf.tokens; setTokenCount(networkSelf.tokens); }
        if (networkSelf.health < playerHealth || (networkSelf.dead && playerHealth > 0)) {
          takeDamage(networkSelf.dead ? 0 : networkSelf.health);
        }
      }
      if (playerHealth === 0) {
        respawnIn -= deltaTime;
        if (respawnIn <= 0) {
          playSound('respawn');
          position.splice(0, 3, 0, EYE_HEIGHT, 5); playerHealth = 100;
          networkCombatRef.current.health = 100; networkCombatRef.current.respawn = true; setHealth(100);
        }
      }

      if (!pausedRef.current && playerHealth > 0) {
        if (document.pointerLockElement !== canvas) {
          yaw += fallbackTurnX * deltaTime;
          pitch = Math.max(-Math.PI * 0.494, Math.min(Math.PI * 0.494, pitch - fallbackTurnY * deltaTime));
        }

        const beforeMove: Vec3 = [...position];
        const forward: Vec3 = [Math.cos(yaw), 0, Math.sin(yaw)];
        const right: Vec3 = [-forward[2], 0, forward[0]];
        let movementX = 0;
        let movementZ = 0;
        if (keys.has("KeyW")) { movementX += forward[0]; movementZ += forward[2]; }
        if (keys.has("KeyS")) { movementX -= forward[0]; movementZ -= forward[2]; }
        if (keys.has("KeyD")) { movementX += right[0]; movementZ += right[2]; }
        if (keys.has("KeyA")) { movementX -= right[0]; movementZ -= right[2]; }
        const movementLength = Math.hypot(movementX, movementZ);
        if (movementLength > 0) {
          position[0] += (movementX / movementLength) * runtimeConfigRef.current.walkSpeed * deltaTime;
          position[2] += (movementZ / movementLength) * runtimeConfigRef.current.walkSpeed * deltaTime;
        }

        // Resolve overlaps by pushing the player to the nearest free point.
        // Reverting movement could leave the player permanently trapped when an
        // item was placed around them or two item colliders overlapped.
        const playerRadius = 0.27;
        let citySupportHeight = 0;
        if (Math.abs(position[0] - CITY_X) < 15 && Math.abs(position[2] - CITY_Z) < 16) {
          const feet = position[1] - EYE_HEIGHT;
          for (let pass = 0; pass < 2; pass += 1) {
            for (const { min, max } of royalCity.solids) {
              const left = min[0] - playerRadius, right = max[0] + playerRadius;
              const back = min[2] - playerRadius, front = max[2] + playerRadius;
              if (position[0] <= left || position[0] >= right || position[2] <= back || position[2] >= front) continue;
              if (feet >= max[1] - 0.05) { citySupportHeight = Math.max(citySupportHeight, max[1]); continue; }
              if (position[1] <= min[1] + 0.05) continue;
              const distances = [position[0] - left, right - position[0], position[2] - back, front - position[2]];
              const nearest = distances.indexOf(Math.min(...distances));
              if (nearest === 0) position[0] = left;
              else if (nearest === 1) position[0] = right;
              else if (nearest === 2) position[2] = back;
              else position[2] = front;
            }
          }
        }
        for (let pass = 0; pass < 3; pass += 1) {
          for (const placedItem of placedItems) {
            if (placedItem.metadata?.collectible === true) continue;
            const itemRadius = placedItem.item.size / 2;
            const itemBottom = placedItem.position[1] - itemRadius;
            const itemTop = placedItem.position[1] + itemRadius;
            const feetHeight = position[1] - EYE_HEIGHT;
            const playerTop = position[1];
            if (feetHeight >= itemTop - 0.05 || playerTop <= itemBottom + 0.05) continue;

            const offsetX = position[0] - placedItem.position[0];
            const offsetZ = position[2] - placedItem.position[2];
            const minimumDistance = itemRadius + playerRadius;
            if (isVoxelBlock(placedItem.item)) {
              const overlapX = minimumDistance - Math.abs(offsetX);
              const overlapZ = minimumDistance - Math.abs(offsetZ);
              if (overlapX > 0 && overlapZ > 0) {
                if (overlapX < overlapZ) position[0] += (Math.sign(offsetX) || 1) * overlapX;
                else position[2] += (Math.sign(offsetZ) || 1) * overlapZ;
              }
              continue;
            }
            const distance = Math.hypot(offsetX, offsetZ);
            if (distance >= minimumDistance) continue;

            let normalX = distance > 0.0001 ? offsetX / distance : 0;
            let normalZ = distance > 0.0001 ? offsetZ / distance : 0;
            if (distance <= 0.0001) {
              if (movementLength > 0) {
                normalX = -movementX / movementLength;
                normalZ = -movementZ / movementLength;
              } else {
                normalX = Math.cos(yaw + Math.PI);
                normalZ = Math.sin(yaw + Math.PI);
              }
            }
            position[0] = placedItem.position[0] + normalX * minimumDistance;
            position[2] = placedItem.position[2] + normalZ * minimumDistance;
          }
        }

        let supportHeight = citySupportHeight;
        for (const placedItem of placedItems) {
          if (placedItem.metadata?.collectible === true) continue;
          const horizontalDistance = Math.hypot(
            position[0] - placedItem.position[0],
            position[2] - placedItem.position[2],
          );
          const onItem = isVoxelBlock(placedItem.item)
            ? Math.max(Math.abs(position[0] - placedItem.position[0]), Math.abs(position[2] - placedItem.position[2])) <= placedItem.item.size / 2 + playerRadius
            : horizontalDistance <= placedItem.item.size * 0.42;
          if (onItem && (!isVoxelBlock(placedItem.item) || placedItem.position[1] + placedItem.item.size / 2 <= position[1] - EYE_HEIGHT + 0.08)) {
            supportHeight = Math.max(
              supportHeight,
              placedItem.position[1] + placedItem.item.size / 2,
            );
          }
        }
        const feetBeforeGravity = position[1] - EYE_HEIGHT;
        const isSupported = Math.abs(feetBeforeGravity - supportHeight) <= 0.08;
        const jumpIsDown = keys.has("Space");
        if (flying) {
          verticalSpeed = (Number(jumpIsDown) - Number(keys.has("ShiftLeft"))) * 6;
        } else {
          if (jumpIsDown && !jumpWasDown && isSupported) {
            verticalSpeed = runtimeConfigRef.current.jumpSpeed;
            playSound('jump');
          }
          verticalSpeed -= runtimeConfigRef.current.gravity * deltaTime;
        }
        jumpWasDown = jumpIsDown;
        const fallingSpeed = verticalSpeed;
        position[1] += verticalSpeed * deltaTime;
        const feetAfterGravity = position[1] - EYE_HEIGHT;
        if (verticalSpeed <= 0 && supportHeight > 0 && feetBeforeGravity >= supportHeight - 0.08 && feetAfterGravity <= supportHeight) {
          position[1] = EYE_HEIGHT + supportHeight;
          verticalSpeed = 0;
        }
        if (position[1] < EYE_HEIGHT) { position[1] = EYE_HEIGHT; verticalSpeed = 0; }
        if (!flying && fallingSpeed < -2 && verticalSpeed === 0) {
          playSound('land');
          stepDistance = 0;
        } else if (!flying && isSupported && verticalSpeed === 0 && movementLength > 0) {
          stepDistance += Math.hypot(position[0] - beforeMove[0], position[2] - beforeMove[2]);
          if (stepDistance >= 2.35) { playSound('step'); stepDistance = 0; }
        } else if (flying || !isSupported || verticalSpeed !== 0) {
          stepDistance = 0;
        }

        // Check where the movement segment crosses the portal plane so fast movement cannot skip it.
        if ((beforeMove[2] > 0 && position[2] <= 0) || (beforeMove[2] < 0 && position[2] >= 0)) {
          const fraction = beforeMove[2] / (beforeMove[2] - position[2]);
          const crossingX = beforeMove[0] + (position[0] - beforeMove[0]) * fraction;
          const crossingY = beforeMove[1] + (position[1] - beforeMove[1]) * fraction;
          const portalX = isNether(crossingX) ? NETHER_GATE_X : GRASSLANDS_GATE_X;
          if (Math.abs(crossingX - portalX) <= 0.78 && crossingY >= 0.28 && crossingY <= 2.9) {
            travelThroughGate();
          }
        }

        if (mobAlive && isNether(position[0]) === isNether(mobPosition[0])) {
          const toPlayerX = position[0] - mobPosition[0];
          const toPlayerZ = position[2] - mobPosition[2];
          const distanceToPlayer = Math.hypot(toPlayerX, toPlayerZ);
          if (distanceToPlayer > 1.45) {
            const mobSpeed = runtimeConfigRef.current.mobSpeed;
            const travel = Math.min(mobSpeed * deltaTime, distanceToPlayer - 1.45);
            mobPosition[0] += (toPlayerX / distanceToPlayer) * travel;
            mobPosition[2] += (toPlayerZ / distanceToPlayer) * travel;
          }
        }

        for (const [index, baddie] of baddies.entries()) {
          if (baddie.health <= 0) {
            baddie.respawn -= deltaTime;
            if (baddie.respawn <= 0) {
              baddie.position = [...baddie.home];
              baddie.health = 12;
              baddie.cooldown = 1;
            }
            continue;
          }
          baddie.cooldown = Math.max(0, baddie.cooldown - deltaTime);
          const distance = Math.hypot(position[0] - baddie.position[0], position[2] - baddie.position[2]);
          const chasing = distance < 8 && Math.hypot(position[0] - baddie.home[0], position[2] - baddie.home[2]) < 13;
          const patrolAngle = time * 0.00035 + index * 2;
          const dx = (chasing ? position[0] : baddie.home[0] + Math.cos(patrolAngle) * 2) - baddie.position[0];
          const dz = (chasing ? position[2] : baddie.home[2] + Math.sin(patrolAngle) * 2) - baddie.position[2];
          const travelDistance = Math.hypot(dx, dz);
          if (travelDistance > 0.001) {
            baddie.heading = Math.atan2(dx, dz);
            const step = Math.min(Math.max(0, travelDistance - (chasing ? 0.85 : 0)), deltaTime * (chasing ? 3.1 : 1.5));
            baddie.position[0] += dx / travelDistance * step;
            baddie.position[2] += dz / travelDistance * step;
          }
          if (chasing && distance < 1.25 && position[1] - EYE_HEIGHT < 1.3 && baddie.cooldown === 0) {
            baddie.cooldown = 1.35;
            takeDamage(Math.max(0, playerHealth - 8));
            if (playerHealth <= 0) break;
          }
        }

        for (let index = placedItems.length - 1; index >= 0; index -= 1) {
          const drop = placedItems[index];
          if (drop.metadata?.collectible !== true || Math.hypot(position[0] - drop.position[0], position[1] - EYE_HEIGHT - drop.position[1], position[2] - drop.position[2]) > 1) continue;
          const reward = drop.metadata.tokenReward;
          if (typeof reward === 'number' && Number.isFinite(reward) && reward >= 0) {
            tokenCountRef.current += reward;
            setTokenCount(tokenCountRef.current);
            setPlacedItemStatus(`Collected ${reward} API tokens`);
          } else {
            if (inventoryItemsRef.current.length >= 27) continue;
            updateInventory([...inventoryItemsRef.current, drop.item]);
            setPlacedItemStatus(`Collected ${drop.item.name}`);
          }
          placedItems.splice(index, 1);
          playSound('pickup');
          void saveGameState();
        }

        if (!isNether(position[0]) && Math.hypot(position[0], position[2] + 8) < 45) {
          duelClock += deltaTime;
          if (duelBeam) {
            duelBeam.remaining -= deltaTime;
            if (duelBeam.remaining <= 0) duelBeam = null;
          }
          const angle = duelClock * 0.85;
          if (god.health > 0) {
            god.position = [Math.cos(angle) * 7, 4 + Math.sin(angle * 2), -8 + Math.sin(angle) * 7];
            god.heading = superman.health > 0
              ? Math.atan2(superman.position[0] - god.position[0], superman.position[2] - god.position[2])
              : -angle;
          }
          if (god.health > 0 && superman.health > 0) {
            if (!duelAnnounced) {
              duelAnnounced = true;
              setPlacedItemStatus('God and Superman are dueling above the grasslands!');
            }
            superman.position = [-Math.cos(angle) * 5, 3.2 - Math.sin(angle * 2), -8 - Math.sin(angle) * 5];
            superman.heading = Math.atan2(god.position[0] - superman.position[0], god.position[2] - superman.position[2]);
            duelCooldown -= deltaTime;
            if (duelCooldown <= 0) {
              duelCooldown = 1.15;
              const golden = duelTurn++ % 2 === 0;
              const godCenter: Vec3 = [god.position[0], god.position[1] + 1.1, god.position[2]];
              const superCenter: Vec3 = [superman.position[0], superman.position[1] + 1.1, superman.position[2]];
              duelBeam = { start: golden ? godCenter : supermanEyes(), end: golden ? superCenter : godCenter, golden, remaining: 0.22 };
              if (golden) {
                damageSuperman(5 + (duelTurn > 4 ? 4 : 0));
                if (superman.health === 0) setPlacedItemStatus('God defeated Superman! Walk over the fallen Red Sphere to collect it.');
              } else {
                god.health = Math.max(0, god.health - duelCounterDamage);
                playSound('hit');
                if (god.health === 0) {
                  placedItems.push({ item: RED_SPHERE_ITEM, position: [god.position[0], 0.5, god.position[2]], durability: RED_SPHERE_ITEM.maxDurability, metadata: { collectible: true } });
                  dropCreatureTokens(god.position);
                  setPlacedItemStatus('Superman defeated God! Walk over the fallen Red Sphere to collect it.');
                } else {
                  setPlacedItemStatus(`God: ${god.health}/30 · Superman: ${superman.health}/32`);
                }
              }
            }
          }
        }

        if (superman.health > 0 && god.health <= 0) {
          superman.beam = Math.max(0, superman.beam - deltaTime);
          const nearby = Math.hypot(...subtract(position, superman.position)) < 18;
          if (!superman.aim) {
            const angle = time * 0.00055;
            superman.position = [Math.cos(angle) * 6, 2.4 + 1.5 * Math.sin(angle * 2), -5 + Math.sin(angle) * 6];
            superman.heading = nearby ? Math.atan2(position[0] - superman.position[0], position[2] - superman.position[2]) : -angle;
            if (nearby) {
              superman.cooldown -= deltaTime;
              if (superman.cooldown <= 0) {
                superman.aim = [position[0], position[1] - 0.55, position[2]];
                superman.cooldown = 0.65;
                playSound('select');
                setPlacedItemStatus('Superman is lining up his eye lasers. Move!');
              }
            }
          } else if (superman.beam === 0) {
            superman.cooldown -= deltaTime;
            if (superman.cooldown <= 0) {
              if (superman.cooldown > -1) {
                superman.beam = 0.16;
                superman.cooldown = -2;
                playSound('launch');
                if (Math.hypot(...subtract([position[0], position[1] - 0.55, position[2]], superman.aim)) <= 0.85) takeDamage(Math.max(0, playerHealth - 14));
              } else {
                superman.aim = null;
                superman.cooldown = 3;
              }
            }
          }
        }

        if (blast) {
          blast.remaining -= deltaTime;
          if (blast.remaining <= 0) blast = null;
        }
        if (rocket) {
          const shot = rocket;
          const groundDistance = shot.direction[1] < 0 ? -shot.position[1] / shot.direction[1] : Infinity;
          let impact = Math.min(shot.remaining, groundDistance);
          const testHit = (center: Vec3, radius: number) => {
            const inside = Math.max(...subtract(shot.position, center).map(Math.abs)) <= radius;
            const distance = inside ? 0 : voxelHitDistance(shot.position, shot.direction, center, radius);
            if (distance >= 0) impact = Math.min(impact, distance);
          };
          for (const placed of placedItems) if (placed.metadata?.collectible !== true) testHit(placed.position, placed.item.size / 2);
          const supermanCenter: Vec3 = [superman.position[0], superman.position[1] + 0.9, superman.position[2]];
          if (superman.health > 0) testHit(supermanCenter, 0.75);
          if (mobAlive) testHit([mobPosition[0], 0.9, mobPosition[2]], 0.9);
          for (const baddie of baddies) if (baddie.health > 0) testHit([baddie.position[0], 0.66, baddie.position[2]], 0.66);
          const travel = Math.min(impact, deltaTime * 22);
          const [x, y, z] = shot.position;
          shot.position = [x + shot.direction[0] * travel, y + shot.direction[1] * travel, z + shot.direction[2] * travel];
          shot.remaining -= travel;
          if (travel === impact) {
            const center = shot.position;
            blast = { position: center, remaining: 0.24 };
            rocket = null;
            playSound('blast');
            const inBlast = (target: Vec3) => Math.hypot(...subtract(target, center)) <= 2.4;
            if (superman.health > 0 && inBlast(supermanCenter)) damageSuperman(ROCKET_LAUNCHER.damage);
            if (mobAlive && inBlast([mobPosition[0], 0.9, mobPosition[2]])) {
              mobHealth = Math.max(0, mobHealth - ROCKET_LAUNCHER.damage);
              if (mobHealth === 0) {
                mobAlive = false;
                tokenActive = true;
                tokenPosition.splice(0, 3, mobPosition[0], 0.5, mobPosition[2]);
              }
            }
            for (const baddie of baddies) {
              if (baddie.health <= 0 || !inBlast([baddie.position[0], 0.66, baddie.position[2]])) continue;
              baddie.health = Math.max(0, baddie.health - ROCKET_LAUNCHER.damage);
              if (baddie.health === 0) {
                baddie.respawn = 20;
                dropCreatureTokens(baddie.position);
              }
            }
          }
        }

        const tokenDistance = tokenActive
          ? Math.hypot(position[0] - tokenPosition[0], position[2] - tokenPosition[2])
          : Number.POSITIVE_INFINITY;
        if (tokenActive && tokenDistance < 0.75) {
          tokenActive = false;
          tokenCountRef.current += runtimeConfigRef.current.tokenReward;
          setTokenCount(tokenCountRef.current);
        }
      }
      localPlayerRef.current = { position: [...position] as Vec3, yaw, pitch };

      const inNether = isNether(position[0]);
      const destination = nearGate() && playerHealth > 0 ? (inNether ? "the grasslands" : "the Nether") : null;
      if (destination !== lastGateDestination) {
        lastGateDestination = destination;
        setGateDestination(destination);
      }
      const isNearComputer = Math.hypot(position[0], position[2]) <= 2.8;
      if (isNearComputer !== wasNearComputer) {
        wasNearComputer = isNearComputer;
        setNearComputer(isNearComputer);
      }

      const newGroundX = Math.floor(position[0] / 4);
      const newGroundZ = Math.floor(position[2] / 4);
      if (newGroundX !== groundCenterX || newGroundZ !== groundCenterZ) {
        groundCenterX = newGroundX;
        groundCenterZ = newGroundZ;
        groundMesh = makeGround(gl, groundCenterX, groundCenterZ, groundMesh);
      }
      const newGrassX = Math.floor(position[0] / 2);
      const newGrassZ = Math.floor(position[2] / 2);
      if (newGrassX !== grassCenterX || newGrassZ !== grassCenterZ) {
        grassCenterX = newGrassX;
        grassCenterZ = newGrassZ;
        grassMesh = makeGrass(gl, grassCenterX, grassCenterZ, grassMesh);
      }

      // Render the world at one sample per roughly three CSS pixels; the HUD stays full resolution.
      const pixelSize = 3;
      const displayWidth = Math.max(1, Math.round(canvas.clientWidth / pixelSize));
      const displayHeight = Math.max(1, Math.round(canvas.clientHeight / pixelSize));
      if (canvas.width !== displayWidth || canvas.height !== displayHeight) {
        canvas.width = displayWidth;
        canvas.height = displayHeight;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      const liveSky = inNether ? NETHER_SKY : runtimeConfigRef.current.skyColor;
      gl.clearColor(liveSky[0], liveSky[1], liveSky[2], 1);
      gl.uniform3f(skyLocation, liveSky[0], liveSky[1], liveSky[2]);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      const lookDirection: Vec3 = [
        Math.cos(yaw) * Math.cos(pitch),
        Math.sin(pitch),
        Math.sin(yaw) * Math.cos(pitch),
      ];
      const target: Vec3 = [
        position[0] + lookDirection[0],
        position[1] + lookDirection[1],
        position[2] + lookDirection[2],
      ];
      gl.uniformMatrix4fv(projectionLocation, false, perspective(72 * Math.PI / 180, canvas.width / canvas.height, 0.08, 180));
      gl.uniformMatrix4fv(viewLocation, false, lookAt(position, target));
      gl.uniformMatrix4fv(modelLocation, false, identityMatrix());
      if (groundMesh) drawMesh(gl, groundMesh);
      if (grassMesh) drawMesh(gl, grassMesh);
      if (Math.hypot(position[0] - CITY_X, position[2] - CITY_Z) < 125) drawMesh(gl, royalCity.mesh);
      const gateX = inNether ? NETHER_GATE_X : GRASSLANDS_GATE_X;
      if (Math.hypot(position[0] - gateX, position[2]) < 108) {
        for (const side of [-0.95, 0.95]) {
          gl.uniformMatrix4fv(modelLocation, false, translationMatrix(gateX + side, 0, 0));
          drawMesh(gl, gatePillar);
        }
        for (const height of [0, 2.9]) {
          gl.uniformMatrix4fv(modelLocation, false, translationMatrix(gateX, height, 0));
          drawMesh(gl, gateBeam);
        }
        gl.uniformMatrix4fv(modelLocation, false, translationMatrix(gateX, 0, 0));
        drawMesh(gl, gateField);
        for (let i = 0; i < 7; i += 1) {
          const height = 0.52 + ((time * 0.0008 + i * 0.69) % 2.12);
          const offset = Math.sin(time * 0.002 + i * 2.4) * 0.69;
          gl.uniformMatrix4fv(modelLocation, false, translationMatrix(gateX + offset, height, 0));
          drawMesh(gl, gateGlint);
        }
      }
      for (const remotePlayer of remotePlayersRef.current) {
        if (remotePlayer.dead || remotePlayer.health <= 0) continue;
        gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(remotePlayer.position[0], remotePlayer.position[1] - EYE_HEIGHT, remotePlayer.position[2], -remotePlayer.yaw + Math.PI / 2));
        drawMesh(gl, playerSkinMesh);
        const heldItem = itemByName(remotePlayer.heldItem);
        if (heldItem) {
          const rightX = -Math.sin(remotePlayer.yaw), rightZ = Math.cos(remotePlayer.yaw);
          const heldModel = translationRotationYMatrix(remotePlayer.position[0] + rightX * 0.47, remotePlayer.position[1] - 0.64, remotePlayer.position[2] + rightZ * 0.47, -remotePlayer.yaw + Math.PI / 2);
          heldModel[0] *= 0.72; heldModel[1] *= 0.72; heldModel[2] *= 0.72; heldModel[4] *= 0.72; heldModel[5] *= 0.72; heldModel[6] *= 0.72; heldModel[8] *= 0.72; heldModel[9] *= 0.72; heldModel[10] *= 0.72;
          gl.uniformMatrix4fv(modelLocation, false, heldModel); drawMesh(gl, getItemModel(heldItem));
        }
      }
      gl.uniformMatrix4fv(modelLocation, false, identityMatrix());
      drawMesh(gl, computerBodyMesh);
      drawMesh(gl, computerScreenMesh);
      drawMesh(gl, computerStandMesh);
      drawMesh(gl, computerBaseMesh);
      drawMesh(gl, computerKeyboardMesh);
      gl.uniformMatrix4fv(modelLocation, false, translationMatrix(0, 1.25, 0.245));
      drawMesh(gl, computerLogoMesh);
      gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(...guidePosition, Math.atan2(position[0] - guidePosition[0], position[2] - guidePosition[2])));
      drawMesh(gl, guideMesh);
      for (const drop of networkDropsRef.current) {
        const bob = Math.sin(time * 0.0035 + drop.createdAt) * 0.1;
        gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(drop.position[0], drop.position[1] + bob, drop.position[2], time * 0.0018));
        drawMesh(gl, tokenMesh); drawMesh(gl, tokenLogoMesh);
      }
      for (const placedItem of placedItems) {
        const reward = placedItem.metadata?.tokenReward;
        if (placedItem.metadata?.collectible === true && typeof reward === 'number' && Number.isFinite(reward) && reward >= 0) {
          const [x, y, z] = placedItem.position;
          gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(x, y + 0.4 + Math.sin(time * 0.004) * 0.1, z, time * 0.002));
          drawMesh(gl, tokenMesh);
          drawMesh(gl, tokenLogoMesh);
          continue;
        }
        const itemModel = getItemModel(placedItem.item);
        gl.uniformMatrix4fv(
          modelLocation,
          false,
          placedItem.metadata?.collectible === true
            ? translationRotationYMatrix(placedItem.position[0], placedItem.position[1] + Math.sin(time * 0.004) * 0.13, placedItem.position[2], time * 0.002)
            : translationMatrix(placedItem.position[0], placedItem.position[1], placedItem.position[2]),
        );
        drawMesh(gl, itemModel);
      }
      if (!inNether && god.health > 0) {
        gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(...god.position, god.heading));
        drawMesh(gl, godMesh);
      }
      if (!inNether && duelBeam) {
        const model = translationMatrix(...duelBeam.start);
        [model[8], model[9], model[10]] = subtract(duelBeam.end, duelBeam.start);
        gl.uniformMatrix4fv(modelLocation, false, model);
        drawMesh(gl, duelBeam.golden ? godBeam : supermanLaser);
      }
      if (superman.health > 0 && !inNether) {
        gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(...superman.position, superman.heading));
        drawMesh(gl, supermanMesh);
        if (superman.aim && superman.beam > 0) {
          const eyes = supermanEyes();
          for (const side of [-0.09, 0.09]) {
            const start: Vec3 = [eyes[0] + side * Math.cos(superman.heading) + 0.2 * Math.sin(superman.heading), eyes[1], eyes[2] - side * Math.sin(superman.heading) + 0.2 * Math.cos(superman.heading)];
            const model = translationMatrix(...start);
            [model[8], model[9], model[10]] = subtract(superman.aim, start);
            gl.uniformMatrix4fv(modelLocation, false, model);
            drawMesh(gl, supermanLaser);
          }
        }
      }
      const walkingBob = pausedRef.current ? 0 : Math.abs(Math.sin(time * 0.008)) * 0.045;
      for (const baddie of baddies) {
        if (baddie.health <= 0) continue;
        const [x, , z] = baddie.position;
        gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(x, walkingBob, z, baddie.heading));
        drawMesh(gl, baddieMesh);
        const sine = Math.sin(baddie.heading), cosine = Math.cos(baddie.heading);
        for (const side of [-0.17, 0.17]) {
          gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(x + side * cosine + 0.32 * sine, 1.03 + walkingBob, z - side * sine + 0.32 * cosine, baddie.heading));
          drawMesh(gl, baddieEyeMesh);
        }
      }
      if (mobAlive) {
        gl.uniformMatrix4fv(modelLocation, false, translationMatrix(mobPosition[0], walkingBob, mobPosition[2]));
        drawMesh(gl, mobMesh);
      }
      const mobLabel = mobLabelRef.current;
      if (mobLabel) {
        const relative: Vec3 = [mobPosition[0] - position[0], 1.95 + walkingBob - position[1], mobPosition[2] - position[2]];
        const cameraRight = normalize(cross(lookDirection, [0, 1, 0]));
        const cameraUp = cross(cameraRight, lookDirection);
        const depth = dot(relative, lookDirection);
        const halfFovTangent = Math.tan(72 * Math.PI / 360);
        const normalizedX = depth > 0 ? dot(relative, cameraRight) / (depth * halfFovTangent * (canvas.width / canvas.height)) : 2;
        const normalizedY = depth > 0 ? dot(relative, cameraUp) / (depth * halfFovTangent) : 2;
        const visible = mobAlive && depth > 0.1 && Math.abs(normalizedX) < 1.15 && Math.abs(normalizedY) < 1.15;
        mobLabel.style.display = visible ? "block" : "none";
        if (visible) mobLabel.style.transform = `translate(-50%, -100%) translate(${(normalizedX * 0.5 + 0.5) * canvas.clientWidth}px, ${(0.5 - normalizedY * 0.5) * canvas.clientHeight}px)`;
      }
      if (tokenActive) {
        const tokenBob = Math.sin(time * 0.0035) * 0.1;
        gl.uniformMatrix4fv(
          modelLocation,
          false,
          translationRotationYMatrix(tokenPosition[0], tokenPosition[1] + tokenBob, tokenPosition[2], time * 0.0018),
        );
        drawMesh(gl, tokenMesh);
        drawMesh(gl, tokenLogoMesh);
      }

      if (rocket) {
        gl.uniformMatrix4fv(modelLocation, false, translationMatrix(...rocket.position));
        drawMesh(gl, rocketMesh);
      }
      if (blast) {
        const model = translationMatrix(...blast.position);
        const scale = 0.25 + 2.15 * (1 - blast.remaining / 0.24);
        model[0] = model[5] = model[10] = scale;
        gl.uniformMatrix4fv(modelLocation, false, model);
        drawMesh(gl, blastMesh);
      }

      // Render the first-person hand in camera space so it stays on screen.
      const punchTime = Math.min(Math.max((time - punchStartedAt) / 240, 0), 1);
      const punchAmount = punchTime < 1 ? Math.sin(punchTime * Math.PI) : 0;
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.uniformMatrix4fv(viewLocation, false, identityMatrix());
      const equippedItem = hotbarItemsRef.current[selectedSlotRef.current];
      if (equippedItem) {
        const itemModel = getItemModel(equippedItem);
        if (itemModel) {
          gl.uniformMatrix4fv(modelLocation, false, translationMatrix(0.67, -0.52, -2.05));
          drawMesh(gl, itemModel);
        }
      } else {
        gl.uniformMatrix4fv(
          modelLocation,
          false,
          translationMatrix(0.56 - punchAmount * 0.14, -0.84 + punchAmount * 0.1, -1.15 - punchAmount * 0.42),
        );
        drawMesh(gl, handMesh);
      }
      animationFrame = window.requestAnimationFrame(frame);
    };

    animationFrame = window.requestAnimationFrame(frame);
    return () => {
      window.cancelAnimationFrame(animationFrame);
      window.clearInterval(stateSaveInterval); void saveGameState();
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", clearKeys);
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("pointerlockchange", handlePointerLock);
      canvas.removeEventListener("pointerdown", handleCanvasPointerDown);
      if (document.pointerLockElement === canvas) document.exitPointerLock();
      if (groundMesh) gl.deleteBuffer(groundMesh.buffer);
      if (grassMesh) gl.deleteBuffer(grassMesh.buffer);
      gl.deleteBuffer(mobMesh.buffer);
      gl.deleteBuffer(royalCity.mesh.buffer);
      gl.deleteBuffer(baddieMesh.buffer);
      gl.deleteBuffer(baddieEyeMesh.buffer);
      gl.deleteBuffer(supermanMesh.buffer);
      gl.deleteBuffer(supermanLaser.buffer);
      gl.deleteBuffer(godMesh.buffer);
      gl.deleteBuffer(godBeam.buffer);
      gl.deleteBuffer(playerSkinMesh.buffer);
      gl.deleteBuffer(guideMesh.buffer);
      gl.deleteBuffer(handMesh.buffer);
      gl.deleteBuffer(rocketMesh.buffer);
      gl.deleteBuffer(blastMesh.buffer);
      for (const mesh of [gatePillar, gateBeam, gateField, gateGlint]) gl.deleteBuffer(mesh.buffer);
      gl.deleteBuffer(tokenMesh.buffer);
      gl.deleteBuffer(tokenLogoMesh.buffer);
      gl.deleteBuffer(computerBodyMesh.buffer);
      gl.deleteBuffer(computerScreenMesh.buffer);
      gl.deleteBuffer(computerStandMesh.buffer);
      gl.deleteBuffer(computerBaseMesh.buffer);
      gl.deleteBuffer(computerKeyboardMesh.buffer);
      gl.deleteBuffer(computerLogoMesh.buffer);
      for (const model of itemModels.values()) gl.deleteBuffer(model.buffer);
      gl.deleteProgram(program);
    };
  }, [itemCatalogSignature, itemRefreshVersion]);

  return (
    <section className={`game-shell ${paused ? "is-paused" : "is-playing"}${mouseCaptured ? " is-captured" : ""}`} aria-label="Endless Grasslands game">
      <style>{`
        .game-shell .game-canvas { image-rendering: crisp-edges; image-rendering: pixelated; }
        .inventory-catalog i.grass-block, .inventory-grid i.grass-block, .inventory-hotbar i.grass-block, i.hotbar-item-icon.grass-block,
        .inventory-catalog i.stone-block, .inventory-grid i.stone-block, .inventory-hotbar i.stone-block, i.hotbar-item-icon.stone-block {
          display: inline-block; width: 20px; height: 20px; flex: 0 0 20px; border-radius: 1px;
          box-shadow: inset 2px 2px #ffffff38, inset -3px -3px #0005;
        }
        .inventory-catalog i.rocket-launcher, .inventory-grid i.rocket-launcher, .inventory-hotbar i.rocket-launcher, i.hotbar-item-icon.rocket-launcher {
          display: inline-block; width: 20px; height: 20px; flex: 0 0 20px;
          background: linear-gradient(90deg, #f9a043 0 20%, #64894d 20% 82%, #344c31 82%) center / 100% 48% no-repeat;
          transform: rotate(-25deg);
        }
        .game-shell i.grass-block { background: linear-gradient(#69a83d 0 32%, #785236 32%); }
        .game-shell i.stone-block { background: repeating-linear-gradient(135deg, #969b9e 0 4px, #737b81 4px 7px, #868d90 7px 11px); }
      `}</style>
      <canvas ref={canvasRef} className="game-canvas" aria-label="3D grasslands game canvas" tabIndex={0} />
      <div ref={mobLabelRef} className="mob-label">kill me to get tokens!</div>
      {!error && !paused && !chatOpen && !inventoryOpen && <div className="crosshair" aria-hidden="true" />}
      {!error && <div className="online-counter"><i />{onlinePlayers} online</div>}
      {!error && !paused && !chatOpen && !inventoryOpen && (
        <div style={{ position: "absolute", top: 18, left: "50%", transform: "translateX(-50%)", padding: "6px 12px", borderRadius: 6, background: "rgba(31,16,13,.85)", color: "#ffe2a6", whiteSpace: "nowrap", fontSize: 13, pointerEvents: "none" }}>
          King’s Landing · Gate at X {CITY_X}, Z {CITY_Z + 12}
        </div>
      )}
      {!error && <div style={{ position: "absolute", top: 74, right: 18, width: 176, padding: "8px 12px", background: "rgba(12,17,13,.8)", borderRadius: 8, color: "white", fontSize: 13, pointerEvents: "none" }}><div style={{ display: "flex", justifyContent: "space-between" }}><strong>Health</strong><span>{health} / 100</span></div><div style={{ height: 8, marginTop: 5, overflow: "hidden", borderRadius: 4, background: "#442829" }}><div style={{ height: "100%", width: `${health}%`, background: health <= 25 ? "#ff655c" : "#66dc89" }} /></div></div>}
      {!error && activeMod && !chatOpen && (
        <div className="active-mod"><strong>MOD: {activeMod.name}</strong>{activeMod.announcement && <span>{activeMod.announcement}</span>}</div>
      )}
      {!error && (
        <div className="token-counter" aria-label={`${tokenCount} API tokens`}>
          <span className="token-icon" aria-hidden="true">
            <svg viewBox="0 0 32 32">
              <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.4">
                <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" />
                <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" transform="rotate(60 16 16)" />
                <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" transform="rotate(120 16 16)" />
                <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" transform="rotate(180 16 16)" />
                <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" transform="rotate(240 16 16)" />
                <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" transform="rotate(300 16 16)" />
              </g>
            </svg>
          </span>
          <span className="token-label">API Tokens</span>
          <strong>{tokenCount}</strong>
        </div>
      )}
      {!error && (
        <div className="hotbar" role="group" aria-label="Hotbar inventory">
          {Array.from({ length: 9 }, (_, index) => (
            <button type="button"
              className={`hotbar-slot${index === selectedSlot ? " is-selected" : ""}`}
              onClick={() => { selectedSlotRef.current = index; setSelectedSlot(index); }}
              aria-label={`Hotbar slot ${index + 1}${index === selectedSlot ? ", selected" : ""}${hotbarItems[index] ? `, ${hotbarItems[index].name}` : ""}`}
              key={index}
            >
              <span>{index + 1}</span>
              {hotbarItems[index] && (
                <i className={`hotbar-item-icon ${hotbarItems[index].iconClass}`} aria-hidden="true" />
              )}
            </button>
          ))}
        </div>
      )}
      {inventoryOpen && !error && (
        <div className="inventory-overlay"><section className="inventory-panel" role="dialog" aria-modal="true" aria-label="Inventory">
          <header><div><strong>Inventory</strong><span>Click items to move them</span></div><div className="inventory-header-actions"><button type="button" className="inventory-refresh" onClick={refreshItems}>↻ Refresh items</button><button type="button" onClick={closeInventory} aria-label="Close inventory">×</button></div></header>
          <div className="inventory-section"><label htmlFor="base-item-search">All game items</label><input id="base-item-search" type="search" placeholder="Search items…" value={inventorySearch} onChange={(event) => setInventorySearch(event.target.value)} autoFocus /><div className="inventory-catalog">
            {filteredCatalog.map((item) => <button type="button" key={item.name} onClick={() => addCatalogItem(item)}><i className={item.iconClass} /><span>{item.name}</span><small>Add</small></button>)}
            {filteredCatalog.length === 0 && <p>No items found.</p>}
          </div></div>
          <div className="inventory-section"><label>Backpack · {inventoryItems.length}/27</label><div className="inventory-grid">{Array.from({ length: 27 }, (_, index) => <button type="button" key={index} onClick={() => moveInventoryItemToHotbar(index)} disabled={!inventoryItems[index]}>{inventoryItems[index] && <><i className={inventoryItems[index].iconClass} /><span>{inventoryItems[index].name}</span></>}</button>)}</div></div>
          <div className="inventory-section"><label>Hotbar · click to move to backpack</label><div className="inventory-hotbar">{hotbarItems.map((item, index) => <button type="button" key={index} onClick={() => moveHotbarItemToInventory(index)} disabled={!item}><small>{index + 1}</small>{item && <><i className={item.iconClass} /><span>{item.name}</span></>}</button>)}</div></div>
          <footer>Press <kbd>E</kbd> or <kbd>ESC</kbd> to return to the game</footer>
        </section></div>
      )}
      {!error && selectedItem && (
        <div className="item-stats" aria-label={`${selectedItem.name} attributes`}>
          <strong>{selectedItem.name}</strong>
          {selectedItem === ROCKET_LAUNCHER && <span>Left-click to fire</span>}
          <span>Damage <b>{selectedItem.damage}</b></span>
          <span>Strength <b>{selectedItem.strength}</b></span>
          <span>Durability <b>{selectedItem.maxDurability} each</b></span>
          <span>Size <b>{selectedItem.size.toFixed(1)}m</b></span>
        </div>
      )}
      {!error && placedItemStatus && !paused && !chatOpen && (
        <div className="placed-item-status">{placedItemStatus}</div>
      )}
      {!error && !paused && !chatOpen && (
        <div className="controls" aria-hidden="true">
          <kbd>W A S D</kbd><span>move</span><kbd>SPACE</kbd><span>jump / rise</span><kbd>L SHIFT</kbd><span>descend</span><kbd>G</kbd><span>toggle flight</span><kbd>E</kbd><span>inventory</span><kbd>ESC</kbd><span>pause</span>
        </div>
      )}
      {gateDestination && !paused && !chatOpen && !inventoryOpen && !error && (
        <div className="interaction-hint">Walk through the portal or press <kbd>F</kbd> to travel to {gateDestination}</div>
      )}
      {nearComputer && !paused && !chatOpen && !error && (
        <div className="interaction-hint">Click the computer to use ChatGPT</div>
      )}
      {paused && !error && (
        <button type="button" className="pause-screen" onClick={resumeGame}>
          <span className="pause-card">
            <strong>Game paused</strong>
            <small>Click anywhere to resume</small>
          </span>
        </button>
      )}
      {chatOpen && !error && (
        <div className="chat-overlay">
          <section className="chat-panel" role="dialog" aria-modal="true" aria-label="ChatGPT world editor">
            <header className="chat-header">
              <span className="chat-logo" aria-hidden="true">
                <svg viewBox="0 0 32 32">
                  <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.4">
                    <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" />
                    <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" transform="rotate(60 16 16)" />
                    <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" transform="rotate(120 16 16)" />
                    <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" transform="rotate(180 16 16)" />
                    <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" transform="rotate(240 16 16)" />
                    <path d="M16 5c4-2.3 8.8.6 8.8 5.2v5.1l-4.4 2.6" transform="rotate(300 16 16)" />
                  </g>
                </svg>
              </span>
              <strong>ChatGPT</strong>
              <button type="button" onClick={closeChat} aria-label="Close ChatGPT">×</button>
            </header>

            <div className="chat-content">
              <h2>Tell ChatGPT how you want to change the world.</h2>
              {messages.length > 0 && (
                <div className="chat-messages" aria-live="polite">
                  {messages.map((message, index) => (
                    <div className={`chat-message is-${message.role}`} key={`${message.role}-${index}`}>
                      <span>{message.role === "user" ? "You" : "ChatGPT"}</span>
                      <p>{message.text}</p>
                    </div>
                  ))}
                </div>
              )}
              {isSending && <div className="chat-working" role="status" aria-live="polite"><span className="chat-working-logo" aria-hidden="true">✦</span><span>ChatGPT is building your change</span><i aria-hidden="true"><b /><b /><b /></i></div>}
              {chatError && <p className="chat-error" role="alert">{chatError}</p>}
            </div>

            <form className="chat-composer" onSubmit={sendPrompt}>
              <textarea
                aria-label="World change prompt"
                maxLength={1600}
                onChange={(event) => setPrompt(event.target.value)}
                placeholder="Describe the world you want to create..."
                rows={3}
                value={prompt}
              />
              <div className="chat-budget">
                <span>Prompt cost: <strong>~{estimatedPromptTokens}</strong></span>
                <span>Available after: <strong>{tokensAfterPrompt}</strong></span>
              </div>
              <button
                type="submit"
                disabled={!prompt.trim() || isSending || estimatedPromptTokens > tokenCount}
              >
                {isSending ? "Thinking…" : "Send to ChatGPT"}
              </button>
              {estimatedPromptTokens > tokenCount && prompt.trim() && (
                <small>Collect more API tokens from mobs to send this prompt.</small>
              )}
            </form>
          </section>
        </div>
      )}
      {error && (
        <div className="error-screen" role="alert">
          <div className="error-card"><h1>WebGL unavailable</h1><p>{error}</p></div>
        </div>
      )}
    </section>
  );
}
