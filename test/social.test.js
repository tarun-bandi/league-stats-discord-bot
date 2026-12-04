import test from "node:test";
import assert from "node:assert/strict";
import worker, { autocompleteResponse } from "../src/index.js";
import { createSocial, updateSocial, resolveSocial, rankPlayers, renderLeaderboard, renderLeaderboardCard, leaderboardBreakdown, playerStats, loadRoster } from "../src/social.js";
import { readRecord, leaseRecord, releaseRecord, writeRecord } from "../src/store.js";
import { profileCommand } from "../src/features.js";
import { COMMANDS } from "../src/commands.js";
import { linkPlayerAccount } from "../src/player-profiles.js";
import { groupLeaderboardRows, leaderboardSample } from "../src/leaderboard-sample.js";
import { testDb, stateFixture, envFixture, interaction, subcommand, game, tracker } from "./helpers/db.js";

function mockPlayers(t, { count = 30, fail = () => false, onRequest = () => {} } = {}) {
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    onRequest(url, init);
    if (url.hostname === "discord.com") return Response.json({ id: "999" });
    if (fail(url)) return new Response(null, { status: 503 });
    if (url.pathname.includes("accounts/by-riot-id")) {
      const name = decodeURIComponent(url.pathname.split("/").at(-2));
      return Response.json({ puuid: name, gameName: name, tagLine: "NA1" });
    }
    if (url.pathname.endsWith("/ids")) {
      const name = decodeURIComponent(url.pathname.split("/").at(-2));
      return Response.json(Array.from({ length: Math.min(count, Number(url.searchParams.get("count"))) }, (_, i) => `NA1_${name}_${i}`));
    }
    const [, name, index] = url.pathname.split("/").at(-1).split("_");
    return Response.json(game(`${name}_${index}`, "Zed", name, Number(index) % 2 === 0));
  });
}
const service = (env) => ({ load: async (query, window) => {
  try { return { player: await playerStats(query, env, window, 30) }; }
  catch (error) { return { error: error.message }; }
} });
const cardId = (payload) => payload.components[0].components[0].custom_id;
const click = (payload, extra = {}) => interaction("", {}, { type: 3, data: { custom_id: cardId(payload) }, ...extra });
const detailsClick = (payload, extra = {}) => click(payload, { data: { custom_id: payload.components[0].components.find((button) => button.label === "Account breakdown").custom_id }, ...extra });
const viewFor = (db, payload) => readRecord(db, cardId(payload).split(":").slice(0, 2).join(":"));
const parseReply = (init) => JSON.parse(init.body instanceof FormData ? init.body.get("payload_json") : init.body);

