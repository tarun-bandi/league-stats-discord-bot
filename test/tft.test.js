import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { COMMANDS } from "../src/commands.js";
import { tftCommand } from "../src/tft.js";
import { checkRiotCooldown } from "../src/data-cache.js";
import { linkPlayerAccount } from "../src/player-profiles.js";
import { saveProfile } from "../src/preferences.js";
import { envFixture, interaction, stateFixture, subcommand, testDb, tracker } from "./helpers/db.js";

const command = (options = {}, extra = {}) => subcommand("tft", "leaderboard", options, extra);
const tftEnv = (db) => ({ ...envFixture(db), RIOT_TFT_API_KEY: "tft-test-credential" });
const rank = (tier, division, leaguePoints, queueType = "RANKED_TFT") => ({ tier, rank: division, leaguePoints, queueType });

function mockTft(t, env, entries, { requests = [], replies = [], reject, accountOverride } = {}) {
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "discord.com") {
      replies.push(JSON.parse(init.body));
      return Response.json({ id: "100" });
    }
    requests.push(url);
    assert.equal(init.headers["X-Riot-Token"], env.RIOT_TFT_API_KEY);
    assert.equal(url.searchParams.size, 0, "the TFT credential is never sent in the query");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    if (reject) {
      const status = reject(url);
      if (status) return new Response(null, { status, headers: { "Retry-After": "60" } });
    }
    if (url.hostname === "americas.api.riotgames.com") {
      assert.match(url.pathname, /^\/riot\/account\/v1\/accounts\/by-riot-id\//);
      const [gameName, tagLine] = url.pathname.split("/").slice(-2).map(decodeURIComponent);
      return Response.json({ puuid: `tft-${gameName}`, gameName, tagLine, ...accountOverride?.(gameName) });
    }
    assert.equal(url.hostname, "na1.api.riotgames.com");
    assert.match(url.pathname, /^\/tft\/league\/v1\/by-puuid\/tft-/);
    const name = decodeURIComponent(url.pathname.split("/").at(-1)).slice(4);
    return Response.json(entries[name] ?? []);
  });
}

