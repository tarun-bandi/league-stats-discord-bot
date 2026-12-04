import test from "node:test";
import assert from "node:assert/strict";
import { acquireLease, readState, runLeagueMonitor, saveState, trackerEntries } from "../src/monitor.js";
import { cloneMonitorSnapshot } from "../src/monitor-snapshot.js";
import { createSocial, leaderboardBreakdown, updateSocial } from "../src/social.js";
import { tftCommand, updateTftView } from "../src/tft.js";
import { drainTrackAdds, trackingCommand } from "../src/tracking.js";
import { nineToFiveCommand } from "../src/nine-to-five.js";
import { summaryCommand } from "../src/recap.js";
import { linkPlayerAccount } from "../src/player-profiles.js";
import { tracker, testDb, envFixture, interaction, subcommand } from "./helpers/db.js";

const name = (i) => `Player${String(i).padStart(3, "0")}`;
const fixture = (count = 100, long = false) => {
  const row = (i) => tracker(long ? `${name(i)}${"X".repeat(49)}` : name(i));
  return { ...row(0), roster_version: 2, additional_summoners: Object.fromEntries(Array.from({ length: count - 1 }, (_, i) => [`player:${i+1}`, row(i+1)])) };
};
const button = (payload, action) => payload.components.flatMap((row) => row.components).find((b) => b.custom_id.endsWith(`:${action}`) && !b.disabled);
const click = (control, extra) => interaction("", {}, { type: 3, data: { custom_id: control.custom_id }, ...extra });

test("the 100th account can enroll, the 101st is rejected without contacting Riot, and roster pages reach the last account", async (t) => {
  const db = testDb(fixture(99)), env = envFixture(db);
  const network = t.mock.method(globalThis, "fetch", async (input) => {
    const { pathname } = new URL(input);
    if (pathname.includes("/accounts/by-riot-id/")) return Response.json({ puuid: name(99), gameName: name(99), tagLine: "NA1" });
    if (pathname.endsWith("/ids")) return Response.json([]);
    throw new Error("Unexpected request");
  });
  await trackingCommand(subcommand("track", "add", { summoner: `${name(99)}#NA1` }), env);
  assert.equal((await drainTrackAdds(env)).status, "succeeded");
  assert.equal(trackerEntries(await readState(db)).length, 100);
  const requests = network.mock.callCount();
  await trackingCommand(subcommand("track", "add", { summoner: "TooMany#NA1" }, { id: "1001" }), env);
  assert.equal((await drainTrackAdds(env)).status, "failed");
  assert.equal(network.mock.callCount(), requests);
  const last = await trackingCommand(subcommand("track", "list", { page: 10 }), env);
  assert.match(last, /page 10\/10 \(100\/100 active/);
  assert.match(last, /Player099#NA1/);
  assert.match(last, /100 accounts are already active/);
});

test("oversized snapshots preserve Unicode and all history across atomic page writes and reject missing pages", async (t) => {
  const initial = fixture();
  for (const { tracker: account } of trackerEntries(initial)) {
    // >2 MB UTF-8; ensure a split can occur inside an emoji-rich record.
    for (let i = 0; i < 10; i++) account.reported_games[`NA1_${i}`] = { status: "completed", memo: "🦊한".repeat(330) };
  }
  const db = testDb(fixture()), nowIso = new Date().toISOString();
  assert.ok(Buffer.byteLength(JSON.stringify(initial)) > 2_000_000);
  await acquireLease(db, Date.now(), "owner");
  await saveState(db, "owner", initial, nowIso);
  assert.deepEqual(await readState(db), initial);
  const manifest = db.sqlite.prepare("SELECT state_json FROM monitor_state WHERE state_key='league-game-monitor'").get().state_json;
  assert.ok(JSON.parse(manifest).snapshot_pages_v1 > 1);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) as n FROM monitor_state WHERE length(CAST(state_json AS BLOB))>=2000000").get().n, 0);
  const changed = cloneMonitorSnapshot(await readState(db));
  changed.additional_summoners["player:99"].monitor_paused = true;
  await assert.rejects(saveState(db, "not-owner", changed, nowIso), /lease was lost/);
  assert.deepEqual(await readState(db), initial);
  await acquireLease(db, Date.now(), "owner");
  const write = db.batch.bind(db);
  const failedBatch = t.mock.method(db, "batch", (statements) => write([...statements.slice(0, -1), { execute() { throw new Error("D1 page write failed"); } }]));
  await assert.rejects(saveState(db, "owner", changed, nowIso), /page write failed/);
  assert.deepEqual(await readState(db), initial);
  failedBatch.mock.restore();
  await saveState(db, "owner", changed, nowIso);
  assert.deepEqual(await readState(db), changed);
  db.sqlite.prepare("DELETE FROM monitor_state WHERE state_key='league-game-monitor:snapshot:01'").run();
  await assert.rejects(readState(db), /missing or corrupt/);
  const request = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network"); });
  await assert.rejects(runLeagueMonitor(envFixture(db)), /missing or corrupt/);
  assert.equal(request.mock.callCount(), 0);
});

test("a 100-account monitor rotates to the last account without exceeding its per-tick Riot budget", async (t) => {
  const db = testDb(fixture()), env = envFixture(db);
  let requests = 0;
  const completedChecks = new Set();
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.hostname === "discord.com") return Response.json([]);
    if (url.pathname.includes("/realms/")) return Response.json({ v: "16.23.1" });
    if (url.pathname.endsWith("/champion.json")) return Response.json({ data: {} });
    requests++;
    const last = decodeURIComponent(url.pathname.split("/").at(-1));
    if (url.pathname.includes("/accounts/by-puuid/")) return Response.json({ puuid: last, gameName: last, tagLine: "NA1" });
    if (url.pathname.endsWith("/ids")) {
      completedChecks.add(decodeURIComponent(url.pathname.split("/").at(-2)));
      return Response.json(["NA1_100"]);
    }
    if (url.pathname.includes("/active-games/")) return new Response(null, { status: 404 });
    if (url.pathname.includes("/entries/")) return Response.json([]);
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  const start = Date.now();
  for (let tick = 0; tick < 32 && completedChecks.size < 100; tick++) {
    requests = 0;
    const result = await runLeagueMonitor(env, { detectionTimestamp: start + tick * 60_000 });
    assert.equal(result.newAlerts, 0);
    assert.ok(requests <= 18, `tick ${tick}: ${requests} Riot calls`);
  }
  assert.equal(completedChecks.size, 100);
  assert.ok(completedChecks.has(name(99)));
  assert.equal((await readState(db)).additional_summoners["player:99"].riot_newest_completed_match_id, "NA1_100");
});