async function signedRun(command, env) {
  const key = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const body = JSON.stringify(command), timestamp = String(Math.floor(Date.now() / 1000));
  const signature = Buffer.from(await crypto.subtle.sign("Ed25519", key.privateKey, new TextEncoder().encode(timestamp + body))).toString("hex");
  const pending = [];
  const response = await worker.fetch(new Request("https://worker.test/", { method: "POST", body, headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp } }),
    { ...env, DISCORD_PUBLIC_KEY: Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex") }, { waitUntil: (p) => pending.push(p), exports: { LeaderboardPlayer: service(env) } });
  await Promise.all(pending);
  return response.json();
}

test("leaderboard qualification, missing metrics, deterministic ties and competition ranks", () => {
  const rows = [{ name: "B", games: 5, winRate: 60 }, { name: "A", games: 10, winRate: 60 }, { name: "C", games: 5, winRate: 40 }, { name: "D", games: 1, winRate: 100 }, { name: "E", games: 5, winRate: null }];
  assert.deepEqual(rankPlayers(rows, "winRate", 5).map((p) => [p.name, p.position]), [["A", 1], ["B", 1], ["C", 3]]);
});

test("leaderboard automatically loads the active roster with a fixed window and no per-player controls", async (t) => {
  const state = stateFixture(); state.roster_version = 2; state.additional_summoners.c.monitor_paused = true;
  state.additional_summoners.d = tracker("Archived", { removed_at: "2026-09-01" });
  const db = testDb(state), env = envFixture(db), requests = [];
  mockPlayers(t, { onRequest: (url) => requests.push(url) });
  const payload = await createSocial(interaction("leaderboard", { region: "euw", mode: 420, days: 10 }), env, service(env));
  const view = JSON.parse(db.sqlite.prepare("SELECT payload FROM bot_records WHERE record_key LIKE 'social:%'").get().payload);
  assert.deepEqual(view.roster, ["Test#NA1", "Other#NA1"]);
  assert.equal(view.query.region, "na"); assert.doesNotMatch(payload.embeds[0].title, /incomplete/);
  assert.equal(view.players.length, 2); assert.ok(view.players.every((p) => p.games === 30 && p.hours === 15));
  assert.deepEqual(payload.components[0].components.map((b) => b.label), ["Account breakdown"]);
  assert.equal(payload.embeds[0].image.url, "attachment://league-scorecard.png");
  assert.deepEqual([...payload.files[0].data.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(requests.filter((url) => url.pathname.endsWith("/ids")).every((url) => url.searchParams.get("endTime") === String(view.endTime) && url.searchParams.get("queue") === "420"));
  assert.deepEqual(JSON.parse(db.sqlite.prepare("SELECT state_json FROM monitor_state").get().state_json), state);
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
});

test("leaderboard combines a person's accounts and reranks after retrying a missing account", async () => {
  const state = stateFixture(), attempts = [];
  linkPlayerAccount(state, state, "Alex_Main");
  linkPlayerAccount(state, state.additional_summoners.b, "Alex_Main");
  const db = testDb(state), env = envFixture(db);
  let fail = true;
  const rpc = { load: async ({ summoner }) => {
    attempts.push(summoner);
    if (summoner === "Other#NA1" && fail) return { error: "Unavailable" };
    const [puuid] = summoner.split("#");
    const games = puuid === "Third" ? 1 : puuid === "Test" ? 6 : 2;
    const wins = puuid === "Test" ? 4 : 0;
    return { player: { name: summoner, riotId: summoner, puuid, games, wins, losses: games - wins, winRate: wins / games * 100 } };
  } };
  const initial = await createSocial(interaction("leaderboard"), env, rpc);
  const fields = (await leaderboardBreakdown(detailsClick(initial), env)).embeds[0].fields;
  assert.ok(fields.find((f) => f.name === "Provisional standings").value.includes("1. Alex\\_Main — Test#NA1"));
  assert.ok(fields.find((f) => f.name === "Could not load").value.includes("Alex\\_Main — Other#NA1"));
  assert.match(fields.find((f) => f.name === "Not qualified").value, /^Third#NA1/);
  state.player_profiles[state.player_profile_id].name = "Alex";
  db.sqlite.prepare("UPDATE monitor_state SET state_json=?").run(JSON.stringify(state));
  attempts.length = 0;
  fail = false;
  const retry = await updateSocial(click(initial), env, rpc);
  assert.deepEqual(attempts, ["Other#NA1"]);
  const full = (await leaderboardBreakdown(detailsClick(retry), env)).embeds[0].fields;
  const standings = full.find((f) => f.name === "Standings").value;
  assert.equal(standings, "**1. Alex** — 50.0% • 4W–4L (8g)\n↳ Test#NA1 (6g) · 4W–2L\n↳ Other#NA1 (2g) · 0W–2L");
  assert.doesNotMatch(full.find((f) => f.name === "Not qualified").value, /Other#NA1/);
  assert.deepEqual(retry.allowed_mentions, { parse: [] });
});

test("combined games meet the minimum even when neither account would qualify on its own", async (t) => {
  const state = stateFixture();
  linkPlayerAccount(state, state, "Alex");
  linkPlayerAccount(state, state.additional_summoners.b, "Alex");
  linkPlayerAccount(state, state.additional_summoners.c, "Sam");
  const env = envFixture(testDb(state));
  mockPlayers(t, { count: 3 });
  const payload = await createSocial(interaction("leaderboard", { metric: "kda" }), env, service(env));
  const fields = (await leaderboardBreakdown(detailsClick(payload), env)).embeds[0].fields;
  assert.equal(fields.find((f) => f.name === "Standings").value, "**1. Alex** — 4.00 • 4W–2L (6g)\n↳ Test#NA1 (3g) · 2W–1L\n↳ Other#NA1 (3g) · 2W–1L");
  assert.equal(fields.find((f) => f.name === "Not qualified").value, "Sam — Third#NA1: 3 games");
  const unqualified = await createSocial(interaction("leaderboard", { min_games: 7 }), env, service(env));
  assert.equal((await leaderboardBreakdown(detailsClick(unqualified), env)).embeds[0].fields.find((f) => f.name === "Not qualified").value,
    "Alex: 6 games\n↳ Test#NA1 (3g) · 2W–1L\n↳ Other#NA1 (3g) · 2W–1L\nSam — Third#NA1: 3 games");
});

test("pooled rates use totals, skip unknown metrics, and don't double count the same resolved account", () => {
  const profiles = new Map([["main", { id: "profile-a", name: "Alex" }], ["alt", { id: "profile-a", name: "Alex" }]]);
  const player = (puuid, wins, rows) => ({ puuid, name: puuid, wins, losses: rows.length - wins, games: rows.length,
    hours: rows.reduce((sum, row) => sum + row.duration, 0) / 3600, sample: leaderboardSample(rows) });
  const main = player("main", 1, [
    { kills: 10, assists: 2, deaths: 0, cs: 100, duration: 600, metrics: { damage_per_minute: 900, vision: null } },
  ]);
  const alt = player("alt", 0, [
    { kills: 2, assists: 4, deaths: 3, cs: 90, duration: 1800, metrics: { damage_per_minute: 300, vision: 10 } },
    { kills: 0, assists: 2, deaths: 2, cs: 10, duration: 600, metrics: { damage_per_minute: null, vision: 20 } },
  ]);
  alt.capped = true;
  const [row] = groupLeaderboardRows([main, alt, { ...main, name: "Old ID" }], profiles);
  assert.deepEqual(row.accounts, [main, alt]);
  assert.equal(row.games, 3);
  assert.equal(row.wins, 1);
  assert.equal(row.losses, 2);
  assert.equal(row.winRate, 1 / 3 * 100);
  assert.equal(row.hours, 50 / 60);
  assert.equal(row.kda, 4);
  assert.equal(row.csPerMinute, 4);
  assert.equal(row.averageDamagePerMinute, 600);
  assert.equal(row.averageVision, 15);
  assert.equal(row.capped, true);
  const [legacy] = groupLeaderboardRows([main, { ...alt, sample: undefined }], profiles);
  assert.equal(legacy.winRate, row.winRate);
  assert.equal(legacy.kda, null);
  assert.equal(legacy.csPerMinute, null);
  assert.equal(legacy.averageDamagePerMinute, null);
  assert.equal(legacy.averageVision, null);
});

test("leaderboard omits profile names for unverified or reused Riot IDs", () => {
  const state = stateFixture();
  linkPlayerAccount(state, state, "Alex");
  linkPlayerAccount(state, state.additional_summoners.b, "Sam");
  const player = (name, extra) => ({ name, summoner: name, games: 8, wins: 6, losses: 2, winRate: 75, ...extra });
  const players = [
    player("Test#NA1", { puuid: "different-account" }),
    player("Other#NA1", { source: "opgg", availableSample: 8, sourceUrl: "https://op.gg/", fetchedAt: 0 }),
  ];
  const card = renderLeaderboard({ query: { days: 7, metric: "winRate", min_games: 5 }, players, roster: players.map((p) => p.summoner), endTime: 123 }, state);
  assert.match(card.embeds[0].fields[0].value, /Test#NA1/);
  assert.match(card.embeds[0].fields[0].value, /Other#NA1/);
  assert.doesNotMatch(JSON.stringify(card), /Alex|Sam/);
});

test("partial failures retain successes; retries only load failures and preserve card ownership and expiry", async (t) => {
  const db = testDb(stateFixture()), env = envFixture(db); let fail = true; const requests = [];
  mockPlayers(t, { count: 5, fail: (url) => fail && url.pathname.includes("Other"), onRequest: (url) => requests.push(url) });
  const payload = await createSocial(interaction("leaderboard"), env, service(env));
  const view = await viewFor(db, payload), key = `social:${view.id}`;
  assert.equal(view.players.length, 2); assert.deepEqual(view.failures.map((f) => f.summoner), ["Other#NA1"]);
  assert.match(payload.embeds[0].title, /incomplete/);
  assert.equal(payload.components[0].components[0].label, "Retry missing accounts");
  await assert.rejects(resolveSocial(click(payload, { member: { user: { id: "someone" } } }), env), /Only the requester/);
  await assert.rejects(resolveSocial(click(payload, { channel_id: "elsewhere" }), env), /Only the requester/);
  await leaseRecord(db, key, "other");
  await assert.rejects(updateSocial(click(payload), env, service(env)), /already updating/);
  await releaseRecord(db, key, "other");
  const retry = await updateSocial(click(payload), env, service(env));
  assert.equal((await viewFor(db, retry)).players.length, 2);
  const before = requests.length; fail = false;
  const completed = await updateSocial(click(payload), env, service(env));
  assert.equal((await readRecord(db, key)).players.length, 3);
  assert.deepEqual(completed.components[0].components.map((b) => b.label), ["Account breakdown"]);
  assert.equal(completed.embeds[0].image.url, "attachment://league-scorecard.png");
  assert.ok(requests.slice(before).every((url) => url.pathname.includes("Other")));
  const total = requests.length; await updateSocial(click(payload), env, service(env)); assert.equal(requests.length, total);
  await writeRecord(db, key, view, Date.now() - 1);
  await assert.rejects(resolveSocial(click(payload), env), /expired/);
});

test("compare uses identical period/mode and independent participants; caps samples", async (t) => {
  const requests = [];
  mockPlayers(t, { onRequest: (url) => requests.push(url) });
  const payload = await createSocial(interaction("compare", { summoner: "Test#NA1", opponent: "Other#NA1", region: "euw", days: 30, mode: 450 }), envFixture(testDb()));
  assert.deepEqual(payload.embeds[0].fields.map((f) => f.name), ["Test#NA1", "Other#NA1"]);
  assert.ok(payload.embeds[0].fields.every((f) => /15 sampled games \(capped\)/.test(f.value)));
  const ids = requests.filter((url) => url.pathname.endsWith("/ids"));
  assert.equal(ids[0].search, ids[1].search);
  assert.equal(ids[0].searchParams.get("queue"), "450");
  assert.ok(requests.every((url) => url.hostname === "europe.api.riotgames.com"));
  await assert.rejects(createSocial(interaction("compare", { summoner: "Test#NA1", opponent: "Test#NA1" }), envFixture(testDb())), /different accounts/);
});

test("empty periods, no active roster and wrong server are explicit", async (t) => {
  mockPlayers(t, { count: 0 });
  const state = stateFixture(); state.monitor_paused = true;
  Object.values(state.additional_summoners).forEach((p) => p.monitor_paused = true);
  const env = envFixture(testDb(state));
  await assert.rejects(createSocial(interaction("leaderboard"), env), /No active/);
  await assert.rejects(createSocial(interaction("leaderboard", {}, { guild_id: "elsewhere" }), env), /tracking server/);
  const payload = await createSocial(interaction("compare", { summoner: "Test#NA1", opponent: "Other#NA1" }), env);
  assert.ok(payload.embeds[0].fields.every((f) => /No matching games/.test(f.value)));
});

test("ten long player names stay within Discord field and embed limits", () => {
  const players = Array.from({ length: 10 }, (_, i) => ({ name: "x".repeat(64) + "#" + "y".repeat(15) + i, games: 30, wins: 15, losses: 15, winRate: 50, capped: true }));
  for (const min_games of [5, 31]) {
    const embed = renderLeaderboard({ id: "test", query: { days: 7, mode: 0, metric: "winRate", min_games }, players, roster: players, endTime: 123 }).embeds[0];
    assert.ok(embed.fields.every((field) => field.value.length <= 1024));
    assert.ok(JSON.stringify(embed).length < 6000);
  }
});

test("a group with ten long Riot IDs remains within Discord field and embed limits", () => {
  const state = { ...tracker("Main"), roster_version: 2, additional_summoners: {} };
  const roster = [state, ...Array.from({ length: 9 }, (_, i) => state.additional_summoners[i] = tracker(`Alt${i}`))];
  const players = roster.map((entry, i) => {
    linkPlayerAccount(state, entry, "_".repeat(32));
    const name = `${"_".repeat(63)}${i}#${"x".repeat(16)}`;
    return { name, puuid: entry.summoner.puuid, games: 30, wins: 15, losses: 15, winRate: 50 };
  });
  const embed = renderLeaderboard({ query: { days: 7, metric: "winRate", min_games: 5 }, players, roster: players, endTime: 123 }, state).embeds[0];
  assert.equal(embed.fields.filter((f) => f.name.startsWith("Standings")).length, 2);
  assert.ok(embed.fields.every((field) => field.value.length <= 1024));
  assert.ok(JSON.stringify(embed).length < 6000);
  assert.equal(embed.fields.map((f) => f.value).join("\n").match(/↳/g).length, 10);
});

test("signed commands route, honor privacy/default account, and signed buttons retry missing players", async (t) => {
  const db = testDb(stateFixture()), env = envFixture(db), replies = [];
  let fail = true;
  mockPlayers(t, { count: 5, fail: (url) => fail && url.pathname.includes("Other"), onRequest: (url, init) => { if (url.hostname === "discord.com") replies.push(parseReply(init)); } });
  await profileCommand(subcommand("profile", "set", { summoner: "Test#NA1", private: true }), env);
  assert.equal((await signedRun(interaction("leaderboard"), env)).data.flags, 64);
  const payload = replies.at(-1);
  assert.deepEqual(payload.attachments.map(({ filename }) => filename), ["league-scorecard.png"]);
  assert.match(payload.attachments[0].description, /accessible standings/);
  fail = false;
  assert.equal((await signedRun(click(payload), env)).type, 6);
  assert.match(replies.at(-1).embeds[0].description, /3\/3 accounts loaded/);
  assert.deepEqual(replies.at(-1).attachments.map(({ filename }) => filename), ["league-scorecard.png"]);
  const result = await signedRun(interaction("compare", { opponent: "Other#NA1", private: false }), env);
  assert.equal(result.type, 5); assert.equal(result.data.flags, undefined);
  assert.match(replies.at(-1).embeds[0].title, /comparison/);
  assert.deepEqual(replies.at(-1).allowed_mentions, { parse: [] });
  const suggestions = await autocompleteResponse({ data: { name: "compare", options: [{ name: "opponent", focused: true, value: "oth" }] } }, env);
  assert.deepEqual((await suggestions.json()).data.choices, [{ name: "Other#NA1", value: "Other#NA1" }]);
  assert.equal(COMMANDS.find((c) => c.name === "compare").options[0].required, true);
});

test("account breakdown is private, uses no Riot calls, and respects private cards, channel, guild and expiry", async (t) => {
  const db = testDb(stateFixture()), env = envFixture(db);
  mockPlayers(t, { count: 5 });
  const publicCard = await createSocial(interaction("leaderboard"), env, service(env));
  const privateCard = await createSocial(interaction("leaderboard", { private: true }), env, service(env));
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Breakdown must not make an external request"); });
  const guest = { member: { user: { id: "guest" } } };
  const opened = await signedRun(detailsClick(publicCard, guest), env);
  assert.equal(opened.type, 4);
  assert.equal(opened.data.flags, 64);
  assert.deepEqual(opened.data.allowed_mentions, { parse: [] });
  assert.match(opened.data.embeds[0].fields[0].value, /Test#NA1/);
  const pageId = detailsClick(publicCard).data.custom_id + ":1";
  const paged = await signedRun(detailsClick(publicCard, { ...guest, message: { flags: 64 }, data: { custom_id: pageId } }), env);
  assert.equal(paged.type, 7);
  assert.match(paged.data.embeds[0].title, /account breakdown/);
  const publicUpdate = await signedRun(detailsClick(publicCard, { ...guest, data: { custom_id: pageId } }), env);
  assert.equal(publicUpdate.type, 4);
  assert.match(publicUpdate.data.content, /Unsupported leaderboard control/);
  const blocked = await signedRun(detailsClick(privateCard, guest), env);
  assert.equal(blocked.data.flags, 64);
  assert.match(blocked.data.content, /Only the requester/);
  for (const extra of [{ channel_id: "another" }, { guild_id: "another" }]) {
    assert.match((await signedRun(detailsClick(publicCard, extra), env)).data.content, /original context/);
  }
  const view = await viewFor(db, publicCard);
  await writeRecord(db, `social:${view.id}`, view, Date.now() - 1);
  assert.match((await signedRun(detailsClick(publicCard), env)).data.content, /expired/);
});

test("a scorecard rendering failure falls back to full text and clears any old attachment", async () => {
  const view = { id: "fixture", query: { days: 7, mode: 0, metric: "winRate", min_games: 5 }, roster: [], players: [], endTime: 1000 };
  const payload = await renderLeaderboardCard(view, null, async () => { throw new Error("renderer unavailable"); });
  assert.deepEqual(payload.attachments, []);
  assert.ok(!payload.files);
  assert.equal(payload.components[0].components[0].label, "Account breakdown");
  assert.equal(payload.embeds[0].fields[0].value, "No qualifying entries loaded.");
});

test("worst-case cache misses and reply stay below 50 external requests, D1 below 1000", async (t) => {
  let requests = 0;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "caches");
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { default: { match: async () => { requests++; }, put: async () => { requests++; } } } });
  t.after(() => descriptor ? Object.defineProperty(globalThis, "caches", descriptor) : delete globalThis.caches);
  const db = testDb(stateFixture()), env = envFixture(db);
  mockPlayers(t, { onRequest: () => requests++ });
  await signedRun(interaction("compare", { summoner: "Test#NA1", opponent: "Other#NA1" }), env);
  assert.ok(requests <= 50, `${requests} external/cache requests`);
  assert.ok(db.queries <= 1000, `${db.queries} internal D1 requests`);
  // Count each private RPC separately, as Cloudflare does for each invocation.
  const costs = [];
  const rpc = { load: async (query, window) => {
    const before = requests;
    const result = await playerStats(query, env, window, 30);
    costs.push(requests - before);
    return { player: result };
  } };
  // Individual player budget is independent of roster length.
  requests = 0;
  await rpc.load({ summoner: "Test#NA1", days: 7, region: "na", mode: 0 }, { startTime: 1, endTime: Math.floor(Date.now() / 1000) });
  assert.ok(costs[0] <= 50, `${costs[0]} per-player external/cache requests`);
});

test("ten players load automatically with at most two concurrent RPCs and stable roster ordering", async () => {
  const roster = Array.from({ length: 10 }, (_, i) => `Player${i}#NA1`);
  const view = { query: { days: 7 }, roster, players: [], startTime: 10, endTime: 20 };
  let active = 0, peak = 0, calls = 0;
  await loadRoster(view, { load: async (query, window) => {
    active++; peak = Math.max(peak, active); calls++;
    assert.deepEqual(window, { startTime: 10, endTime: 20 });
    await new Promise((r) => setTimeout(r, 2)); active--;
    return { player: { name: query.summoner, games: 30 } };
  } });
  assert.equal(calls, 10); assert.equal(peak, 2);
  assert.deepEqual(view.players.map((p) => p.summoner), roster);
  assert.deepEqual(view.failures, []);
});

test("deadline returns successful players and marks unfinished lookups for retry without late writes", async () => {
  const view = { query: { days: 7 }, roster: ["Fast#NA1", "Slow#NA1", "Later#NA1"], players: [], startTime: 1, endTime: 2 };
  await loadRoster(view, { load: async ({ summoner }) => {
    if (summoner !== "Fast#NA1") await new Promise((r) => setTimeout(r, 30));
    return { player: { name: summoner, games: 5 } };
  } }, 5);
  assert.equal(view.players.length, 1); assert.equal(view.failures.length, 2);
  assert.ok(view.failures.every((f) => /timed out/.test(f.error)));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(view.players.length, 1);
});
