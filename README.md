# Endless Grasslands

A small first-person game rendered with raw WebGL inside a Next.js website. The
world is an endless procedurally generated grass plane with mouse-look, walking,
jumping, distance fog, grass detail, and a placeholder cylinder mob that follows
the player. Punching the mob at close range kills it and drops an API token,
which increases the counter in the top-right when collected.

Multiplayer presence synchronizes player position and camera direction through
`/api/multiplayer`; remote players render as code-built humanoid skins. Local
development uses an in-memory presence fallback. For reliable Vercel
multiplayer, connect Upstash Redis and provide either the `KV_REST_API_*` or
`UPSTASH_REDIS_REST_*` URL and token variables.

## Run the website

```sh
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The game starts
immediately; click anywhere in the world to capture the mouse for free-look.

To enable the in-world ChatGPT computer, copy `.env.example` to `.env.local`,
add your OpenAI API key, and restart the development server. The key is read
only by the server-side route and is never sent to the browser.

World prompts include the base game source as context. ChatGPT returns a
validated source patch for `components/GrasslandsGame.live.tsx`. Next.js hot
reload rebuilds that live copy while `components/GrasslandsGame.base.tsx`
remains an untouched backup. Patch history and before-images are stored under
`mods/patches`. In production, add `GITHUB_TOKEN` with repository Contents
read/write access. The server commits the live source patch to `main`, which
triggers the connected Vercel project to rebuild. `GITHUB_REPOSITORY` and
`GITHUB_BRANCH` can override the defaults in `.env.example`.

Source patches default to `gpt-6.2-sol` with low reasoning for faster
iteration. Set `OPENAI_MOD_MODEL` only if you want to use a different model.

The live world saves player position, placed items and their durability, mob
state, token drops, and the API-token balance to `data/game-state.json` through
the `/api/game-state` route.

All persistent placed objects are also stored in `data/block-positions.json`.
Its generic records use an item name, position, durability, and optional
JSON-safe metadata, so newly generated item types require no schema changes.

## Controls

- **W A S D** — move
- **Mouse** — look around
- **Left click** — punch
- **Left click near computer** — open ChatGPT
- **1–9** — select a hotbar slot
- **Left click with an item** — damage a targeted mob or place it on the ground
- **Space** — jump
- **Escape** — release the mouse / pause

## Production build

```sh
npm run build
npm start
```

The original native C++/OpenGL version remains in `src/main.cpp` and can still
be built with CMake if desired.

Each mob token pickup adds 500 prompt tokens to the in-game balance. The chat
composer estimates prompt cost while you type and shows the remaining balance.

Items define damage, strength, durability, and world size. Inventory item types
are unlimited: placing one creates a fresh world object at full durability.
Select the empty-hand slot and hit a placed object to damage that individual
object; its strength reduces the durability damage. Placed items have collision,
and aiming at one with an item equipped stacks the next item directly on top.
