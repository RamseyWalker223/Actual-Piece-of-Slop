type PlayerState = {
  id: string;
  position: [number, number, number];
  yaw: number;
  pitch: number;
  health?: number;
  heldItem?: string | null;
  dead?: boolean;
  updatedAt: number;
  lastAttackAt?: number;
};
type Attack = { targetId: string; damage: number; nonce: string };
type PlayerInput = Omit<PlayerState, "updatedAt" | "lastAttackAt"> & { attack?: Attack; respawn?: boolean };

const memoryPlayers = new Map<string, PlayerState>();
const redisUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const validVector = (value: unknown): value is [number, number, number] => Array.isArray(value) && value.length === 3
  && value.every((part) => typeof part === "number" && Number.isFinite(part));

function validPlayer(value: unknown): value is PlayerInput {
  if (!value || typeof value !== "object") return false;
  const player = value as Partial<PlayerInput>;
  const attack = player.attack;
  return typeof player.id === "string" && /^[a-zA-Z0-9_-]{8,80}$/.test(player.id)
    && validVector(player.position) && typeof player.yaw === "number" && Number.isFinite(player.yaw)
    && typeof player.pitch === "number" && Number.isFinite(player.pitch)
    && (player.health === undefined || (typeof player.health === "number" && Number.isFinite(player.health)))
    && (player.heldItem === undefined || player.heldItem === null || (typeof player.heldItem === "string" && player.heldItem.length <= 80))
    && (player.dead === undefined || typeof player.dead === "boolean")
    && (attack === undefined || Boolean(attack && typeof attack.targetId === "string" && /^[a-zA-Z0-9_-]{8,80}$/.test(attack.targetId)
      && typeof attack.damage === "number" && Number.isFinite(attack.damage)
      && typeof attack.nonce === "string" && attack.nonce.length <= 80));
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

async function getPlayer(id: string): Promise<PlayerState | null> {
  if (redisUrl && redisToken) {
    const value = (await redisCommand(["GET", `grasslands:player:${id}`])).result;
    try { return value ? JSON.parse(String(value)) as PlayerState : null; } catch { return null; }
  }
  return memoryPlayers.get(id) ?? null;
}

async function savePlayer(player: PlayerState) {
  if (redisUrl && redisToken) {
    await redisCommand(["SET", `grasslands:player:${player.id}`, JSON.stringify(player), "EX", 15]);
    await redisCommand(["ZADD", "grasslands:players", player.updatedAt, player.id]);
  } else memoryPlayers.set(player.id, player);
}

const playerDistance = (a: PlayerState, b: PlayerState) => Math.hypot(
  a.position[0] - b.position[0], a.position[1] - b.position[1], a.position[2] - b.position[2],
);

export async function POST(request: Request) {
  let input: unknown;
  try { input = await request.json(); } catch { return Response.json({ error: "Invalid JSON." }, { status: 400 }); }
  if (!validPlayer(input)) return Response.json({ error: "Invalid player state." }, { status: 400 });
  const now = Date.now();
  const previous = await getPlayer(input.id);
  const respawning = Boolean(previous?.dead && input.respawn);
  const player: PlayerState = {
    ...input,
    position: input.position.map((value) => Math.max(-100000, Math.min(100000, value))) as [number, number, number],
    health: respawning ? 100 : previous?.dead ? 0 : Math.max(0, Math.min(100, input.health ?? 100, previous?.health ?? 100)),
    dead: respawning ? false : previous?.dead || input.dead || (input.health ?? 100) <= 0,
    updatedAt: now,
    lastAttackAt: previous?.lastAttackAt,
  };
  if (!player.dead && input.attack && now - (player.lastAttackAt ?? 0) >= 100) {
    const target = await getPlayer(input.attack.targetId);
    const maxRange = player.heldItem === "AK-47" ? 50 : player.heldItem === "Starburst Bomb" ? 6 : 3.2;
    if (target && !target.dead && target.id !== player.id && playerDistance(player, target) <= maxRange) {
      target.health = Math.max(0, (target.health ?? 100) - Math.max(1, Math.min(100, Math.floor(input.attack.damage))));
      target.dead = target.health === 0;
      target.updatedAt = now;
      await savePlayer(target);
      player.lastAttackAt = now;
    }
  }
  await savePlayer(player);
  return Response.json({ self: player, players: (await listPlayers(now)).filter((entry) => entry.id !== player.id), durable: Boolean(redisUrl && redisToken) });
}
