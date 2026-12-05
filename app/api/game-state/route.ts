import { readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

const statePath = path.join(process.cwd(), "data", "game-state.json");
const blockPositionsPath = path.join(process.cwd(), "data", "block-positions.json");

type Vec3 = [number, number, number];
type SavedBlock = { item: string; position: Vec3; durability: number; metadata?: Record<string, unknown> };
type GameState = {
  tokens: number;
  player: { position: Vec3; yaw: number; pitch: number };
  placedItems: SavedBlock[];
  mob: { alive: boolean; health: number; position: Vec3 };
  tokenDrop: { active: boolean; position: Vec3 };
  inventory?: string[];
  hotbar?: Array<string | null>;
  greenBlocks?: Array<{ position: Vec3; durability: number }>;
  updatedAt: string | null;
};

const finiteVec3 = (value: unknown): value is Vec3 => Array.isArray(value) && value.length === 3 && value.every((part) => typeof part === "number" && Number.isFinite(part));
const canonicalItemName = (name: string) => name === "red-sphere" ? "Red Sphere" : name === "green-block" ? "Green Block" : name;
const uniqueBlocks = (blocks: SavedBlock[]) => [...new Map(blocks.map((block) => [
  `${block.item}\u0000${block.position.join(",")}`,
  block,
])).values()];

function validState(value: unknown): value is GameState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<GameState>;
  return typeof state.tokens === "number" && Number.isFinite(state.tokens)
    && !!state.player && finiteVec3(state.player.position) && Number.isFinite(state.player.yaw) && Number.isFinite(state.player.pitch)
    && Array.isArray(state.placedItems) && state.placedItems.length <= 1000
    && state.placedItems.every((item) => typeof item.item === "string" && item.item.length > 0 && item.item.length <= 100 && finiteVec3(item.position) && Number.isFinite(item.durability))
    && !!state.mob && typeof state.mob.alive === "boolean" && Number.isFinite(state.mob.health) && finiteVec3(state.mob.position)
    && !!state.tokenDrop && typeof state.tokenDrop.active === "boolean" && finiteVec3(state.tokenDrop.position);
}

export async function GET() {
  try {
    const state = JSON.parse(await readFile(statePath, "utf8")) as GameState;
    const storedBlocks: SavedBlock[] = (state.placedItems ?? []).map((block) => ({ ...block, item: canonicalItemName(block.item) }));
    const legacyBlocks: SavedBlock[] = (state.greenBlocks ?? []).filter((block) => finiteVec3(block.position) && Number.isFinite(block.durability))
      .map((block) => ({ item: "Green Block", position: block.position, durability: block.durability }));
    let fileBlocks: SavedBlock[] = [];
    try {
      const blockFile = JSON.parse(await readFile(blockPositionsPath, "utf8")) as { blocks?: Array<SavedBlock & { type?: string }> };
      if (Array.isArray(blockFile.blocks)) {
        fileBlocks = blockFile.blocks.map((block) => ({
          item: canonicalItemName(block.item || String(block.type ?? "")),
          position: block.position,
          durability: block.durability,
          ...(block.metadata ? { metadata: block.metadata } : {}),
        })).filter((block) => block.item && finiteVec3(block.position) && Number.isFinite(block.durability));
      }
    } catch { /* Older saves may not have a block file yet. */ }
    state.placedItems = uniqueBlocks([...storedBlocks, ...legacyBlocks, ...fileBlocks]);
    return Response.json(state);
  }
  catch { return Response.json({ error: "Game state could not be read." }, { status: 500 }); }
}

export async function PUT(request: Request) {
  let state: unknown;
  try { state = await request.json(); } catch { return Response.json({ error: "Invalid JSON." }, { status: 400 }); }
  if (!validState(state)) return Response.json({ error: "Invalid game state." }, { status: 400 });
  const saved: GameState = { ...state, tokens: Math.max(0, Math.floor(state.tokens)), updatedAt: new Date().toISOString() };
  const writeId = `${process.pid}-${randomUUID()}`;
  const temporaryPath = `${statePath}.${writeId}.tmp`;
  const legacyBlocks: SavedBlock[] = (saved.greenBlocks ?? []).filter((block) => finiteVec3(block.position) && Number.isFinite(block.durability))
    .map((block) => ({ item: "Green Block", position: block.position, durability: block.durability }));
  const allBlocks = uniqueBlocks([...saved.placedItems.map((block) => ({ ...block, item: canonicalItemName(block.item) })), ...legacyBlocks]);
  saved.placedItems = allBlocks;
  const blockSnapshot = {
    version: 1,
    blocks: allBlocks,
    updatedAt: saved.updatedAt,
  };
  const blockTemporaryPath = `${blockPositionsPath}.${writeId}.tmp`;
  await Promise.all([
    writeFile(temporaryPath, JSON.stringify(saved, null, 2), "utf8"),
    writeFile(blockTemporaryPath, JSON.stringify(blockSnapshot, null, 2), "utf8"),
  ]);
  await Promise.all([rename(temporaryPath, statePath), rename(blockTemporaryPath, blockPositionsPath)]);
  return Response.json({ saved: true, updatedAt: saved.updatedAt });
}
