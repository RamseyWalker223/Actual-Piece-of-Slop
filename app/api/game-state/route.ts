import { readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

const statePath = path.join(process.cwd(), "data", "game-state.json");
const blockPositionsPath = path.join(process.cwd(), "data", "block-positions.json");

type Vec3 = [number, number, number];
type SavedBlock = { item: string; position: Vec3; durability: number; metadata?: Record<string, unknown> };
type BlockSnapshot = { version: number; blocks: SavedBlock[]; updatedAt: string | null };
type GitHubFile = { content: string; encoding: string; sha: string };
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
const githubRepository = process.env.GITHUB_REPOSITORY || "RamseyWalker223/Actual-Piece-of-Slop";
const githubBranch = process.env.GITHUB_BRANCH || "main";
const githubBlockPath = "data/block-positions.json";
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

async function githubRequest(resource: string, init?: RequestInit): Promise<Response> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is required to persist production block data.");
  return fetch(`https://api.github.com${resource}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token.trim()}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...init?.headers,
    },
    cache: "no-store",
  });
}

async function readGitHubBlockFile(): Promise<{ snapshot: BlockSnapshot; sha: string }> {
  const response = await githubRequest(`/repos/${githubRepository}/contents/${githubBlockPath}?ref=${encodeURIComponent(githubBranch)}`);
  if (!response.ok) throw new Error(`GitHub could not read block data (${response.status}).`);
  const file = await response.json() as GitHubFile;
  if (file.encoding !== "base64" || !file.content || !file.sha) throw new Error("GitHub returned invalid block data.");
  return { snapshot: JSON.parse(Buffer.from(file.content.replace(/\s/g, ""), "base64").toString("utf8")) as BlockSnapshot, sha: file.sha };
}

const comparableBlocks = (blocks: SavedBlock[]) => JSON.stringify(blocks);

async function commitBlockSnapshot(snapshot: BlockSnapshot): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await readGitHubBlockFile();
    if (comparableBlocks(current.snapshot.blocks ?? []) === comparableBlocks(snapshot.blocks)) return null;
    const response = await githubRequest(`/repos/${githubRepository}/contents/${githubBlockPath}`, {
      method: "PUT",
      body: JSON.stringify({
        message: "Save placed block positions",
        content: Buffer.from(JSON.stringify(snapshot, null, 2), "utf8").toString("base64"),
        sha: current.sha,
        branch: githubBranch,
      }),
    });
    const data = await response.json() as { commit?: { sha?: string }; message?: string };
    if (response.ok) return data.commit?.sha || "committed";
    if (response.status !== 409 || attempt === 1) throw new Error(data.message || `GitHub rejected the block update (${response.status}).`);
  }
  return null;
}

export async function GET() {
  try {
    const state = JSON.parse(await readFile(statePath, "utf8")) as GameState;
    const storedBlocks: SavedBlock[] = (state.placedItems ?? []).map((block) => ({ ...block, item: canonicalItemName(block.item) }));
    const legacyBlocks: SavedBlock[] = (state.greenBlocks ?? []).filter((block) => finiteVec3(block.position) && Number.isFinite(block.durability))
      .map((block) => ({ item: "Green Block", position: block.position, durability: block.durability }));
    let fileBlocks: SavedBlock[] = [];
    try {
      const blockFile = process.env.NODE_ENV === "development"
        ? JSON.parse(await readFile(blockPositionsPath, "utf8")) as { blocks?: Array<SavedBlock & { type?: string }> }
        : (await readGitHubBlockFile()).snapshot as { blocks?: Array<SavedBlock & { type?: string }> };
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
  if (process.env.NODE_ENV !== "development") {
    try {
      const commit = await commitBlockSnapshot(blockSnapshot);
      return Response.json({ saved: true, updatedAt: saved.updatedAt, commit });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : "Block data could not be pushed to GitHub." }, { status: 502 });
    }
  }
  await Promise.all([
    writeFile(temporaryPath, JSON.stringify(saved, null, 2), "utf8"),
    writeFile(blockTemporaryPath, JSON.stringify(blockSnapshot, null, 2), "utf8"),
  ]);
  await Promise.all([rename(temporaryPath, statePath), rename(blockTemporaryPath, blockPositionsPath)]);
  return Response.json({ saved: true, updatedAt: saved.updatedAt, commit: null });
}
