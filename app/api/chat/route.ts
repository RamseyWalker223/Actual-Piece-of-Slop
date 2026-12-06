import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

type OpenAIResponse = { output?: Array<{ content?: Array<{ type?: string; text?: string }> }>; output_text?: string; usage?: Record<string, number>; error?: { message?: string } };
type SourceEdit = { search: string; replace: string };
type GeneratedPatch = { name: string; summary: string; edits: SourceEdit[] };
type GitHubFile = { content: string; encoding: string; sha: string };

const liveSourcePath = "components/GrasslandsGame.live.tsx";
const githubRepository = process.env.GITHUB_REPOSITORY || "RamseyWalker223/Actual-Piece-of-Slop";
const githubBranch = process.env.GITHUB_BRANCH || "main";

function responseText(data: OpenAIResponse): string {
  if (data.output_text?.trim()) return data.output_text.trim();
  return (data.output ?? []).flatMap((item) => item.content ?? []).filter((item) => item.type === "output_text" && item.text).map((item) => item.text).join("\n").trim();
}

async function githubRequest(resource: string, init?: RequestInit): Promise<Response> {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("Add GITHUB_TOKEN to the Vercel project with Contents read/write access.");
  return fetch(`https://api.github.com${resource}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2026-03-10",
      ...init?.headers,
    },
    cache: "no-store",
  });
}

async function readProductionSource(): Promise<{ source: string; sha: string }> {
  const response = await githubRequest(`/repos/${githubRepository}/contents/${liveSourcePath}?ref=${encodeURIComponent(githubBranch)}`);
  if (!response.ok) throw new Error(`GitHub could not read the live source (${response.status}).`);
  const file = await response.json() as GitHubFile;
  if (file.encoding !== "base64" || !file.content || !file.sha) throw new Error("GitHub returned an invalid source file.");
  return { source: Buffer.from(file.content.replace(/\s/g, ""), "base64").toString("utf8"), sha: file.sha };
}

function generateUpdatedSource(patch: GeneratedPatch, original: string): string {
  let updated = original;
  if (!Array.isArray(patch.edits) || patch.edits.length < 1 || patch.edits.length > 16) throw new Error("Invalid edit count.");
  for (const edit of patch.edits) {
    if (!edit.search || edit.search.length > 12000 || edit.replace.length > 24000) throw new Error("Invalid edit size.");
    const first = updated.indexOf(edit.search);
    if (first < 0 || updated.indexOf(edit.search, first + edit.search.length) >= 0) throw new Error("An edit target was missing or ambiguous.");
    updated = `${updated.slice(0, first)}${edit.replace}${updated.slice(first + edit.search.length)}`;
  }
  if (!updated.includes("export default function GrasslandsGame")) throw new Error("The generated game entry point is invalid.");
  return updated;
}

async function applyLocalPatch(patch: GeneratedPatch, original: string, updated: string): Promise<string> {
  const livePath = path.join(process.cwd(), liveSourcePath);
  const patchDirectory = path.join(process.cwd(), "mods", "patches");
  await mkdir(patchDirectory, { recursive: true });
  const id = `${Date.now()}-${patch.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "game-change"}`;
  await writeFile(path.join(patchDirectory, `${id}.before.tsx`), original, "utf8");
  await writeFile(path.join(patchDirectory, `${id}.json`), JSON.stringify(patch, null, 2), "utf8");
  await writeFile(livePath, updated, "utf8");
  return id;
}

async function commitProductionPatch(patch: GeneratedPatch, updated: string, sha: string): Promise<string> {
  const response = await githubRequest(`/repos/${githubRepository}/contents/${liveSourcePath}`, {
    method: "PUT",
    body: JSON.stringify({
      message: `AI world change: ${patch.name.slice(0, 72)}`,
      content: Buffer.from(updated, "utf8").toString("base64"),
      sha,
      branch: githubBranch,
    }),
  });
  const data = await response.json() as { commit?: { sha?: string }; message?: string };
  if (!response.ok) throw new Error(data.message || `GitHub rejected the source update (${response.status}).`);
  return data.commit?.sha || "committed";
}

export async function GET() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) return Response.json({ configured: false, authenticated: false, canPush: false });
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2026-03-10" };
  const [userResponse, repositoryResponse] = await Promise.all([
    fetch("https://api.github.com/user", { headers, cache: "no-store" }),
    fetch(`https://api.github.com/repos/${githubRepository}`, { headers, cache: "no-store" }),
  ]);
  const user = await userResponse.json() as { login?: string };
  const repository = await repositoryResponse.json() as { permissions?: { push?: boolean } };
  return Response.json({
    configured: true,
    authenticated: userResponse.ok,
    login: userResponse.ok ? user.login ?? null : null,
    repositoryAccessible: repositoryResponse.ok,
    canPush: repositoryResponse.ok && repository.permissions?.push === true,
  });
}