async function signedRun(interaction, env) {
  const key = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const body = JSON.stringify(interaction), timestamp = String(Math.floor(Date.now() / 1000));
  const signature = Buffer.from(await crypto.subtle.sign("Ed25519", key.privateKey, new TextEncoder().encode(timestamp + body))).toString("hex");
  const pending = [];
  const response = await worker.fetch(new Request("https://worker.test/", { method: "POST", body, headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp } }),
    { ...env, DISCORD_PUBLIC_KEY: Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex") }, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  return response.json();
}

test("TFT groups linked accounts by best official tier and LP without mixing queues or writing League state", async (t) => {
  const state = stateFixture(), requests = [];
  state.roster_version = 2;
  state.additional_summoners.d = tracker("Paused", { monitor_paused: true });
  state.additional_summoners.e = tracker("Archived", { removed_at: "2026-12-01T00:00:00Z" });
  linkPlayerAccount(state, state, "Alex_Main");
  linkPlayerAccount(state, state.additional_summoners.b, "Alex_Main");
  const db = testDb(state), env = tftEnv(db);
  mockTft(t, env, {
    Test: [rank("GOLD", "I", 90), rank("MASTER", "I", 200, "RANKED_TFT_DOUBLE_UP"), rank("CHALLENGER", "I", 999, "RANKED_SOLO_5x5")],
    Other: [rank("PLATINUM", "IV", 10)],
    Third: [rank("GOLD", "I", 95)],
  }, { requests });
  const ranked = await tftCommand(command(), env);
  assert.equal(ranked.embeds[0].title, "TFT leaderboard — Ranked");
  assert.equal(ranked.embeds[0].fields[0].value, "**1. Alex\\_Main** — PLATINUM IV • 10 LP\n↳ Other#NA1 — PLATINUM IV • 10 LP\n↳ Test#NA1 — GOLD I • 90 LP\n**2. Third#NA1** — GOLD I • 95 LP");
  assert.deepEqual(ranked.allowed_mentions, { parse: [] });
  assert.equal(requests.length, 6);
  const doubleUp = await tftCommand(command({ queue: "double_up" }), env);
  assert.equal(doubleUp.embeds[0].title, "TFT leaderboard — Double Up");
  assert.match(doubleUp.embeds[0].fields[0].value, /MASTER • 200 LP/);
  assert.match(doubleUp.embeds[0].fields[0].value, /Other#NA1 — Unranked/);
  assert.equal(doubleUp.embeds[0].fields.find((f) => f.name === "Unranked").value, "Third#NA1");
  assert.equal(requests.length, 6, "both queues reuse the same short-lived TFT cache");
  assert.deepEqual(JSON.parse(db.sqlite.prepare("SELECT state_json FROM monitor_state").get().state_json), state);
});

test("TFT distinguishes partial failures from unranked and never labels an identity mismatch as the linked person", async (t) => {
  const state = stateFixture();
  linkPlayerAccount(state, state, "Alex");
  const env = tftEnv(testDb(state)), requests = [];
  mockTft(t, env, {}, {
    requests, reject: (url) => url.pathname.endsWith("tft-Other") ? 503 : null,
    accountOverride: (gameName) => gameName === "Test" ? { gameName: "Different" } : null,
  });
  const payload = await tftCommand(command(), env);
  const embed = payload.embeds[0];
  assert.match(embed.title, /incomplete/);
  assert.equal(embed.fields.find((f) => f.name === "Unranked").value, "Third#NA1");
  assert.match(embed.fields.find((f) => f.name === "Could not load").value, /Alex — Test#NA1: Riot did not confirm/);
  assert.ok(!requests.some((url) => url.pathname.endsWith("tft-Test")));
});

test("TFT rejects wrong guild, unconfigured and reused League keys before external requests", async (t) => {
  const env = tftEnv(testDb(stateFixture()));
  const network = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network"); });
  await assert.rejects(tftCommand(command({}, { guild_id: "elsewhere" }), env), /configured tracking server/);
  await assert.rejects(tftCommand(command(), { ...env, RIOT_TFT_API_KEY: undefined }), /own Riot API credential/);
  await assert.rejects(tftCommand(command(), { ...env, RIOT_TFT_API_KEY: env.RIOT_API_KEY }), /own Riot API credential/);
  await assert.rejects(tftCommand(command({ queue: "ARAM" }), env), /Ranked or Double Up/);
  assert.equal(network.mock.callCount(), 0);
  assert.equal(env.MONITOR_DB.queries, 0);
});

test("TFT credential errors and rate limits do not affect League", async (t) => {
  const env = tftEnv(testDb(stateFixture())), requests = [];
  let status = 403;
  mockTft(t, env, {}, { requests, reject: () => status });
  await assert.rejects(tftCommand(command(), env), /TFT credential is invalid/);
  assert.equal(requests.length, 2, "bad credential stops after the first batch");
  status = 429;
  await assert.rejects(tftCommand(command(), env), /rate-limiting TFT/);
  const count = requests.length;
  await assert.rejects(tftCommand(command(), env), /rate-limiting TFT/);
  assert.equal(requests.length, count, "the TFT cooldown prevents repeated network calls");
  await assert.doesNotReject(checkRiotCooldown(env, "https://americas.api.riotgames.com/riot/account/v1/accounts/by-puuid/Test"));
});

test("signed Discord commands use saved privacy, support an explicit override, and fail privately if TFT is not configured", async (t) => {
  const env = tftEnv(testDb(stateFixture())), replies = [];
  mockTft(t, env, { Test: [rank("MASTER", "I", 120)], Other: [rank("MASTER", "I", 120)] }, { replies });
  await saveProfile(interaction("profile"), env, { private: true, region: "euw", mode: 420 });
  const hidden = await signedRun(command(), env);
  assert.equal(hidden.type, 5);
  assert.equal(hidden.data.flags, 64);
  assert.match(replies.at(-1).embeds[0].fields[0].value, /\*\*1\. Other#NA1\*\*.*\n\*\*1\. Test#NA1\*\*/);
  assert.equal((await signedRun(command({ private: false }), env)).data.flags, undefined);
  const noKey = await signedRun(command(), { ...env, RIOT_TFT_API_KEY: undefined });
  assert.equal(noKey.type, 4);
  assert.equal(noKey.data.flags, 64);
  assert.match(noKey.data.content, /own Riot API credential/);
  assert.equal(COMMANDS.find((c) => c.name === "tft").options[0].name, "leaderboard");
});