test("League leaderboard loads 100 identities in bounded steps and paginates full standings", async () => {
  const state = fixture(100, true), env = envFixture(testDb(state)), calls = [];
  const entries = trackerEntries(state);
  for (const i of [0, 99]) linkPlayerAccount(state, entries[i].tracker, "Combined");
  env.MONITOR_DB.sqlite.prepare("UPDATE monitor_state SET state_json=? WHERE state_key='league-game-monitor'").run(JSON.stringify(state));
  const loader = { load: async ({ summoner }) => {
    calls.push(summoner);
    return { player: { name: summoner, riotId: summoner, puuid: summoner.split("#")[0], games: 5, wins: 4, losses: 1, winRate: 80 } };
  } };
  let payload = await createSocial(interaction("leaderboard"), env, loader);
  assert.equal(calls.length, 10);
  while (button(payload, "next")) {
    const before = calls.length;
    payload = await updateSocial(click(button(payload, "next")), env, loader);
    assert.equal(calls.length - before, 10);
  }
  assert.equal(new Set(calls).size, 100);
  assert.match(payload.embeds[0].description, /100\/100 accounts loaded/);
  assert.equal(payload.embeds[0].image.url, "attachment://league-scorecard.png");
  payload = await leaderboardBreakdown(click(button(payload, "accounts")), env);
  const rendered = [];
  for (;;) {
    const embed = payload.embeds[0];
    assert.ok(embed.fields.every((field) => field.value.length <= 1024));
    assert.ok(JSON.stringify(embed).length < 6000);
    rendered.push(embed.fields.map((f) => f.value).join("\n"));
    const next = payload.components.flatMap((row) => row.components).find((b) => b.label === "Next page" && !b.disabled);
    if (!next) break;
    payload = await leaderboardBreakdown(click(next, { message: { flags: 64 } }), env);
  }
  const combined = rendered.join("\n");
  assert.equal((combined.match(/Combined/g) ?? []).length, 1);
  assert.match(combined, /Combined\*\* — 80\.0% • 8W–2L \(10g\)/);
  for (let i = 0; i < 100; i++) assert.ok(combined.includes(name(i)), `missing ${name(i)}`);
  assert.equal(calls.length, 100, "paging makes no Riot requests");
});

test("TFT uses the same 100 active accounts and requester-only continuation without touching League state", async (t) => {
  const state = fixture(), db = testDb(state), env = { ...envFixture(db), RIOT_TFT_API_KEY: "tft-test-key" };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    assert.equal(init.headers["X-Riot-Token"], env.RIOT_TFT_API_KEY);
    const url = new URL(input);
    calls.push(url.pathname);
    if (url.pathname.includes("by-riot-id")) {
      const gameName = url.pathname.split("/").at(-2);
      return Response.json({ gameName, tagLine: "NA1", puuid: `tft-${gameName}` });
    }
    assert.ok(url.pathname.startsWith("/tft/league/v1/"));
    return Response.json([{ queueType: "RANKED_TFT", tier: "GOLD", rank: "I", leaguePoints: 42 }]);
  });
  let payload = await tftCommand(subcommand("tft", "leaderboard"), env);
  assert.match(payload.embeds[0].description, /10\/100 accounts loaded/);
  await assert.rejects(updateTftView(click(button(payload, "next"), { member: { user: { id: "another" } } }), env), /Only the requester/);
  while (button(payload, "next")) {
    const before = calls.length;
    payload = await updateTftView(click(button(payload, "next")), env);
    assert.equal(calls.length - before, 20);
  }
  assert.equal(calls.length, 200);
  assert.match(payload.embeds[0].description, /100\/100 accounts loaded/);
  assert.deepEqual(await readState(db), state);
});

test("daily and weekly account reports can show the final page of a 100-account roster", async () => {
  const env = envFixture(testDb(fixture()));
  const now = Date.parse("2026-12-03T22:00:00Z");
  const day = await nineToFiveCommand(interaction("9-5", { page: 4 }), env, now);
  assert.match(day.embeds[0].description, /Page 4\/4 • 100 accounts/);
  assert.match(day.embeds[0].description, /Player099#NA1/);
  const week = await summaryCommand(interaction("summary", { page: 10 }), env, now);
  assert.match(week.embeds[0].description, /Page 10\/10 • Highlights use all 100 accounts/);
  assert.equal(week.embeds[0].fields.at(-1).name, "Player099#NA1");
});
