type Vector3 = [number, number, number];
type PlayerState = { id: string; position: Vector3; yaw: number; pitch: number; health: number; tokens: number; heldItem: string | null; dead: boolean; updatedAt: number; lastAttackAt?: number };
type TokenDrop = { id: string; position: Vector3; amount: number; createdAt: number };
type Attack = { targetId: string; damage: number; nonce: string };
type PlayerSession = { position: Vector3; yaw: number; pitch: number; health: number; tokens: number; inventory: string[]; hotbar: Array<string | null> };
type PlayerInput = Omit<PlayerState, "dead" | "updatedAt" | "lastAttackAt"> & { inventory: string[]; hotbar: Array<string | null>; respawn?: boolean; attack?: Attack };

const memoryPlayers = new Map<string, PlayerState>();
const memoryDrops = new Map<string, TokenDrop>();
const memorySessions = new Map<string, PlayerSession>();
const redisUrl = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const PLAYER_TTL_MS = 10_000;
const DROP_TTL_MS = 3_600_000;
const MINIMUM_DEATH_DROP = 5;
const validVector = (value: unknown): value is Vector3 => Array.isArray(value) && value.length === 3 && value.every((part) => typeof part === "number" && Number.isFinite(part));
const validId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{8,80}$/.test(value);

function validPlayer(value: unknown): value is PlayerInput {
  if (!value || typeof value !== "object") return false;
  const player = value as Partial<PlayerInput>;
  const attack = player.attack;
  return validId(player.id) && validVector(player.position)
    && typeof player.yaw === "number" && Number.isFinite(player.yaw)
    && typeof player.pitch === "number" && Number.isFinite(player.pitch)
    && typeof player.health === "number" && Number.isFinite(player.health)
    && typeof player.tokens === "number" && Number.isFinite(player.tokens)
    && (player.heldItem === null || (typeof player.heldItem === "string" && player.heldItem.length <= 80))
    && Array.isArray(player.inventory) && player.inventory.length <= 27 && player.inventory.every((item) => typeof item === "string" && item.length <= 80)
    && Array.isArray(player.hotbar) && player.hotbar.length === 9 && player.hotbar.every((item) => item === null || (typeof item === "string" && item.length <= 80))
    && (attack === undefined || Boolean(attack && validId(attack.targetId) && typeof attack.damage === "number"
      && Number.isFinite(attack.damage) && typeof attack.nonce === "string" && attack.nonce.length <= 80));
}

