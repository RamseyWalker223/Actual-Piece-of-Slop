type PlayerState = {
  id: string;
  position: [number, number, number];
  yaw: number;
  pitch: number;
  health?: number;
  heldItem?: string | null;
  dead?: boolean;
  updatedAt: number;
};

const memoryPlayers = new Map<string, PlayerState>();
const redisUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const validVector = (value: unknown): value is [number, number, number] => Array.isArray(value) && value.length === 3
  && value.every((part) => typeof part === "number" && Number.isFinite(part));

function validPlayer(value: unknown): value is Omit<PlayerState, "updatedAt"> {
  if (!value || typeof value !== "object") return false;
  const player = value as Partial<PlayerState>;
  return typeof player.id === "string" && /^[a-zA-Z0-9_-]{8,80}$/.test(player.id)
    && validVector(player.position) && typeof player.yaw === "number" && Number.isFinite(player.yaw)
    && typeof player.pitch === "number" && Number.isFinite(player.pitch)
    && (player.health === undefined || (typeof player.health === "number" && Number.isFinite(player.health)))
    && (player.heldItem === undefined || player.heldItem === null || (typeof player.heldItem === "string" && player.heldItem.length <= 80))
    && (player.dead === undefined || typeof player.dead === "boolean");
}

async function redisCommand(command: Array<string | number>) {
  const response = await fetch(redisUrl as string, {
    method: "POST",
    headers: { Authorization: `Bearer ${redisToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(command),
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Redis request failed.");
  return response.json() as Promise<{ result?: unknown }>;
}

async function listPlayers(now: number): Promise<PlayerState[]> {
  if (redisUrl && redisToken) {
    await redisCommand(["ZREMRANGEBYSCORE", "grasslands:players", 0, now - 10000]);
    const ids = (await redisCommand(["ZRANGE", "grasslands:players", 0, -1])).result;
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const values = (await redisCommand(["MGET", ...ids.map((id) => `grasslands:player:${String(id)}`)])).result;
    return Array.isArray(values) ? values.flatMap((value) => {
      try { return value ? [JSON.parse(String(value)) as PlayerState] : []; } catch { return []; }
    }) : [];
  }
  for (const [id, player] of memoryPlayers) if (now - player.updatedAt > 10000) memoryPlayers.delete(id);
  return [...memoryPlayers.values()];
}

export async function POST(request: Request) {
  let input: unknown;
  try { input = await request.json(); } catch { return Response.json({ error: "Invalid JSON." }, { status: 400 }); }
  if (!validPlayer(input)) return Response.json({ error: "Invalid player state." }, { status: 400 });
  const now = Date.now();
  const player: PlayerState = {
    ...input,
    position: input.position.map((value) => Math.max(-100000, Math.min(100000, value))) as [number, number, number],
    health: input.health === undefined ? undefined : Math.max(0, Math.min(100, input.health)),
    updatedAt: now,
  };
  if (redisUrl && redisToken) {
    await redisCommand(["SET", `grasslands:player:${player.id}`, JSON.stringify(player), "EX", 15]);
    await redisCommand(["ZADD", "grasslands:players", now, player.id]);
  } else memoryPlayers.set(player.id, player);
  return Response.json({ players: (await listPlayers(now)).filter((entry) => entry.id !== player.id), durable: Boolean(redisUrl && redisToken) });
}
