"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";

// These constants define player movement tuning.
const EYE_HEIGHT = 1.72;
const WALK_SPEED = 7;
const JUMP_SPEED = 7.5;
const GRAVITY = 20;
const MOUSE_SENSITIVITY = 0.0022;
const SKY: Vec3 = [0.45, 0.72, 0.94];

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
    } catch { /* Keep checking while Vercel replaces the deployment. */ }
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
  health?: number;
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
      gl_FragColor = vec4(mix(vColor, uSkyColor, fog), 1.0);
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
      const color: Vec3 = [0.08 + variation * 0.025, 0.36 + variation * 0.08, 0.065 + variation * 0.02];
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
        pushVertex(vertices, [px, 0.008, pz], [0.075, 0.32, 0.045]);
        pushVertex(vertices, [px + 0.035, height, pz + 0.02], [0.12, 0.48 + height * 0.22, 0.07]);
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

function makeSphere(gl: WebGLRenderingContext, radius: number, baseColor: Vec3, vertices: number[] = []): Mesh {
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

const GREEN_BLOCK_ITEM = new Item(
  "Green Block", 2, "green-block", 6, 5, 100, 1,
  (gl, size) => {
    const r = size / 2;
    const vertices: number[] = [];
    appendBox(vertices, [-r, -r, -r], [r, r, r], [0.12, 0.72, 0.26]);
    for (let face = 0; face < 6; face += 1) {
      const shade = [0.86, 0.72, 0.68, 0.8, 1, 0.55][face];
      for (let v = face * 36 + 3; v < (face + 1) * 36; v += 6) {
        vertices[v] *= shade; vertices[v + 1] *= shade; vertices[v + 2] *= shade;
      }
    }
    return uploadMesh(gl, null, vertices, gl.TRIANGLES);
  },
);
const BOMB_FUSE = 2.2;
const BLAST_RADIUS = 4;
const THROW_RANGE = 10;
const BOMB_ITEM = new Item(
  "Starburst Bomb", 3, "starburst-bomb", 100, 1, 1, 0.6,
  (gl, size) => {
    const r = size / 2, vertices: number[] = [];
    for (let i = 0; i < 24; i += 1) {
      const a = i * Math.PI / 12, b = (i + 1) * Math.PI / 12;
      const rim = (angle: number, y: number): Vec3 => [Math.cos(angle) * (r + 0.009), y, Math.sin(angle) * (r + 0.009)];
      const gold: Vec3 = [0.88 + 0.1 * Math.cos(a), 0.59, 0.15];
      for (const p of [rim(a, -0.034), rim(b, -0.034), rim(b, 0.034), rim(a, -0.034), rim(b, 0.034), rim(a, 0.034)]) pushVertex(vertices, p, gold);
    }
    appendBox(vertices, [-0.09, r - 0.03, -0.09], [0.09, r + 0.07, 0.09], [0.84, 0.56, 0.2]);
    appendBox(vertices, [-0.025, r + 0.07, -0.025], [0.025, r + 0.16, 0.025], [1, 0.85, 0.35]);
    appendBox(vertices, [-0.05, r + 0.15, -0.05], [0.05, r + 0.22, 0.05], [1, 0.42, 0.09]);
    return makeSphere(gl, r, [0.18, 0.17, 0.3], vertices);
  },
);
const RIFLE_ITEM = new Item("AK-47", 4, "ak47-icon", 20, 1, 1, 0.9, (gl) => {
  const vertices: number[] = [];
  const metal: Vec3 = [0.13, 0.15, 0.17], wood: Vec3 = [0.55, 0.25, 0.09];
  appendBox(vertices, [-0.06, -0.05, -0.22], [0.06, 0.06, 0.16], metal);
  appendBox(vertices, [-0.04, -0.025, -0.58], [0.04, 0.035, -0.22], metal);
  appendBox(vertices, [-0.055, -0.055, -0.39], [0.055, 0.035, -0.19], wood);
  appendBox(vertices, [-0.045, -0.08, 0.15], [0.045, 0.035, 0.32], wood);
  appendBox(vertices, [-0.035, -0.21, -0.1], [0.035, -0.045, 0.005], metal);
  appendBox(vertices, [-0.03, -0.15, 0.06], [0.03, -0.04, 0.13], wood);
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
});
const SWORD_ITEM = new Item("Steel Sword", 5, "steel-sword-icon", 18, 1, 1, 1, (gl) => {
  const vertices: number[] = [];
  appendBox(vertices, [-0.045, -0.28, -0.04], [0.045, -0.04, 0.04], [0.31, 0.16, 0.08]);
  appendBox(vertices, [-0.065, -0.32, -0.055], [0.065, -0.26, 0.055], [0.78, 0.56, 0.22]);
  appendBox(vertices, [-0.17, -0.06, -0.055], [0.17, 0.015, 0.055], [0.78, 0.56, 0.22]);
  appendBox(vertices, [-0.075, 0.015, -0.025], [0.075, 0.57, 0.025], [0.58, 0.69, 0.77]);
  appendBox(vertices, [-0.018, 0.015, -0.029], [0.018, 0.57, 0.029], [0.86, 0.94, 1]);
  const tip: Vec3 = [0, 0.72, 0];
  const corners: Vec3[] = [[-0.075, 0.57, -0.025], [0.075, 0.57, -0.025], [0.075, 0.57, 0.025], [-0.075, 0.57, 0.025]];
  for (let i = 0; i < corners.length; i += 1) {
    for (const point of [corners[i], corners[(i + 1) % corners.length], tip]) pushVertex(vertices, point, [0.73, 0.83, 0.9]);
  }
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
});
const AXE_ITEM = new Item("Iron Axe", 6, "iron-axe-icon", 28, 1, 1, 1, (gl) => {
  const vertices: number[] = [];
  appendBox(vertices, [-0.035, -0.42, -0.035], [0.035, 0.48, 0.035], [0.48, 0.25, 0.11]);
  appendBox(vertices, [-0.085, 0.24, -0.068], [0.12, 0.46, 0.068], [0.34, 0.41, 0.46]);
  const edge: Vec3[] = [[0.08, 0.25, 0.05], [0.34, 0.14, 0.012], [0.4, 0.51, 0.012], [0.08, 0.44, 0.05]];
  const back = edge.map(([x, y, z]): Vec3 => [x, y, -z]);
  for (const face of [edge, back]) {
    for (const index of [0, 1, 2, 0, 2, 3]) pushVertex(vertices, face[index], [0.68, 0.77, 0.82]);
  }
  for (let i = 0; i < 4; i += 1) {
    const j = (i + 1) % 4;
    for (const point of [edge[i], back[i], back[j], edge[i], back[j], edge[j]]) pushVertex(vertices, point, [0.45, 0.53, 0.58]);
  }
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
});
const FENCE_ITEM = new Item("Fence", 7, "wood-fence-icon", 2, 5, 100, 1, (gl) => {
  const vertices: number[] = [];
  for (const x of [-0.41, 0.41]) {
    for (const z of [-0.41, 0.41]) {
      appendBox(vertices, [x - 0.09, -0.5, z - 0.09], [x + 0.09, 2.3, z + 0.09], [0.49, 0.28, 0.12]);
      appendBox(vertices, [x - 0.09, 2.3, z - 0.09], [x + 0.09, 2.4, z + 0.09], [0.7, 0.45, 0.22]);
    }
  }
  for (const y of [0.1, 0.88, 1.66]) {
    for (const side of [-0.41, 0.41]) {
      appendBox(vertices, [-0.5, y, side - 0.055], [0.5, y + 0.15, side + 0.055], [0.65, 0.39, 0.18]);
      appendBox(vertices, [side - 0.055, y, -0.5], [side + 0.055, y + 0.15, 0.5], [0.56, 0.32, 0.14]);
    }
  }
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
});
const SWORD_REACH = 2.8;
const SWORD_SWING_MS = 360;
const AXE_REACH = 2.4;
const AXE_SWING_MS = 560;
const ATOMIC_FUSE = 4;
const ATOMIC_RADIUS = 12;
const ATOMIC_ITEM = new Item("Atomic Bomb", 8, "atomic-bomb-icon", 250, 1, 1, 0.6, (gl, size) => {
  const vertices: number[] = [];
  appendBox(vertices, [-0.16, 0.11, -0.16], [0.16, 0.32, 0.16], [0.29, 0.12, 0.46]);
  appendBox(vertices, [-0.09, 0.28, -0.09], [0.09, 0.4, 0.09], [0.73, 0.96, 1]);
  for (let i = 0; i < 8; i += 1) {
    const a = i * Math.PI / 4, x = Math.cos(a) * size * 0.48, z = Math.sin(a) * size * 0.48;
    appendBox(vertices, [x - 0.045, -0.05, z - 0.045], [x + 0.045, 0.05, z + 0.045], [0.81, 0.53, 1]);
  }
  return makeSphere(gl, size / 2, [0.43, 0.17, 0.71], vertices);
});
const HOTBAR_ITEMS: Array<Item | null> = [null, RED_SPHERE_ITEM, GREEN_BLOCK_ITEM, BOMB_ITEM, RIFLE_ITEM, SWORD_ITEM, AXE_ITEM, FENCE_ITEM, ATOMIC_ITEM];
const ITEM_CATALOG: Item[] = [RED_SPHERE_ITEM, GREEN_BLOCK_ITEM, BOMB_ITEM, RIFLE_ITEM, SWORD_ITEM, AXE_ITEM, FENCE_ITEM, ATOMIC_ITEM];
const itemByName = (name: string | null): Item | null => ITEM_CATALOG.find((item) => item.name === name) ?? null;

function makeStarburst(gl: WebGLRenderingContext, gold: Vec3 = [1, 0.83, 0.27], orange: Vec3 = [1, 0.39, 0.12]): Mesh {
  const vertices: number[] = [];
  for (let i = 0; i < 32; i += 1) {
    const a = i * Math.PI / 16, b = (i + 1) * Math.PI / 16;
    const point = (angle: number, r: number, y: number): Vec3 => [Math.cos(angle) * r, y, Math.sin(angle) * r];
    const inner = point(a, 0.94, 0), outer = point(a, 1, 0.035);
    const nextInner = point(b, 0.94, 0), nextOuter = point(b, 1, 0.035);
    for (const p of [inner, outer, nextOuter, inner, nextOuter, nextInner]) pushVertex(vertices, p, gold);
    const lift = random01(hashCell(i, 7));
    pushVertex(vertices, point(a - 0.045, 0.32, lift * 0.3), orange);
    pushVertex(vertices, point(a + 0.045, 0.32, lift * 0.3), orange);
    pushVertex(vertices, point(a, 0.9 - lift * 0.4, lift * 0.85), gold);
  }
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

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

function makeSuperman(gl: WebGLRenderingContext): Mesh {
  const vertices: number[] = [];
  const blue: Vec3 = [0.04, 0.28, 0.84], red: Vec3 = [0.88, 0.035, 0.06];
  const gold: Vec3 = [1, 0.83, 0.14], skin: Vec3 = [0.96, 0.72, 0.53], hair: Vec3 = [0.025, 0.03, 0.06];
  const box = (a: Vec3, b: Vec3, c: Vec3) => appendBox(vertices, a, b, c);
  const tri = (a: Vec3, b: Vec3, c: Vec3, color: Vec3) => {
    pushVertex(vertices, a, color); pushVertex(vertices, b, color); pushVertex(vertices, c, color);
  };
  // A flared cape with a raised center fold, trailing behind the boots.
  const left: Vec3 = [-0.36, 0.45, -0.17], right: Vec3 = [0.36, 0.45, -0.17];
  const fold: Vec3 = [0, -0.96, -0.93];
  tri(left, right, fold, red);
  tri(left, fold, [-0.62, -1.02, -0.71], [0.65, 0.015, 0.04]);
  tri(right, [0.62, -1.02, -0.71], fold, [0.77, 0.02, 0.045]);
  box([-0.34, -0.17, -0.18], [0.34, 0.48, 0.2], blue);
  box([-0.26, -0.36, -0.16], [0.26, -0.16, 0.18], red);
  box([-0.27, -0.2, -0.17], [0.27, -0.12, 0.21], gold);
  for (const side of [-1, 1]) {
    const x = side * 0.145;
    box([x - 0.12, -0.77, -0.17], [x + 0.12, -0.35, 0.14], blue);
    box([x - 0.12, -1.05, -0.17], [x + 0.12, -0.73, 0.21], red);
  }
  box([-0.53, -0.07, -0.15], [-0.32, 0.43, 0.08], blue);
  box([-0.54, -0.25, -0.14], [-0.32, -0.06, 0.08], skin);
  box([0.32, 0.22, -0.13], [0.54, 0.46, 0.43], blue);
  box([0.32, 0.22, 0.43], [0.55, 0.47, 0.65], skin);
  box([-0.2, 0.48, -0.13], [0.2, 0.85, 0.2], skin);
  box([-0.21, 0.81, -0.16], [0.21, 0.93, 0.21], hair);
  box([0.04, 0.76, 0.195], [0.12, 0.83, 0.215], hair);
  for (const x of [-0.1, 0.1]) box([x - 0.04, 0.7, 0.2], [x + 0.04, 0.73, 0.21], hair);
  tri([-0.21, 0.32, 0.205], [0, 0.46, 0.205], [0.21, 0.32, 0.205], gold);
  tri([-0.21, 0.32, 0.205], [0.21, 0.32, 0.205], [0, 0.07, 0.205], gold);
  box([-0.09, 0.33, 0.206], [0.1, 0.36, 0.212], red);
  box([-0.1, 0.27, 0.206], [-0.065, 0.35, 0.212], red);
  box([-0.1, 0.26, 0.206], [0.09, 0.29, 0.212], red);
  box([0.055, 0.2, 0.206], [0.09, 0.27, 0.212], red);
  box([-0.065, 0.19, 0.206], [0.09, 0.22, 0.212], red);
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

const GOD_POSITION: Vec3 = [6, 2.1, -4];

function makeGod(gl: WebGLRenderingContext): Mesh {
  const vertices: number[] = [];
  appendBox(vertices, [-0.24, 0.22, -0.18], [0.24, 0.69, 0.18], [0.65, 0.43, 0.27]);
  appendBox(vertices, [-0.25, 0.29, -0.2], [0.25, 0.43, 0.216], [0.93, 0.91, 1]);
  appendBox(vertices, [-0.25, 0.64, -0.2], [0.25, 0.75, 0.2], [0.93, 0.91, 1]);
  for (const x of [-0.1, 0.1]) {
    appendBox(vertices, [x - 0.03, 0.5, 0.18], [x + 0.03, 0.55, 0.19], [1, 0.91, 0.45]);
  }
  appendBox(vertices, [-0.39, -1.1, -0.26], [0.39, 0.24, 0.26], [0.23, 0.16, 0.51]);
  appendBox(vertices, [-0.61, -0.36, -0.18], [0.61, 0.17, 0.18], [0.34, 0.26, 0.65]);
  appendBox(vertices, [-0.4, -0.46, -0.27], [0.4, -0.35, 0.27], [0.93, 0.68, 0.24]);
  for (const [x, y] of [[0, -0.05], [-0.2, -0.65], [0.16, -0.83], [-0.08, -0.96]]) {
    const color: Vec3 = [1, 0.87, 0.45];
    for (const point of [[x, y + 0.072, 0.27], [x - 0.04, y, 0.27], [x, y - 0.072, 0.27], [x, y + 0.072, 0.27], [x, y - 0.072, 0.27], [x + 0.04, y, 0.27]] as Vec3[]) pushVertex(vertices, point, color);
  }
  for (let i = 0; i < 32; i += 1) {
    const a = i * Math.PI / 16, b = (i + 1) * Math.PI / 16;
    const point = (angle: number, radius: number): Vec3 => [Math.cos(angle) * radius, 0.53 + Math.sin(angle) * radius, -0.23];
    const inner = point(a, 0.49), outer = point(a, 0.56), nextInner = point(b, 0.49), nextOuter = point(b, 0.56);
    for (const vertex of [inner, outer, nextOuter, inner, nextOuter, nextInner]) pushVertex(vertices, vertex, [1, 0.79, 0.28]);
  }
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

function drawMesh(gl: WebGLRenderingContext, mesh: Mesh): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
  gl.enableVertexAttribArray(0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  gl.drawArrays(mesh.mode, 0, mesh.vertexCount);
}

function makePlayerSkin(gl: WebGLRenderingContext): Mesh {
  const vertices: number[] = [];
  const box = (minimum: Vec3, maximum: Vec3, color: Vec3) => appendBox(vertices, minimum, maximum, color);
  box([-0.28, 0.72, -0.16], [0.28, 1.32, 0.16], [0.1, 0.42, 0.82]);
  box([-0.22, 1.32, -0.15], [0.22, 1.76, 0.15], [0.88, 0.64, 0.44]);
  box([-0.23, 1.66, -0.16], [0.23, 1.8, 0.16], [0.12, 0.07, 0.035]);
  box([-0.22, 0.05, -0.14], [-0.02, 0.72, 0.14], [0.11, 0.16, 0.3]);
  box([0.02, 0.05, -0.14], [0.22, 0.72, 0.14], [0.11, 0.16, 0.3]);
  box([-0.48, 0.72, -0.12], [-0.28, 1.28, 0.12], [0.88, 0.64, 0.44]);
  box([0.28, 0.72, -0.12], [0.48, 1.28, 0.12], [0.88, 0.64, 0.44]);
  return uploadMesh(gl, null, vertices, gl.TRIANGLES);
}

export default function GrasslandsGame() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bombIconRef = useRef<HTMLCanvasElement>(null);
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
  const [diveWarning, setDiveWarning] = useState(false);
  const [selectedSlot, setSelectedSlot] = useState(0);
  const [inventoryOpen, setInventoryOpen] = useState(false);
  const [inventorySearch, setInventorySearch] = useState("");
  const [inventoryItems, setInventoryItems] = useState<Item[]>([]);
  const [hotbarItems, setHotbarItems] = useState<Array<Item | null>>([...HOTBAR_ITEMS]);
  const [itemRefreshVersion, setItemRefreshVersion] = useState(0);
  const [placedItemStatus, setPlacedItemStatus] = useState<string | null>(null);
  const [nearComputer, setNearComputer] = useState(false);
  const [nearGod, setNearGod] = useState(false);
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

  const updateHotbar = (next: Array<Item | null>) => {
    hotbarItemsRef.current = next;
    setHotbarItems(next);
  };
  const updateInventory = (next: Item[]) => {
    inventoryItemsRef.current = next;
    setInventoryItems(next);
  };

  const closeInventory = () => {
    inventoryOpenRef.current = false;
    setInventoryOpen(false);
    pausedRef.current = false;
    canvasRef.current?.focus();
    void canvasRef.current?.requestPointerLock().catch(() => {});
  };

  const addCatalogItem = (item: Item) => {
    if (inventoryItemsRef.current.length < 27) updateInventory([...inventoryItemsRef.current, item]);
  };
  const moveInventoryItemToHotbar = (inventoryIndex: number) => {
    const emptySlot = hotbarItemsRef.current.findIndex((item) => item === null);
    if (emptySlot < 0) return;
    const item = inventoryItemsRef.current[inventoryIndex];
    if (!item) return;
    const nextHotbar = [...hotbarItemsRef.current];
    nextHotbar[emptySlot] = item;
    updateHotbar(nextHotbar);
    updateInventory(inventoryItemsRef.current.filter((_, index) => index !== inventoryIndex));
  };

  const moveHotbarItemToInventory = (slot: number) => {
    const item = hotbarItemsRef.current[slot];
    if (!item || inventoryItemsRef.current.length >= 27) return;
    const nextHotbar = [...hotbarItemsRef.current];
    nextHotbar[slot] = null;
    updateHotbar(nextHotbar);
    updateInventory([...inventoryItemsRef.current, item]);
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
        networkCombatRef.current.health = saved.health;
        tokenCountRef.current = saved.tokens;
        setHealth(saved.health);
        setTokenCount(saved.tokens);
        updateInventory(saved.inventory.map(itemByName).filter((item): item is Item => item !== null).slice(0, 27));
        updateHotbar(Array.from({ length: 9 }, (_, index) => itemByName(saved.hotbar[index] ?? null)));
      }
    } catch { /* Ignore an invalid or older browser save. */ }
    const save = () => window.localStorage.setItem(storageKey, JSON.stringify({
      ...localPlayerRef.current,
      health: networkCombatRef.current.health,
      tokens: tokenCountRef.current,
      inventory: inventoryItemsRef.current.map((item) => item.name),
      hotbar: hotbarItemsRef.current.map((item) => item?.name ?? null),
    } satisfies BrowserSession));
    const timer = window.setInterval(save, 500);
    window.addEventListener("pagehide", save);
    return () => { save(); window.clearInterval(timer); window.removeEventListener("pagehide", save); };
  }, []);

  useEffect(() => {
    const storageKey = "grasslands-player-id";
    let persistentPlayerId = window.localStorage.getItem(storageKey);
    if (!persistentPlayerId) {
      persistentPlayerId = `player_${crypto.randomUUID().replaceAll("-", "")}`;
      window.localStorage.setItem(storageKey, persistentPlayerId);
    }
    const presenceKey = "grasslands-presence-id";
    let playerId = window.sessionStorage.getItem(presenceKey);
    if (!playerId) {
      playerId = `${persistentPlayerId}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      window.sessionStorage.setItem(presenceKey, playerId);
    }
    let stopped = false;
    let sending = false;
    const syncPlayers = async () => {
      if (sending || stopped) return;
      sending = true;
      try {
        const pose = localPlayerRef.current;
        const equipped = hotbarItemsRef.current[selectedSlotRef.current];
        const attack = pendingAttackRef.current;
        pendingAttackRef.current = null;
        const respawnRequested = networkCombatRef.current.respawn;
        const response = await fetch("/api/multiplayer", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: playerId, position: pose.position, yaw: pose.yaw, pitch: pose.pitch,
            health: networkCombatRef.current.health,
            tokens: tokenCountRef.current,
            heldItem: equipped?.name ?? null,
            dead: networkCombatRef.current.health <= 0,
            respawn: respawnRequested,
            ...(attack ? { attack } : {}),
          }),
        });
        if (response.ok) {
          const data = await response.json() as { self?: NetworkPlayer; players?: NetworkPlayer[]; drops?: NetworkDrop[] };
          remotePlayersRef.current = Array.isArray(data.players) ? data.players : [];
          networkDropsRef.current = Array.isArray(data.drops) ? data.drops : [];
          const staleDeath = Boolean(data.self?.dead && networkCombatRef.current.respawn && !respawnRequested);
          if (data.self && !staleDeath) networkSelfRef.current = { health: data.self.health, tokens: data.self.tokens, dead: data.self.dead };
          if (respawnRequested && data.self && !data.self.dead) networkCombatRef.current.respawn = false;
          setOnlinePlayers(remotePlayersRef.current.length + 1);
        } else if (attack) pendingAttackRef.current = attack;
      } catch { /* Reconnect automatically on the next presence tick. */ }
      finally { sending = false; }
    };
    void syncPlayers();
    const timer = window.setInterval(syncPlayers, 125);
    return () => { stopped = true; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl", { antialias: true, alpha: true });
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
    let jumpWasDown = false;
    let groundMesh: Mesh | null = null;
    let grassMesh: Mesh | null = null;
    const mobMesh = makeCylinder(gl);
    const playerSkinMesh = makePlayerSkin(gl);
    const handMesh = makeHandCylinder(gl);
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
      const created = item.createModel(gl);
      itemModels.set(item, created);
      return created;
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
    let wasNearComputer = false;
    let fallbackMouseX: number | null = null;
    let fallbackMouseY: number | null = null;
    let fallbackTurnX = 0;
    let fallbackTurnY = 0;
    let stateReady = false;
    let stopped = false;
    let playerHealth = networkCombatRef.current.health;
    let respawnIn = 0;
    const supermanMesh = makeSuperman(gl);
    const godMesh = makeGod(gl);
    const godInReach = () => Math.hypot(...subtract(position, GOD_POSITION)) <= 3;
    let wasNearGod = false;
    const flyer: Vec3 = [0, 0, 0];
    const diveTarget: Vec3 = [0, 0, 0];
    let orbitAngle = yaw;
    let flight: "orbit" | "windup" | "dive" = "orbit";
    let flightTime = 0;
    let flyerHealth = 100;
    let flyerRespawnIn = 0;
    const resetFlight = () => {
      orbitAngle = yaw + 0.25;
      flyer[0] = position[0] + 7 * Math.cos(orbitAngle);
      flyer[1] = position[1] + 1.55;
      flyer[2] = position[2] + 7 * Math.sin(orbitAngle);
      flight = "orbit";
      flightTime = 3.5;
      setDiveWarning(false);
    };
    resetFlight();
    const flyToward = (x: number, y: number, z: number, step: number) => {
      const dx = x - flyer[0], dy = y - flyer[1], dz = z - flyer[2];
      const distance = Math.hypot(dx, dy, dz);
      const fraction = Math.min(1, step / Math.max(distance, 0.0001));
      flyer[0] += dx * fraction; flyer[1] += dy * fraction; flyer[2] += dz * fraction;
      return distance <= step;
    };
    const damagePlayer = (amount: number) => {
      if (playerHealth === 0) return;
      playerHealth = Math.max(0, playerHealth - amount);
      networkCombatRef.current.health = playerHealth;
      setHealth(playerHealth);
      if (playerHealth === 0) { respawnIn = 1.8; keys.clear(); }
    };
    const updateSuperman = (dt: number) => {
      if (playerHealth === 0) {
        respawnIn -= dt;
        if (respawnIn <= 0) {
          position.splice(0, 3, 0, EYE_HEIGHT, 5);
          yaw = -Math.PI / 2; pitch = -0.14;
          verticalSpeed = 0; jumpWasDown = false; keys.clear();
          fallbackTurnX = 0; fallbackTurnY = 0;
          playerHealth = 100; networkCombatRef.current.health = playerHealth; networkCombatRef.current.respawn = true; setHealth(playerHealth);
          setPlacedItemStatus(null);
          resetFlight();
        }
        return;
      }
      if (flyerHealth <= 0) {
        flyerRespawnIn -= dt;
        if (flyerRespawnIn <= 0) { flyerHealth = 100; resetFlight(); }
        return;
      }
      flightTime -= dt;
      if (flight === "orbit") {
        orbitAngle += dt * 0.85;
        flyToward(position[0] + 7 * Math.cos(orbitAngle), position[1] + 1.7 + 0.8 * Math.sin(orbitAngle * 2), position[2] + 7 * Math.sin(orbitAngle), 10 * dt);
        if (flightTime <= 0) {
          // Commit to a point before diving so the player can dodge.
          diveTarget.splice(0, 3, position[0], position[1] - 0.45, position[2]);
          flight = "windup"; flightTime = 0.7; setDiveWarning(true);
        }
      } else if (flight === "windup") {
        if (flightTime <= 0) { flight = "dive"; flightTime = 1.5; }
      } else {
        const arrived = flyToward(...diveTarget, 14 * dt);
        const hit = Math.hypot(flyer[0] - position[0], flyer[1] - (position[1] - 0.45), flyer[2] - position[2]) < 1.1;
        if (hit) damagePlayer(25);
        if (hit || arrived || flightTime <= 0) {
          flight = "orbit"; flightTime = 3.5; setDiveWarning(false);
        }
      }
    };

    const defeatMob = () => {
      mobAlive = false;
      tokenActive = true;
      tokenPosition.splice(0, 3, mobPosition[0], 0.5, mobPosition[2]);
    };
    const starburstMesh = makeStarburst(gl);
    const atomicBurstMesh = makeStarburst(gl, [0.82, 0.67, 1], [0.52, 0.21, 1]);
    const bombs: Array<{ item: Item; position: Vec3; velocity: Vec3; fuse: number; airTime: number }> = [];
    const bursts: Array<{ position: Vec3; age: number; atomic: boolean }> = [];
    const burstDuration = 0.48;
    const bombRadius = BOMB_ITEM.size / 2;
    const throwBomb = (item: Item) => {
      if (bombs.length >= 8) { setPlacedItemStatus("Wait for a bomb to detonate"); return; }
      const lift = 3.8 + 6 * Math.sin(pitch);
      // Solve for touchdown, then cap horizontal travel for this launch height.
      const airTime = (lift + Math.sqrt(lift * lift + 2 * GRAVITY * Math.max(0, position[1] - bombRadius))) / GRAVITY;
      const speed = Math.cos(pitch) * Math.min(18, THROW_RANGE / Math.max(0.001, airTime));
      bombs.push({ item, position: [...position], velocity: [Math.cos(yaw) * speed, lift, Math.sin(yaw) * speed], fuse: item === ATOMIC_ITEM ? ATOMIC_FUSE : BOMB_FUSE, airTime });
      setPlacedItemStatus(null);
    };
    const itemGap = (point: Vec3, placed: PlacedItem) => {
      const d = subtract(point, placed.position), r = placed.item.size / 2;
      if (placed.item === FENCE_ITEM) return Math.hypot(Math.max(0, Math.abs(d[0]) - r), Math.max(0, -r - d[1], d[1] - 2.4), Math.max(0, Math.abs(d[2]) - r));
      return placed.item === GREEN_BLOCK_ITEM
        ? Math.hypot(Math.max(0, Math.abs(d[0]) - r), Math.max(0, Math.abs(d[1]) - r), Math.max(0, Math.abs(d[2]) - r))
        : Math.max(0, Math.hypot(...d) - r);
    };
    const mobGap = (point: Vec3) => {
      const [x, y, z] = subtract(point, mobPosition);
      return Math.hypot(Math.max(0, Math.hypot(x, z) - 0.55), Math.max(0, -y, y - 1.8));
    };
    const flyerGap = (point: Vec3) => Math.max(0, Math.hypot(...subtract(point, flyer)) - 0.75);
    const hitNetworkPlayer = (range: number, damage: number): boolean => {
      const direction: Vec3 = [Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch), Math.sin(yaw) * Math.cos(pitch)];
      let nearest: { player: NetworkPlayer; distance: number } | null = null;
      for (const remote of remotePlayersRef.current) {
        if (remote.dead || remote.health <= 0) continue;
        const center: Vec3 = [remote.position[0], remote.position[1] - EYE_HEIGHT + 0.95, remote.position[2]];
        const offset = subtract(center, position);
        const along = dot(offset, direction);
        if (along <= 0 || along > range) continue;
        const miss = Math.hypot(offset[0] - direction[0] * along, offset[1] - direction[1] * along, offset[2] - direction[2] * along);
        if (miss <= 0.58 && (!nearest || along < nearest.distance)) nearest = { player: remote, distance: along };
      }
      if (!nearest) return false;
      pendingAttackRef.current = { targetId: nearest.player.id, damage, nonce: crypto.randomUUID() };
      setPlacedItemStatus(`Hit player for ${damage} damage`);
      return true;
    };
    let swordSwungAt = -Infinity;
    let axeSwungAt = -Infinity;
    const swingMelee = (item: Item) => {
      const now = performance.now();
      const isAxe = item === AXE_ITEM;
      const reach = isAxe ? AXE_REACH : SWORD_REACH;
      if (now - (isAxe ? axeSwungAt : swordSwungAt) < (isAxe ? AXE_SWING_MS : SWORD_SWING_MS)) return;
      if (isAxe) axeSwungAt = now;
      else swordSwungAt = now;
      const direction: Vec3 = [Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch), Math.sin(yaw) * Math.cos(pitch)];
      if (hitNetworkPlayer(reach, item.damage)) return;
      for (let distance = 0.04; distance <= reach; distance += 0.04) {
        const point: Vec3 = [position[0] + direction[0] * distance, position[1] + direction[1] * distance, position[2] + direction[2] * distance];
        if (point[1] < 0) break;
        const index = placedItems.findIndex((placed) => itemGap(point, placed) <= 0.06);
        if (index >= 0) {
          const placed = placedItems[index];
          placed.durability = Math.max(0, placed.durability - item.damage);
          if (placed.durability === 0) placedItems.splice(index, 1);
          setPlacedItemStatus(placed.durability === 0 ? `${placed.item.name} broken` : `${placed.item.name}: ${placed.durability}/${placed.item.maxDurability} durability`);
          return;
        }
        if (mobAlive && mobGap(point) <= 0.06) {
          mobHealth = Math.max(0, mobHealth - item.damage);
          if (mobHealth === 0) defeatMob();
          setPlacedItemStatus(mobAlive ? "Mob hit" : "Mob defeated");
          return;
        }
        if (flyerHealth > 0 && flyerGap(point) <= 0.06) {
          flyerHealth = Math.max(0, flyerHealth - item.damage);
          if (flyerHealth === 0) { flyerRespawnIn = 15; setDiveWarning(false); }
          setPlacedItemStatus(flyerHealth === 0 ? "Superman driven off" : "Superman hit");
          return;
        }
      }
      setPlacedItemStatus(null);
    };
    let tracer: Mesh | null = null;
    let shotAt = -Infinity;
    const fireRifle = () => {
      const now = performance.now();
      if (now - shotAt < 140) return;
      shotAt = now;
      const direction: Vec3 = [Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch), Math.sin(yaw) * Math.cos(pitch)];
      hitNetworkPlayer(48, RIFLE_ITEM.damage);
      const end: Vec3 = [...position];
      for (let distance = 0.1; distance <= 48; distance += 0.06) {
        end[0] = position[0] + direction[0] * distance;
        end[1] = position[1] + direction[1] * distance;
        end[2] = position[2] + direction[2] * distance;
        if (end[1] <= 0) break;
        const index = placedItems.findIndex((placed) => itemGap(end, placed) <= 0.015);
        if (index >= 0) {
          const placed = placedItems[index];
          placed.durability = Math.max(0, placed.durability - RIFLE_ITEM.damage);
          setPlacedItemStatus(`${placed.item.name}: ${placed.durability}/${placed.item.maxDurability} durability`);
          if (placed.durability === 0) placedItems.splice(index, 1);
          break;
        }
        if (mobAlive && mobGap(end) <= 0.015) {
          mobHealth = Math.max(0, mobHealth - RIFLE_ITEM.damage);
          if (mobHealth === 0) defeatMob();
          setPlacedItemStatus(mobAlive ? "Mob hit" : "Mob defeated");
          break;
        }
        if (flyerHealth > 0 && flyerGap(end) <= 0.015) {
          flyerHealth = Math.max(0, flyerHealth - RIFLE_ITEM.damage);
          if (flyerHealth === 0) { flyerRespawnIn = 15; setDiveWarning(false); }
          setPlacedItemStatus(flyerHealth === 0 ? "Superman driven off" : "Superman hit");
          break;
        }
      }
      const vertices: number[] = [];
      pushVertex(vertices, [position[0] - 0.25 * Math.sin(yaw), position[1] - 0.23, position[2] + 0.25 * Math.cos(yaw)], [1, 0.72, 0.23]);
      pushVertex(vertices, end, [1, 0.95, 0.65]);
      tracer = uploadMesh(gl, tracer, vertices, gl.LINES);
    };
    const updateBombs = (dt: number) => {
      for (let i = bursts.length - 1; i >= 0; i -= 1) {
        bursts[i].age += dt;
        if (bursts[i].age >= burstDuration) bursts.splice(i, 1);
      }
      for (let i = bombs.length - 1; i >= 0; i -= 1) {
        const bomb = bombs[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(...bomb.velocity) * dt / (bombRadius / 2)));
        for (let s = 0; s < steps && bomb.airTime > 0; s += 1) {
          const h = Math.min(dt / steps, bomb.airTime);
          const [x, y, z] = bomb.position, [vx, vy, vz] = bomb.velocity;
          const next: Vec3 = [x + vx * h, Math.max(bombRadius, y + vy * h - GRAVITY * h * h / 2), z + vz * h];
          if (placedItems.some((placed) => itemGap(next, placed) <= bombRadius)) { bomb.airTime = 0; break; }
          bomb.position = next;
          bomb.velocity[1] -= GRAVITY * h;
          bomb.airTime -= h;
          if ((mobAlive && mobGap(next) <= bombRadius) || (flyerHealth > 0 && flyerGap(next) <= bombRadius)) { bomb.fuse = 0; break; }
        }
        bomb.fuse -= dt;
        if (bomb.fuse > 0) continue;
        bombs.splice(i, 1);
        const atomic = bomb.item === ATOMIC_ITEM;
        const radius = atomic ? ATOMIC_RADIUS : BLAST_RADIUS;
        bursts.push({ position: bomb.position, age: 0, atomic });
        const hits: string[] = [];
        let objectsHit = 0;
        for (let j = placedItems.length - 1; j >= 0; j -= 1) {
          const placed = placedItems[j];
          if (itemGap(bomb.position, placed) > radius) continue;
          objectsHit += 1;
          placed.durability -= bomb.item.damage;
          if (placed.durability <= 0) placedItems.splice(j, 1);
        }
        if (objectsHit) hits.push(`${objectsHit} placed object${objectsHit === 1 ? '' : 's'} hit`);
        if (mobAlive && mobGap(bomb.position) <= radius) {
          mobHealth -= bomb.item.damage;
          if (mobHealth <= 0) defeatMob();
          hits.push(mobAlive ? 'mob hit' : 'mob defeated');
        }
        if (flyerHealth > 0 && flyerGap(bomb.position) <= radius) {
          flyerHealth = Math.max(0, flyerHealth - bomb.item.damage);
          if (flyerHealth === 0) { flyerRespawnIn = 15; setDiveWarning(false); }
          hits.push(flyerHealth === 0 ? 'Superman driven off' : 'Superman hit');
        }
        if (Math.hypot(bomb.position[0] - position[0], bomb.position[1] - position[1] + EYE_HEIGHT / 2, bomb.position[2] - position[2]) <= radius) damagePlayer(atomic ? 75 : 25);
        if (hits.length) setPlacedItemStatus(`${atomic ? 'Atomic blast' : 'Starburst'}: ${hits.join(', ')}`);
        else if (atomic) setPlacedItemStatus('Atomic Bomb detonated');
      }
    };

    const saveGameState = async () => {
      if (!stateReady) return;
      const state: PersistentGameState = {
        tokens: tokenCountRef.current,
        health: playerHealth,
        player: { position: [...position] as Vec3, yaw, pitch },
        placedItems: placedItems.map((placedItem) => ({
          item: placedItem.item.name,
          position: [...placedItem.position] as Vec3,
          durability: placedItem.durability,
          ...(placedItem.metadata ? { metadata: placedItem.metadata } : {}),
        })),
        mob: { alive: mobAlive, health: mobHealth, position: [...mobPosition] as Vec3 },
        tokenDrop: { active: tokenActive, position: [...tokenPosition] as Vec3 },
        inventory: inventoryItemsRef.current.map((item) => item.name),
        hotbar: hotbarItemsRef.current.map((item) => item?.name ?? null),
      };
      try {
        await fetch("/api/game-state", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(state),
        });
      } catch {
        // The game keeps running if persistence is temporarily unavailable.
      }
    };

    void fetch("/api/game-state", { cache: "no-store" })
      .then((response) => response.ok ? response.json() as Promise<PersistentGameState> : Promise.reject())
      .then((state) => {
        if (stopped) return;
        mobAlive = state.mob.alive;
        mobHealth = state.mob.health;
        mobPosition.splice(0, 3, ...state.mob.position);
        tokenActive = state.tokenDrop.active;
        tokenPosition.splice(0, 3, ...state.tokenDrop.position);
        placedItems.splice(0, placedItems.length, ...state.placedItems.map((saved) => {
          const item = itemByName(saved.item);
          return item ? { item, position: [...saved.position] as Vec3, durability: saved.durability, ...(saved.metadata ? { metadata: saved.metadata } : {}) } : null;
        }).filter((placed): placed is PlacedItem => placed !== null));
        resetFlight();
        stateReady = true;
      })
      .catch(() => { stateReady = true; });
    stateSaveInterval = window.setInterval(() => { void saveGameState(); }, 3000);

    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    // Bake a transparent inventory portrait from the same mesh used in flight.
    const icon = bombIconRef.current, iconModel = itemModels.get(BOMB_ITEM);
    if (icon && iconModel) {
      const size = Math.min(icon.width, canvas.width, canvas.height);
      gl.viewport(0, 0, size, size);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniformMatrix4fv(projectionLocation, false, perspective(Math.PI / 4, 1, 0.05, 8));
      gl.uniformMatrix4fv(viewLocation, false, lookAt([0.55, 0.42, 1], [0, 0.09, 0]));
      gl.uniformMatrix4fv(modelLocation, false, identityMatrix());
      drawMesh(gl, iconModel);
      icon.getContext("2d")?.drawImage(canvas, 0, canvas.height - size, size, size, 0, 0, icon.width, icon.height);
    }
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
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.code === "KeyE" && !chatOpenRef.current) {
        event.preventDefault();
        if (inventoryOpenRef.current) {
          closeInventory();
        } else {
          inventoryOpenRef.current = true;
          pausedRef.current = true;
          clearKeys();
          setPaused(false);
          setInventoryOpen(true);
          if (document.pointerLockElement === canvas) document.exitPointerLock();
        }
        return;
      }
      if (inventoryOpenRef.current) {
        if (event.code === "Escape") { event.preventDefault(); closeInventory(); }
        return;
      }
      if (chatOpenRef.current) {
        if (event.code === "Escape") {
          event.preventDefault();
          closeChat();
        }
        return;
      }
      if (event.code === "KeyF" && !pausedRef.current && playerHealth > 0 && godInReach()) {
        event.preventDefault();
        if (!event.repeat) {
          const missingHealth = 100 - playerHealth;
          playerHealth = 100;
          networkCombatRef.current.health = playerHealth;
          setHealth(playerHealth);
          setPlacedItemStatus(missingHealth > 0 ? `God's blessing restored ${missingHealth} health.` : 'God says: “Go in peace, traveler.”');
        }
        return;
      }
      if (/^Digit[1-9]$/.test(event.code)) {
        const slot = Number(event.code.slice(-1)) - 1;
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
      if (["KeyW", "KeyA", "KeyS", "KeyD", "Space"].includes(event.code)) {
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
    const handleCanvasPointerDown = (event: PointerEvent) => {
      event.preventDefault();
      canvas.focus();
      if (event.button === 0 && !pausedRef.current && playerHealth > 0) {
        const equippedItem = hotbarItemsRef.current[selectedSlotRef.current];
        if (equippedItem === FENCE_ITEM && !stateReady) {
          setPlacedItemStatus("Loading world…");
          captureMouse();
          return;
        }
        if (equippedItem === SWORD_ITEM || equippedItem === AXE_ITEM) {
          if (stateReady) swingMelee(equippedItem);
          else setPlacedItemStatus("Loading world…");
          captureMouse();
          return;
        }
        if (equippedItem === RIFLE_ITEM) {
          if (stateReady) fireRifle();
          else setPlacedItemStatus("Loading world…");
          captureMouse();
          return;
        }
        if (equippedItem === BOMB_ITEM || equippedItem === ATOMIC_ITEM) {
          if (stateReady) { punchStartedAt = performance.now(); throwBomb(equippedItem); }
          else setPlacedItemStatus("Loading world…");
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

        punchStartedAt = performance.now();

        if (hitNetworkPlayer(2.5, equippedItem?.damage ?? 4)) {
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
            mobHealth -= equippedItem ? equippedItem.damage : 4;
            if (mobHealth <= 0) defeatMob();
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
          const radius = placedItem.item.size / 2;
          const offsetX = position[0] - placedItem.position[0];
          const offsetY = position[1] - placedItem.position[1];
          const offsetZ = position[2] - placedItem.position[2];
          let hitDistance: number;
          if (placedItem.item === GREEN_BLOCK_ITEM || placedItem.item === FENCE_ITEM) {
            let enter = -Infinity, exit = Infinity;
            const top = placedItem.item === FENCE_ITEM ? 2.4 : radius;
            for (const [offset, direction, upper] of [[offsetX, lookX, radius], [offsetY, lookY, top], [offsetZ, lookZ, radius]]) {
              if (Math.abs(direction) < 0.000001) {
                if (offset < -radius || offset > upper) { exit = -Infinity; break; }
              } else {
                const a = (-radius - offset) / direction, b = (upper - offset) / direction;
                enter = Math.max(enter, Math.min(a, b)); exit = Math.min(exit, Math.max(a, b));
              }
            }
            if (exit < enter) continue;
            hitDistance = enter > 0 ? enter : exit;
          } else {
            const alongRay = offsetX * lookX + offsetY * lookY + offsetZ * lookZ;
            const fromCenterSquared = offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ;
            const discriminant = alongRay * alongRay - (fromCenterSquared - radius * radius);
            if (discriminant < 0) continue;
            hitDistance = -alongRay - Math.sqrt(discriminant);
          }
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
            placedItems.splice(placedItems.indexOf(targetedItem), 1);
          }
          captureMouse();
          return;
        }

        if (equippedItem) {
          if (nearestDistance <= 18) {
            const gridCenter = (value: number) => Math.floor(value) + 0.5;
            let placementPosition: Vec3;
            if (targetedItem) {
              const hitPoint: Vec3 = [
                position[0] + lookX * nearestDistance,
                position[1] + lookY * nearestDistance,
                position[2] + lookZ * nearestDistance,
              ];
              const delta = subtract(hitPoint, targetedItem.position);
              if (targetedItem.item === FENCE_ITEM && delta[1] > 0) delta[1] /= 4.8;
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
            const occupied = placedItems.some((placed) =>
              Math.abs(placed.position[0] - placementPosition[0]) < 0.01
              && Math.abs(placed.position[1] - placementPosition[1]) < 0.01
              && Math.abs(placed.position[2] - placementPosition[2]) < 0.01,
            );
            if (occupied) {
              setPlacedItemStatus("That grid cell is already occupied");
              captureMouse();
              return;
            }
            if (equippedItem === FENCE_ITEM && Math.abs(position[0] - placementPosition[0]) < 0.77 && Math.abs(position[2] - placementPosition[2]) < 0.77) {
              setPlacedItemStatus("Move away from that cell to place a fence");
              captureMouse();
              return;
            }
            placedItems.push({
              item: equippedItem,
              position: placementPosition,
              durability: equippedItem.maxDurability,
            });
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

      const networkSelf = networkSelfRef.current;
      networkSelfRef.current = null;
      const networkPose = networkPoseRef.current;
      networkPoseRef.current = null;
      if (networkPose) {
        position.splice(0, 3, ...networkPose.position);
        yaw = networkPose.yaw;
        pitch = networkPose.pitch;
        verticalSpeed = 0;
      }
      if (networkSelf) {
        if (networkSelf.tokens !== tokenCountRef.current) {
          tokenCountRef.current = networkSelf.tokens;
          setTokenCount(networkSelf.tokens);
        }
        if (networkSelf.health < playerHealth || (networkSelf.dead && playerHealth > 0)) {
          playerHealth = networkSelf.health;
          networkCombatRef.current.health = playerHealth;
          setHealth(playerHealth);
          if (playerHealth === 0) { respawnIn = 1.8; keys.clear(); }
        }
      }

      if (!pausedRef.current && stateReady) {
        updateSuperman(deltaTime);
        updateBombs(deltaTime);
      }
      if (!pausedRef.current && playerHealth > 0) {
        if (document.pointerLockElement !== canvas) {
          yaw += fallbackTurnX * deltaTime;
          pitch = Math.max(-Math.PI * 0.494, Math.min(Math.PI * 0.494, pitch - fallbackTurnY * deltaTime));
        }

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
        for (let pass = 0; pass < 3; pass += 1) {
          for (const placedItem of placedItems) {
            const itemRadius = placedItem.item.size / 2;
            const itemBottom = placedItem.position[1] - itemRadius;
            const itemTop = placedItem.position[1] + itemRadius;
            const feetHeight = position[1] - EYE_HEIGHT;
            const playerTop = position[1];
            const isFence = placedItem.item === FENCE_ITEM;
            // Fences block their footprint regardless of the player's altitude.
            if (!isFence && (feetHeight >= itemTop - 0.05 || playerTop <= itemBottom + 0.05)) continue;

            const offsetX = position[0] - placedItem.position[0];
            const offsetZ = position[2] - placedItem.position[2];
            if (placedItem.item === GREEN_BLOCK_ITEM || isFence) {
              const dx = offsetX - Math.max(-itemRadius, Math.min(itemRadius, offsetX));
              const dz = offsetZ - Math.max(-itemRadius, Math.min(itemRadius, offsetZ));
              const gap = Math.hypot(dx, dz);
              if (gap >= playerRadius) continue;
              if (gap > 0.00001) {
                position[0] += dx / gap * (playerRadius - gap);
                position[2] += dz / gap * (playerRadius - gap);
              } else {
                const axis = Math.abs(offsetX) >= Math.abs(offsetZ) ? 0 : 2;
                position[axis] = placedItem.position[axis] + (Math.sign(position[axis] - placedItem.position[axis]) || 1) * (itemRadius + playerRadius);
              }
              continue;
            }
            const distance = Math.hypot(offsetX, offsetZ);
            const minimumDistance = itemRadius + playerRadius;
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

        let supportHeight = 0;
        for (const placedItem of placedItems) {
          if (placedItem.item === FENCE_ITEM) continue;
          const horizontalDistance = Math.hypot(
            position[0] - placedItem.position[0],
            position[2] - placedItem.position[2],
          );
          const overTop = placedItem.item === GREEN_BLOCK_ITEM
            ? Math.max(Math.abs(position[0] - placedItem.position[0]), Math.abs(position[2] - placedItem.position[2])) <= placedItem.item.size / 2
            : horizontalDistance <= placedItem.item.size * 0.42;
          if (overTop) {
            supportHeight = Math.max(
              supportHeight,
              placedItem.position[1] + placedItem.item.size / 2,
            );
          }
        }
        const feetBeforeGravity = position[1] - EYE_HEIGHT;
        const isSupported = Math.abs(feetBeforeGravity - supportHeight) <= 0.08;
        const jumpIsDown = keys.has("Space");
        if (jumpIsDown && !jumpWasDown && isSupported) verticalSpeed = runtimeConfigRef.current.jumpSpeed;
        jumpWasDown = jumpIsDown;
        verticalSpeed -= runtimeConfigRef.current.gravity * deltaTime;
        position[1] += verticalSpeed * deltaTime;
        const feetAfterGravity = position[1] - EYE_HEIGHT;
        if (verticalSpeed <= 0 && supportHeight > 0 && feetBeforeGravity >= supportHeight - 0.08 && feetAfterGravity <= supportHeight) {
          position[1] = EYE_HEIGHT + supportHeight;
          verticalSpeed = 0;
        }
        if (position[1] < EYE_HEIGHT) { position[1] = EYE_HEIGHT; verticalSpeed = 0; }

        if (mobAlive) {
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

      const isNearGod = playerHealth > 0 && godInReach();
      if (isNearGod !== wasNearGod) {
        wasNearGod = isNearGod;
        setNearGod(isNearGod);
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

      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
      const displayWidth = Math.max(1, Math.round(canvas.clientWidth * pixelRatio));
      const displayHeight = Math.max(1, Math.round(canvas.clientHeight * pixelRatio));
      if (canvas.width !== displayWidth || canvas.height !== displayHeight) {
        canvas.width = displayWidth;
        canvas.height = displayHeight;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      const liveSky = runtimeConfigRef.current.skyColor;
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
      for (const remotePlayer of remotePlayersRef.current) {
        if (remotePlayer.dead || remotePlayer.health <= 0) continue;
        gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(
          remotePlayer.position[0], remotePlayer.position[1] - EYE_HEIGHT, remotePlayer.position[2], -remotePlayer.yaw + Math.PI / 2,
        ));
        drawMesh(gl, playerSkinMesh);
        const heldItem = itemByName(remotePlayer.heldItem);
        if (heldItem) {
          const rightX = -Math.sin(remotePlayer.yaw), rightZ = Math.cos(remotePlayer.yaw);
          const heldModel = translationRotationYMatrix(
            remotePlayer.position[0] + rightX * 0.47,
            remotePlayer.position[1] - 0.64,
            remotePlayer.position[2] + rightZ * 0.47,
            -remotePlayer.yaw + Math.PI / 2,
          );
          heldModel[0] *= 0.72; heldModel[1] *= 0.72; heldModel[2] *= 0.72;
          heldModel[4] *= 0.72; heldModel[5] *= 0.72; heldModel[6] *= 0.72;
          heldModel[8] *= 0.72; heldModel[9] *= 0.72; heldModel[10] *= 0.72;
          gl.uniformMatrix4fv(modelLocation, false, heldModel);
          drawMesh(gl, getItemModel(heldItem));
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
      for (const placedItem of placedItems) {
        const itemModel = getItemModel(placedItem.item);
        gl.uniformMatrix4fv(
          modelLocation,
          false,
          translationMatrix(placedItem.position[0], placedItem.position[1], placedItem.position[2]),
        );
        drawMesh(gl, itemModel);
      }
      const drawScaled = (mesh: Mesh, center: Vec3, scale: number) => {
        const model = translationMatrix(...center);
        model[0] = model[5] = model[10] = scale;
        gl.uniformMatrix4fv(modelLocation, false, model);
        drawMesh(gl, mesh);
      };
      for (const bomb of bombs) {
        const elapsed = (bomb.item === ATOMIC_ITEM ? ATOMIC_FUSE : BOMB_FUSE) - bomb.fuse;
        drawScaled(getItemModel(bomb.item), bomb.position, 1 + 0.16 * Math.sin(4 * elapsed + 2 * elapsed * elapsed) ** 2);
      }
      for (const burst of bursts) {
        const progress = burst.age / burstDuration;
        const radius = burst.atomic ? ATOMIC_RADIUS : BLAST_RADIUS;
        drawScaled(burst.atomic ? atomicBurstMesh : starburstMesh, burst.position, radius * (1 - 0.94 * (1 - progress) ** 2));
      }
      const suitPose = translationRotationYMatrix(...flyer, Math.atan2(position[0] - flyer[0], position[2] - flyer[2]));
      const lean = flight === "dive" ? 1.05 : 0.32;
      suitPose[4] = suitPose[8] * Math.sin(lean); suitPose[5] = Math.cos(lean); suitPose[6] = suitPose[10] * Math.sin(lean);
      suitPose[8] *= Math.cos(lean); suitPose[9] = -Math.sin(lean); suitPose[10] *= Math.cos(lean);
      gl.uniformMatrix4fv(modelLocation, false, suitPose);
      if (flyerHealth > 0) drawMesh(gl, supermanMesh);
      gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(
        GOD_POSITION[0], GOD_POSITION[1] + Math.sin(time * 0.002) * 0.16, GOD_POSITION[2],
        Math.atan2(position[0] - GOD_POSITION[0], position[2] - GOD_POSITION[2]),
      ));
      drawMesh(gl, godMesh);
      const walkingBob = pausedRef.current ? 0 : Math.abs(Math.sin(time * 0.008)) * 0.045;
      if (mobAlive) {
        gl.uniformMatrix4fv(modelLocation, false, translationMatrix(mobPosition[0], walkingBob, mobPosition[2]));
        drawMesh(gl, mobMesh);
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
      for (const drop of networkDropsRef.current) {
        const tokenBob = Math.sin(time * 0.0035 + drop.createdAt) * 0.1;
        gl.uniformMatrix4fv(modelLocation, false, translationRotationYMatrix(drop.position[0], drop.position[1] + tokenBob, drop.position[2], time * 0.0018));
        drawMesh(gl, tokenMesh);
        drawMesh(gl, tokenLogoMesh);
      }

      if (tracer && time - shotAt < 85) {
        gl.uniformMatrix4fv(modelLocation, false, identityMatrix());
        drawMesh(gl, tracer);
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
          const recoil = equippedItem === RIFLE_ITEM ? 0.12 * Math.max(0, 1 - (time - shotAt) / 130) : 0;
          const model = equippedItem === RIFLE_ITEM
            ? translationRotationYMatrix(0.32, -0.31, -0.83 + recoil, 0.28)
            : translationMatrix(0.67, -0.52, -2.05);
          if (equippedItem === FENCE_ITEM) {
            model[0] = model[5] = model[10] = 0.42;
            model[13] = -0.82;
          }
          if (equippedItem === SWORD_ITEM || equippedItem === AXE_ITEM) {
            const isAxe = equippedItem === AXE_ITEM;
            const phase = Math.max(0, Math.min(1, (time - (isAxe ? axeSwungAt : swordSwungAt)) / (isAxe ? AXE_SWING_MS : SWORD_SWING_MS)));
            const swing = Math.sin(phase * Math.PI);
            const angle = isAxe ? 0.12 - 2.1 * swing : -0.28 + 1.9 * swing;
            model[0] = model[5] = Math.cos(angle);
            model[1] = Math.sin(angle);
            model[4] = -model[1];
            model[12] -= 0.23 * swing;
            model[14] -= 0.25 * swing;
          }
          gl.uniformMatrix4fv(modelLocation, false, model);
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
      window.clearInterval(stateSaveInterval);
      void saveGameState();
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", clearKeys);
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("pointerlockchange", handlePointerLock);
      canvas.removeEventListener("pointerdown", handleCanvasPointerDown);
      if (document.pointerLockElement === canvas) document.exitPointerLock();
      if (groundMesh) gl.deleteBuffer(groundMesh.buffer);
      if (grassMesh) gl.deleteBuffer(grassMesh.buffer);
      stopped = true;
      if (tracer) gl.deleteBuffer(tracer.buffer);
      gl.deleteBuffer(starburstMesh.buffer);
      gl.deleteBuffer(atomicBurstMesh.buffer);
      gl.deleteBuffer(supermanMesh.buffer);
      gl.deleteBuffer(godMesh.buffer);
      gl.deleteBuffer(mobMesh.buffer);
      gl.deleteBuffer(playerSkinMesh.buffer);
      gl.deleteBuffer(handMesh.buffer);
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
      <canvas ref={canvasRef} className="game-canvas" aria-label="3D grasslands game canvas" tabIndex={0} />
      <style>{`.hotbar-item-icon.starburst-bomb{width:82%;height:82%;filter:drop-shadow(0 2px 2px #15101e)}.game-shell.is-playing:not(.is-captured) .hotbar-slot:not(:disabled){pointer-events:auto;cursor:pointer}.hotbar-item-icon.green-block{background:conic-gradient(from 120deg at 50% 48%,#17833c 0deg 120deg,#43b761 120deg 240deg,#82ee94 240deg);clip-path:polygon(50% 0,96% 24%,96% 76%,50% 100%,4% 76%,4% 24%)}`}</style>
      <style>{`.ak47-icon{display:inline-block;width:28px;height:20px;background:linear-gradient(90deg,#a26334 20%,#70808a 21% 51%,#a26334 52% 68%,#70808a 69%);clip-path:polygon(0 22%,24% 22%,24% 13%,75% 13%,75% 24%,100% 24%,100% 38%,68% 38%,60% 51%,68% 86%,56% 91%,47% 53%,39% 53%,34% 77%,24% 77%,28% 46%,0 60%)}`}</style>
      <style>{`.game-shell i.steel-sword-icon{display:inline-block;width:28px;height:28px;flex-shrink:0;border-radius:0;background:linear-gradient(135deg,#e3f3ff 0 53%,#dba843 54% 68%,#8f512b 69%);clip-path:polygon(96% 4%,88% 32%,48% 72%,58% 82%,49% 91%,37% 79%,20% 96%,5% 83%,23% 66%,12% 55%,21% 46%,32% 57%,72% 17%)}`}</style>
      <style>{`.game-shell i.iron-axe-icon{display:inline-block;width:28px;height:28px;flex-shrink:0;border-radius:0;background:linear-gradient(135deg,#e3eff5 0 47%,#778c99 48% 55%,#92552e 56%);clip-path:polygon(8% 28%,38% 3%,59% 19%,69% 9%,82% 22%,71% 33%,65% 59%,51% 53%,19% 97%,5% 86%,41% 42%)}`}</style>
      <style>{`.game-shell i.wood-fence-icon{display:inline-block;width:28px;height:28px;flex-shrink:0;border-radius:0;background:linear-gradient(125deg,#efb777,#986035 62%,#57341e);clip-path:polygon(0 14%,12% 0,24% 14%,24% 30%,76% 30%,76% 14%,88% 0,100% 14%,100% 100%,76% 100%,76% 78%,24% 78%,24% 100%,0 100%,0 62%,76% 62%,76% 46%,0 46%)}`}</style>
      <style>{`.game-shell i.atomic-bomb-icon{display:inline-block;width:26px;height:28px;flex-shrink:0;border-radius:0;background:radial-gradient(circle at 37% 43%,#edcbff,transparent 24%),linear-gradient(180deg,#b6ffff 0 17%,#8e49c8 18% 47%,#d99cff 48% 58%,#4d227e 59%);clip-path:polygon(36% 0,64% 0,64% 21%,86% 32%,100% 54%,93% 78%,73% 96%,27% 96%,7% 78%,0 54%,14% 32%,36% 21%)}`}</style>
      {!error && !paused && !chatOpen && !inventoryOpen && health > 0 && <div className="crosshair" aria-hidden="true" />}
      {!error && <div className="online-counter"><i />{onlinePlayers} online</div>}
      {!error && !chatOpen && (
        <div style={{ position: "absolute", top: 74, right: 18, width: 176, padding: "8px 12px", background: "rgba(12,17,13,.8)", borderRadius: 8, color: "white", fontSize: 13, pointerEvents: "none" }}>
          <div style={{ display: "flex", justifyContent: "space-between" }}><strong>Health</strong><span>{health} / 100</span></div>
          <div role="progressbar" aria-label="Player health" aria-valuemin={0} aria-valuemax={100} aria-valuenow={health} style={{ height: 8, marginTop: 5, overflow: "hidden", borderRadius: 4, background: "#442829" }}>
            <div style={{ height: "100%", width: `${health}%`, background: health <= 25 ? "#ff655c" : "#66dc89", transition: "width .16s" }} />
          </div>
          {diveWarning && <strong role="status" style={{ display: "block", marginTop: 5, color: "#ffd175" }}>Superman is diving!</strong>}
        </div>
      )}
      {!error && !paused && health === 0 && (
        <div role="status" style={{ position: "absolute", inset: 0, zIndex: 8, display: "grid", placeItems: "center", background: "rgba(65,8,14,.58)", color: "white", pointerEvents: "none" }}>
          <div className="pause-card"><strong>You died</strong><small>Respawning in the grasslands…</small></div>
        </div>
      )}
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
            <button
              type="button"
              aria-pressed={index === selectedSlot}
              disabled={paused || chatOpen || health === 0}
              onClick={() => { selectedSlotRef.current = index; setSelectedSlot(index); canvasRef.current?.focus(); }}
              className={`hotbar-slot${index === selectedSlot ? " is-selected" : ""}`}
              aria-label={`Hotbar slot ${index + 1}${index === selectedSlot ? ", selected" : ""}${hotbarItems[index] ? `, ${hotbarItems[index].name}` : ""}`}
              key={index}
            >
              <span>{index + 1}</span>
              {hotbarItems[index] === BOMB_ITEM ? (
                <canvas ref={bombIconRef} width={96} height={96} className="hotbar-item-icon starburst-bomb" aria-hidden="true" />
              ) : hotbarItems[index] && (
                <i className={`hotbar-item-icon ${hotbarItems[index].iconClass}`} aria-hidden="true" />
              )}
            </button>
          ))}
        </div>
      )}
      {inventoryOpen && !error && (
        <div className="inventory-overlay">
          <section className="inventory-panel" role="dialog" aria-modal="true" aria-label="Inventory">
            <header><div><strong>Inventory</strong><span>Click items to move them</span></div><div className="inventory-header-actions"><button type="button" className="inventory-refresh" onClick={refreshItems}>↻ Refresh items</button><button type="button" onClick={closeInventory} aria-label="Close inventory">×</button></div></header>
            <div className="inventory-section">
              <label htmlFor="item-search">All game items</label>
              <input id="item-search" type="search" placeholder="Search items…" value={inventorySearch} onChange={(event) => setInventorySearch(event.target.value)} autoFocus />
              <div className="inventory-catalog">
                {filteredCatalog.map((item) => <button type="button" key={item.name} onClick={() => addCatalogItem(item)}><i className={item.iconClass} /><span>{item.name}</span><small>Add</small></button>)}
                {filteredCatalog.length === 0 && <p>No items found.</p>}
              </div>
            </div>
            <div className="inventory-section"><label>Backpack · {inventoryItems.length}/27</label><div className="inventory-grid">
              {Array.from({ length: 27 }, (_, index) => <button type="button" key={index} onClick={() => moveInventoryItemToHotbar(index)} disabled={!inventoryItems[index]} aria-label={inventoryItems[index] ? `Move ${inventoryItems[index].name} to hotbar` : `Empty backpack slot ${index + 1}`}>{inventoryItems[index] && <><i className={inventoryItems[index].iconClass} /><span>{inventoryItems[index].name}</span></>}</button>)}
            </div></div>
            <div className="inventory-section"><label>Hotbar · click to move to backpack</label><div className="inventory-hotbar">
              {hotbarItems.map((item, index) => <button type="button" key={index} onClick={() => moveHotbarItemToInventory(index)} disabled={!item}><small>{index + 1}</small>{item && <><i className={item.iconClass} /><span>{item.name}</span></>}</button>)}
            </div></div>
            <footer>Press <kbd>E</kbd> or <kbd>ESC</kbd> to return to the game</footer>
          </section>
        </div>
      )}
      {!error && selectedItem && (
        <div className="item-stats" aria-label={`${selectedItem.name} attributes`}>
          <strong>{selectedItem.name}</strong>
          {selectedItem === FENCE_ITEM ? <>
            <span>Click to place · cannot be jumped over</span><span>Durability <b>{FENCE_ITEM.maxDurability} each</b></span>
          </> : selectedItem === AXE_ITEM ? <>
            <span>Click to chop · <b>{AXE_REACH}m</b> reach</span><span>Damage <b>{AXE_ITEM.damage} per hit</b></span>
          </> : selectedItem === SWORD_ITEM ? <>
            <span>Click to swing · <b>{SWORD_REACH}m</b> reach</span><span>Damage <b>{SWORD_ITEM.damage} per hit</b></span>
          </> : selectedItem === RIFLE_ITEM ? <>
            <span>Click to fire</span><span>Damage <b>{RIFLE_ITEM.damage} per hit</b></span>
          </> : selectedItem === ATOMIC_ITEM ? <>
            <span>Click to throw · back away before it goes off</span><span>Fuse <b>{ATOMIC_FUSE}s</b></span><span>Blast <b>{ATOMIC_RADIUS}m</b></span><span>Damage <b>{ATOMIC_ITEM.damage}</b></span>
          </> : selectedItem === BOMB_ITEM ? <>
            <span>Click to throw · up to <b>{THROW_RANGE}m</b></span><span>Fuse <b>{BOMB_FUSE}s</b></span><span>Blast <b>{BLAST_RADIUS}m</b></span><span>Damage <b>{BOMB_ITEM.damage}</b></span>
          </> : <>
            <span>Damage <b>{selectedItem.damage}</b></span>
            <span>Strength <b>{selectedItem.strength}</b></span>
            <span>Durability <b>{selectedItem.maxDurability} each</b></span>
            <span>Size <b>{selectedItem.size.toFixed(1)}m</b></span>
          </>}
        </div>
      )}
      {!error && placedItemStatus && !paused && !chatOpen && (
        <div className="placed-item-status">{placedItemStatus}</div>
      )}
      {!error && !paused && !chatOpen && (
        <div className="controls" aria-hidden="true">
          <kbd>W A S D</kbd><span>move</span><kbd>SPACE</kbd><span>jump</span><kbd>E</kbd><span>inventory</span><kbd>ESC</kbd><span>pause</span>
        </div>
      )}
      {nearGod && !paused && !chatOpen && !inventoryOpen && !error && health > 0 && (
        <div className="interaction-hint"><kbd>F</kbd> · Ask God for a blessing</div>
      )}
      {nearComputer && !paused && !chatOpen && !error && (
        <div className="interaction-hint">{(selectedItem === ATOMIC_ITEM || selectedItem === BOMB_ITEM || selectedItem === RIFLE_ITEM || selectedItem === SWORD_ITEM || selectedItem === AXE_ITEM) ? "Switch slots to use the computer" : "Click the computer to use ChatGPT"}</div>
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
              {isSending && (
                <div className="chat-working" role="status" aria-live="polite">
                  <span className="chat-working-logo" aria-hidden="true">✦</span>
                  <span>ChatGPT is building your change</span>
                  <i aria-hidden="true"><b /><b /><b /></i>
                </div>
              )}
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