const distance = (a: Vector3, b: Vector3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const clampPosition = (position: Vector3): Vector3 => position.map((part) => Math.max(-100000, Math.min(100000, part))) as Vector3;

async function redisCommand(command: Array<string | number>) {
  const response = await fetch(redisUrl as string, {
    method: "POST", headers: { Authorization: `Bearer ${redisToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(command), cache: "no-store",
  });
  if (!response.ok) throw new Error("Redis request failed.");
  return response.json() as Promise<{ result?: unknown }>;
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

async function getSession(id: string): Promise<PlayerSession | null> {
  if (redisUrl && redisToken) {
    const value = (await redisCommand(["GET", `grasslands:session:${id}`])).result;
    try { return value ? JSON.parse(String(value)) as PlayerSession : null; } catch { return null; }
  }
  return memorySessions.get(id) ?? null;
}

async function saveSession(id: string, session: PlayerSession) {
  if (redisUrl && redisToken) await redisCommand(["SET", `grasslands:session:${id}`, JSON.stringify(session)]);
  else memorySessions.set(id, session);
}

async function saveDrop(drop: TokenDrop) {
  if (redisUrl && redisToken) {
    await redisCommand(["SET", `grasslands:drop:${drop.id}`, JSON.stringify(drop), "EX", 3600]);
    await redisCommand(["ZADD", "grasslands:drops", drop.createdAt, drop.id]);
  } else memoryDrops.set(drop.id, drop);
}

async function removeDrop(id: string) {
  if (redisUrl && redisToken) {
    await redisCommand(["DEL", `grasslands:drop:${id}`]);
    await redisCommand(["ZREM", "grasslands:drops", id]);
  } else memoryDrops.delete(id);
}

async function listPlayers(now: number): Promise<PlayerState[]> {
  if (redisUrl && redisToken) {
    await redisCommand(["ZREMRANGEBYSCORE", "grasslands:players", 0, now - PLAYER_TTL_MS]);
    const ids = (await redisCommand(["ZRANGE", "grasslands:players", 0, -1])).result;
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const values = (await redisCommand(["MGET", ...ids.map((id) => `grasslands:player:${String(id)}`)])).result;
    return Array.isArray(values) ? values.flatMap((value) => {
      try { return value ? [JSON.parse(String(value)) as PlayerState] : []; } catch { return []; }
    }) : [];
  }
  for (const [id, player] of memoryPlayers) if (now - player.updatedAt > PLAYER_TTL_MS) memoryPlayers.delete(id);
  return [...memoryPlayers.values()];
}

async function listDrops(now: number): Promise<TokenDrop[]> {
  if (redisUrl && redisToken) {
    await redisCommand(["ZREMRANGEBYSCORE", "grasslands:drops", 0, now - DROP_TTL_MS]);
    const ids = (await redisCommand(["ZRANGE", "grasslands:drops", 0, -1])).result;
    if (!Array.isArray(ids) || ids.length === 0) return [];
    const values = (await redisCommand(["MGET", ...ids.map((id) => `grasslands:drop:${String(id)}`)])).result;
    return Array.isArray(values) ? values.flatMap((value) => {
      try { return value ? [JSON.parse(String(value)) as TokenDrop] : []; } catch { return []; }
    }) : [];
  }
  for (const [id, drop] of memoryDrops) if (now - drop.createdAt > DROP_TTL_MS) memoryDrops.delete(id);
  return [...memoryDrops.values()];
}

export async function POST(request: Request) {
  let input: unknown;
  try { input = await request.json(); } catch { return Response.json({ error: "Invalid JSON." }, { status: 400 }); }
  if (!validPlayer(input)) return Response.json({ error: "Invalid player state." }, { status: 400 });
  const now = Date.now();
  const previous = await getPlayer(input.id);
  const savedSession = previous ? null : await getSession(input.id);
  const restoringSession = !previous && Boolean(savedSession);
  const respawning = Boolean(previous?.dead && input.respawn);
  const player: PlayerState = {
    id: input.id, position: restoringSession ? clampPosition(savedSession!.position) : clampPosition(input.position),
    yaw: restoringSession ? savedSession!.yaw : input.yaw, pitch: restoringSession ? savedSession!.pitch : input.pitch,
    health: restoringSession ? savedSession!.health : previous?.dead && !respawning ? 0 : respawning ? 100 : Math.max(0, Math.min(previous?.health ?? 100, input.health, 100)),
    tokens: restoringSession ? savedSession!.tokens : previous?.dead && !respawning ? 0 : Math.max(0, Math.floor(input.tokens)),
    heldItem: input.heldItem, dead: restoringSession ? savedSession!.health <= 0 : previous?.dead && !respawning ? true : input.health <= 0,
    updatedAt: now, lastAttackAt: previous?.lastAttackAt,
  };

  if (player.dead && !previous?.dead && !restoringSession) {
    await saveDrop({ id: `drop_${crypto.randomUUID().replaceAll("-", "")}`, position: [player.position[0], 0.45, player.position[2]], amount: Math.max(MINIMUM_DEATH_DROP, player.tokens), createdAt: now });
    player.tokens = 0;
  }

  if (!player.dead && input.attack && now - (player.lastAttackAt ?? 0) >= 100) {
    const target = await getPlayer(input.attack.targetId);
    const maxRange = player.heldItem === "AK-47" ? 50 : player.heldItem === "Starburst Bomb" ? 6 : 3.2;
    if (target && !target.dead && target.id !== player.id && distance(player.position, target.position) <= maxRange) {
      const damage = Math.max(1, Math.min(100, Math.floor(input.attack.damage)));
      target.health = Math.max(0, target.health - damage);
      target.updatedAt = now;
      if (target.health === 0) {
        target.dead = true;
        await saveDrop({ id: `drop_${crypto.randomUUID().replaceAll("-", "")}`, position: [target.position[0], 0.45, target.position[2]], amount: Math.max(MINIMUM_DEATH_DROP, target.tokens), createdAt: now });
        target.tokens = 0;
      }
      await savePlayer(target);
      const targetSession = await getSession(target.id);
      await saveSession(target.id, {
        position: target.position, yaw: target.yaw, pitch: target.pitch, health: target.health, tokens: target.tokens,
        inventory: targetSession?.inventory ?? [], hotbar: targetSession?.hotbar ?? Array(9).fill(null),
      });
      player.lastAttackAt = now;
    }
  }

  for (const drop of await listDrops(now)) {
    if (!player.dead && distance(player.position, drop.position) < 1.1) {
      player.tokens += drop.amount;
      await removeDrop(drop.id);
    }
  }
  await savePlayer(player);
  const session: PlayerSession = {
    position: player.position, yaw: player.yaw, pitch: player.pitch, health: player.health, tokens: player.tokens,
    inventory: restoringSession ? savedSession!.inventory : input.inventory,
    hotbar: restoringSession ? savedSession!.hotbar : input.hotbar,
  };
  await saveSession(player.id, session);
  const players = await listPlayers(now);
  return Response.json({ self: { ...player, inventory: session.inventory, hotbar: session.hotbar }, sessionRestored: restoringSession, players: players.filter((entry) => entry.id !== player.id), drops: await listDrops(now), durable: Boolean(redisUrl && redisToken) });
}