export async function POST(request: Request) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return Response.json({ error: "Add OPENAI_API_KEY to .env.local, then restart the development server." }, { status: 503 });
  let prompt = "";
  try { const body = await request.json() as { prompt?: unknown }; prompt = typeof body.prompt === "string" ? body.prompt.trim() : ""; }
  catch { return Response.json({ error: "The request body must be valid JSON." }, { status: 400 }); }
  if (!prompt || prompt.length > 1600) return Response.json({ error: "Enter a prompt between 1 and 1,600 characters." }, { status: 400 });

  const production = process.env.NODE_ENV !== "development";
  let source: string;
  let sourceSha = "";
  try {
    if (production) ({ source, sha: sourceSha } = await readProductionSource());
    else source = await readFile(path.join(process.cwd(), liveSourcePath), "utf8");
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "The active game source could not be loaded." }, { status: 503 });
  }
  const sourceContext = `--- ACTIVE GAME: ${liveSourcePath} ---\n${source}`;
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: process.env.OPENAI_MOD_MODEL || "gpt-6.2-sol",
      input: [
        { role: "developer", content: [{ type: "input_text", text: `You are the coding agent for a live Next.js raw-WebGL game. Implement the player's request by returning exact, minimal search-and-replace edits for components/GrasslandsGame.live.tsx. The search text must be copied verbatim from the active source and occur exactly once. Preserve existing features. You may add WebGL geometry, items, mechanics, UI, and persistence calls. All changes must remain valid strict TypeScript/React. Do not edit the immutable base backup.

MANDATORY INTEGRATION CHECKLIST FOR EVERY NEW ITEM:
1. Define a unique Item instance and code-built WebGL model before HOTBAR_ITEMS and ITEM_CATALOG.
2. Register it in ITEM_CATALOG so search and inventory can discover it. Add it to HOTBAR_ITEMS only as a default; remember saved hotbar state loads later and can replace defaults.
3. Ensure saved-state hydration recognizes the exact stable item name. Never assume changing HOTBAR_ITEMS alone makes a new item visible to an existing save.
4. Ensure itemModels creates its mesh, the held-item renderer displays it, and cleanup deletes its buffer.
5. Add a reachable input/action branch before generic placement or punching branches, plus any update/render loop behavior it needs.
6. Add inventory/hotbar icon styling that works inside .inventory-catalog, .inventory-grid, .inventory-hotbar, and .hotbar-item-icon contexts.
7. Keep all state used by event handlers in refs or the long-lived WebGL effect closure; do not rely on stale React render values.
8. Verify null/empty saved-state compatibility, existing-save migration, and strict TypeScript syntax. Do not merely define the item: trace registration -> saved-state restoration -> selection -> input -> simulation -> rendering -> cleanup.
9. All placeable items must use the existing generic placedItems persistence path. Save the stable Item.name, position, durability, and optional JSON-safe metadata. Never add an item-specific positions array or special-case the game-state schema; data/block-positions.json must remain able to store future items without code changes.
10. Every mob you create must have a reachable death path and drop at least one collectible item when killed. Fully implement the dropped item's model, collection behavior, inventory/catalog registration when applicable, and persistence using the game's existing generic systems; never create a mob that simply disappears without a drop.

${sourceContext}` }] },
        { role: "user", content: [{ type: "input_text", text: prompt }] },
      ],
      text: { format: { type: "json_schema", name: "source_patch", strict: true, schema: {
        type: "object", additionalProperties: false, required: ["name", "summary", "edits"],
        properties: {
          name: { type: "string" }, summary: { type: "string" },
          edits: { type: "array", minItems: 1, maxItems: 16, items: { type: "object", additionalProperties: false, required: ["search", "replace"], properties: { search: { type: "string" }, replace: { type: "string" } } } },
        },
      } } },
      reasoning: { effort: "low" }, max_output_tokens: 6000, store: false,
    }),
  });
  const data = await response.json() as OpenAIResponse;
  if (!response.ok) return Response.json({ error: data.error?.message || "The OpenAI request failed." }, { status: response.status });
  try {
    const generated = JSON.parse(responseText(data)) as GeneratedPatch;
    const updated = generateUpdatedSource(generated, source);
    const patchId = production
      ? await commitProductionPatch(generated, updated, sourceSha)
      : await applyLocalPatch(generated, source, updated);
    const deploymentMessage = production
      ? "Committed the change to GitHub. Vercel is rebuilding the game; refresh in about 15 seconds."
      : "Updated the live game source. Next.js is rebuilding it now.";
    return Response.json({ reply: `${generated.summary}\n\n${deploymentMessage}`, patchId, usage: data.usage ?? null });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? `The generated change was not applied: ${error.message}` : "The generated change could not be applied." }, { status: 422 });
  }
}
