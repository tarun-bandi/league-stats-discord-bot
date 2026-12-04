import test from "node:test";
import assert from "node:assert/strict";
import worker, { autocompleteResponse, summonerAutocompleteChoices } from "../src/index.js";
import { COMMANDS } from "../src/commands.js";
import { profileCommand } from "../src/features.js";
import { accountProfileCommand } from "../src/profile-accounts.js";
import { linkPlayerAccount, playerNameFor, validatePlayerName } from "../src/player-profiles.js";
import { acquireLease, commitMonitorChanges, monitorStatus, readState, runLeagueMonitor, trackerEntries, validateMonitorState } from "../src/monitor.js";
import { readMonitorDelivery } from "../src/monitor-delivery.js";
import { readProfile } from "../src/preferences.js";
import { trackingCommand } from "../src/tracking.js";
import { recapPayload } from "../src/recap.js";
import { workdayPayload, workdayRows } from "../src/nine-to-five.js";
import { testDb, stateFixture, tracker, envFixture, interaction, subcommand } from "./helpers/db.js";

const command = (action, options = {}, extra = {}) => subcommand("profile", action, options, extra);
const completed = (id) => ({ status: "completed", match_id: `NA1_${id}`, champion: "Zed", queue: "Ranked Solo/Duo",
  start_time: "2026-12-03T15:00:00Z", detected_at: "2026-12-03T15:30:00Z", result: "WIN", duration: "30m 00s" });
const withoutProfiles = (input) => {
  const state = structuredClone(input);
  delete state.player_profiles;
  for (const { tracker } of trackerEntries(state)) delete tracker.player_profile_id;
  return state;
};

async function signedRun(command, env) {
  const key = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");
  const body = JSON.stringify(command), timestamp = String(Math.floor(Date.now() / 1000));
  const signature = Buffer.from(await crypto.subtle.sign("Ed25519", key.privateKey, new TextEncoder().encode(timestamp + body))).toString("hex");
  const pending = [];
  const response = await worker.fetch(new Request("https://worker.test/", { method: "POST", body,
    headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp } }),
  { ...env, DISCORD_PUBLIC_KEY: publicKey }, { waitUntil: (promise) => pending.push(promise) });
  await Promise.all(pending);
  return response.json();
}

test("main and smurf share a case-insensitive profile without touching monitor history or calling APIs", async (t) => {
  t.mock.method(globalThis, "fetch", () => { throw new Error("No network expected"); });
  const initial = stateFixture();
  initial.reported_games.NA1_1 = { ...completed(1), discord_message_id: "12345" };
  initial.additional_summoners.b.monitor_paused = true;
  const db = testDb(initial), env = envFixture(db);
  await accountProfileCommand(command("link", { name: "  Alex  Smith ", summoner: "Test#NA1" }), env);
  await accountProfileCommand(command("link", { name: "alex smith", summoner: "other#na1" }), env);
  await accountProfileCommand(command("link", { name: "Alex Smith", summoner: "Test#NA1" }), env);
  const saved = await readState(db);
  assert.equal(Object.keys(saved.player_profiles).length, 1);
  assert.equal(saved.player_profile_id, saved.additional_summoners.b.player_profile_id);
  assert.equal(playerNameFor(saved, saved), "Alex Smith");
  assert.equal(playerNameFor(saved, saved.additional_summoners.c), null);
  assert.deepEqual(withoutProfiles(saved), initial);
  assert.equal(await readMonitorDelivery(db), null);
});

test("rename keeps stable links; conflicts and unknown accounts preserve the entire saved state", async () => {
  const db = testDb(stateFixture()), env = envFixture(db);
  for (const summoner of ["Test#NA1", "Other#NA1"]) await accountProfileCommand(command("link", { name: "Alex", summoner }), env);
  await accountProfileCommand(command("link", { name: "Sam", summoner: "Third#NA1" }), env);
  const before = await readState(db);
  for (const request of [command("rename", { name: "Alex", to: "sam" }), command("link", { name: "Sam", summoner: "Test#NA1" }), command("link", { name: "New", summoner: "NotTracked#NA1" })]) {
    await assert.rejects(accountProfileCommand(request, env));
    assert.deepEqual(await readState(db), before);
  }
  await accountProfileCommand(command("rename", { name: "alex", to: "Alex S" }), env);
  const saved = await readState(db);
  assert.equal(saved.player_profile_id, before.player_profile_id);
  assert.equal(playerNameFor(saved, saved.additional_summoners.b), "Alex S");
  assert.deepEqual(withoutProfiles(saved), withoutProfiles(before));
});

test("unlink keeps tracking and personal defaults; clearing defaults keeps shared profile links", async () => {
  const initial = stateFixture(), db = testDb(initial), env = envFixture(db);
  await profileCommand(command("set", { summoner: "Other#NA1", private: true }), env);
  await profileCommand(command("link", { name: "Alex", summoner: "Test#NA1" }), env);
  assert.equal((await readProfile(interaction("stats"), env)).summoner, "Other#NA1");
  await profileCommand(command("clear"), env);
  assert.equal(playerNameFor(await readState(db), await readState(db)), "Alex");
  await profileCommand(command("unlink", { summoner: "Test#NA1" }), env);
  const state = await readState(db);
  assert.equal(state.player_profile_id, undefined);
  assert.deepEqual(withoutProfiles(state), initial);
  assert.equal(Object.values(state.player_profiles)[0].name, "Alex", "empty profiles are retained for reuse");
  assert.match((await profileCommand(command("accounts", { name: "Alex" }), env)).content, /No linked accounts/);
});

test("invalid names cannot change state and legacy states remain valid", async () => {
  const state = stateFixture(), db = testDb(state), env = envFixture(db);
  for (const name of ["", "x".repeat(33), "@everyone", "<@123>", "Alex\nSmith", "Alex\tSmith", "Alex\u200b", "[Alex]"]) {
    await assert.rejects(accountProfileCommand(command("link", { name, summoner: "Test#NA1" }), env));
    assert.deepEqual(await readState(db), state);
  }
  assert.equal(validatePlayerName("  Ａlex  O’Neil  "), "Alex O’Neil");
  assert.equal(validatePlayerName("李 明"), "李 明");
  assert.equal(validateMonitorState(state), state);
  for (const profiles of [null, [], "bad", { a: { name: "Alex" }, b: { name: "alex" } }]) {
    assert.throws(() => validateMonitorState({ ...state, player_profiles: profiles }));
  }
  assert.throws(() => validateMonitorState({ ...state, player_profile_id: "missing" }), /Unknown player profile/);
});

test("permissions and guild restrictions fail before accessing storage", async () => {
  const db = testDb(stateFixture()), env = envFixture(db);
  for (const action of ["link", "unlink", "rename"]) {
    await assert.rejects(accountProfileCommand(command(action, {}, { member: { permissions: "0" } }), env), /permission/);
  }
  for (const action of ["link", "unlink", "rename", "accounts"]) {
    await assert.rejects(accountProfileCommand(command(action, {}, { guild_id: "elsewhere" }), env), /configured/);
    await assert.rejects(accountProfileCommand(command(action, {}, { guild_id: undefined }), env), /configured/);
  }
  assert.equal(db.queries, 0);
  const result = await accountProfileCommand(command("accounts", {}, { member: { permissions: "0" } }), env);
  assert.match(result, /Unassigned — Test#NA1/);
});

test("signed profile commands defer privately; unauthorized and unsigned requests cannot mutate", async (t) => {
  const db = testDb(stateFixture()), env = envFixture(db), replies = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.match(String(url), /^https:\/\/discord\.com\/api\/v10\/webhooks\/123\//);
    replies.push(JSON.parse(init.body));
    return Response.json({ id: "999" });
  });
  const unauthorized = await signedRun(command("link", {}, { member: { permissions: "0" } }), env);
  assert.equal(unauthorized.type, 4); assert.equal(unauthorized.data.flags, 64);
  assert.equal(db.queries, 0); assert.equal(replies.length, 0);
  const denied = await worker.fetch(new Request("https://worker.test/", { method: "POST", body: JSON.stringify(command("link")) }), env, {});
  assert.equal(denied.status, 401); assert.equal(db.queries, 0);
  const result = await signedRun(command("link", { name: "Alex", summoner: "Test#NA1" }), env);
  assert.equal(result.type, 5); assert.equal(result.data.flags, 64);
  assert.deepEqual(replies[0].allowed_mentions, { parse: [] });
  assert.match(replies[0].content, /Linked Test#NA1 to Alex/);
  assert.equal((await signedRun(command("accounts", {}, { member: { user: { id: "222" }, permissions: "0" } }), env)).data.flags, 64);
});

test("monitor lease contention and failed saves preserve state", async (t) => {
  const initial = stateFixture(), db = testDb(initial), env = envFixture(db);
  await acquireLease(db, Date.now(), "monitor");
  await assert.rejects(accountProfileCommand(command("link", { name: "Alex", summoner: "Test#NA1" }), env), /monitor is checking/);
  assert.deepEqual(await readState(db), initial);
  db.sqlite.prepare("UPDATE monitor_state SET lease_until=0, lease_owner=NULL").run();
  const prepare = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql) => {
    if (sql.startsWith("UPDATE monitor_state SET state_json")) throw new Error("D1 save failed");
    return prepare(sql);
  });
  await assert.rejects(accountProfileCommand(command("link", { name: "Alex", summoner: "Test#NA1" }), env), /D1 save failed/);
  assert.deepEqual(await readState(db), initial);
  assert.equal(db.sqlite.prepare("SELECT lease_owner FROM monitor_state").get().lease_owner, null);
});

test("account and profile autocomplete search names while retaining distinct Riot ID values", async () => {
  const state = stateFixture();
  linkPlayerAccount(state, state, "Alex"); linkPlayerAccount(state, state.additional_summoners.b, "Alex");
  state.summoner.riot_id = "Renamed#NA1";
  const env = envFixture(testDb(state));
  const lookup = interaction("stats"); lookup.data.options = [{ name: "summoner", value: "alex", focused: true }];
  assert.deepEqual((await (await autocompleteResponse(lookup, env)).json()).data.choices, [
    { name: "Alex — Renamed#NA1", value: "Renamed#NA1" }, { name: "Alex — Other#NA1", value: "Other#NA1" },
  ]);
  const names = command("link"); names.data.options[0].options = [{ name: "name", value: "AL", focused: true }];
  assert.deepEqual((await (await autocompleteResponse(names, env)).json()).data.choices, [{ name: "Alex", value: "Alex" }]);
  assert.equal(summonerAutocompleteChoices("alex", Array.from({ length: 30 }, (_, i) => ({ riotId: `Alt${i}#NA1`, playerName: "Alex" }))).length, 25);
  assert.equal(summonerAutocompleteChoices("", [{ riotId: "A".repeat(90), playerName: "N".repeat(32) }])[0].name.length, 100);
});

test("display names do not leak through public status or autocomplete in another guild", async () => {
  const state = stateFixture(); linkPlayerAccount(state, state, "Private Alias");
  const db = testDb(state), env = envFixture(db);
  assert.doesNotMatch(JSON.stringify(await monitorStatus(env)), /Private Alias|player_profile/);
  const lookup = interaction("stats", {}, { guild_id: "another" });
  lookup.data.options = [{ name: "summoner", value: "", focused: true }];
  const result = await (await autocompleteResponse(lookup, env)).json();
  assert.equal(result.data.choices[0].name, "Test#NA1");
  assert.doesNotMatch(JSON.stringify(result), /Private Alias/);
  const names = command("link", {}, { guild_id: "another" }); names.data.options[0].options = [{ name: "name", value: "", focused: true }];
  const queries = db.queries;
  assert.deepEqual((await (await autocompleteResponse(names, env)).json()).data.choices, []);
  assert.equal(db.queries, queries);
});

test("profile links survive Riot ID changes, pause and archive; archived accounts remain editable", async () => {
  const state = stateFixture(); linkPlayerAccount(state, state, "Alex");
  const id = state.player_profile_id; state.summoner.riot_id = "NewName#NA1";
  const db = testDb(state), env = envFixture(db);
  await trackingCommand(subcommand("track", "pause", { summoner: "NewName#NA1" }), env);
  await trackingCommand(subcommand("track", "remove", { summoner: "NewName#NA1" }), env);
  assert.equal((await readState(db)).player_profile_id, id);
  const accounts = await accountProfileCommand(command("accounts", { name: "Alex" }), env);
  assert.match(accounts, /Alex — NewName#NA1 · archived/);
  const lookup = command("unlink"); lookup.data.options[0].options = [{ name: "summoner", value: "Alex", focused: true }];
  assert.equal((await (await autocompleteResponse(lookup, env)).json()).data.choices[0].value, "NewName#NA1");
  await accountProfileCommand(command("unlink", { summoner: "NewName#NA1" }), env);
  assert.ok((await readState(db)).removed_at);
});

test("account lists paginate safely and escape markdown without suppressing other accounts", async () => {
  const state = stateFixture(); state.roster_version = 2;
  for (let i = 0; i < 25; i++) state.additional_summoners[`alt${i}`] = tracker(`Alt${i}`, { removed_at: "2026-12-01T00:00:00Z" });
  for (const { tracker } of trackerEntries(state)) linkPlayerAccount(state, tracker, "Alex_Main");
  const env = envFixture(testDb(state)), seen = new Set();
  for (let page = 1; page <= 3; page++) {
    const result = await profileCommand(command("accounts", { name: "Alex_Main", page }), env);
    assert.ok(result.content.length < 2000); assert.deepEqual(result.allowed_mentions, { parse: [] });
    assert.match(result.content, /Alex\\_Main/);
    for (const line of result.content.split("\n").filter((line) => line.includes(" · "))) {
      assert.ok(!seen.has(line)); seen.add(line);
    }
  }
  assert.equal(seen.size, 28);
  await assert.rejects(accountProfileCommand(command("accounts", { page: 4 }), env), /page from 1 to 3/);
});

test("new alerts and grouped completion edits show current names while receipt identities stay unchanged", async () => {
  const state = stateFixture();
  linkPlayerAccount(state, state, "Alex"); linkPlayerAccount(state, state.additional_summoners.b, "Alex");
  state.reported_games.NA1_1 = { ...completed(1), discord_message_id: "111" };
  state.additional_summoners.b.reported_games.NA1_2 = { ...completed(2), status: "live", discord_message_id: "111" };
  state.additional_summoners.b.reported_games.NA1_3 = completed(3);
  state.player_profiles[state.player_profile_id].name = "Alex S";
  const db = testDb(state), env = envFixture(db); await acquireLease(db, Date.now(), "owner");
  const calls = [];
  await commitMonitorChanges(env, { state, owner: "owner", detectionIso: new Date().toISOString(),
    newAlerts: [{ riotId: "Other#NA1", record: state.additional_summoners.b.reported_games.NA1_3 }],
    patchTargets: new Map([["111", { messageId: "111" }]]) }, { fetchImpl: async (url, init) => {
    calls.push({ url, method: init.method, body: JSON.parse(init.body) }); return Response.json({ id: "222" });
  } });
  assert.deepEqual(calls.map((c) => c.method), ["PATCH", "POST"]);
  assert.match(calls[0].url, /\/messages\/111$/);
  assert.equal(calls[0].body.embeds.length, 2);
  assert.match(calls[0].body.embeds[0].description, /Alex S — Test#NA1/);
  assert.match(calls[0].body.embeds[1].description, /Alex S — Other#NA1/);
  assert.match(calls[1].body.embeds[0].description, /Alex S — Other#NA1/);
  for (const call of calls) assert.deepEqual(call.body.allowed_mentions, { parse: [] });
  assert.equal((await readState(db)).additional_summoners.b.reported_games.NA1_3.discord_message_id, "222");
  const delivery = await readMonitorDelivery(db);
  assert.equal(delivery.items[0].stateKey, "b");
  assert.doesNotMatch(JSON.stringify(delivery), /Alex S|player_profile/);
});

test("profile labels on workday and weekly reports keep account counts separate", () => {
  const state = stateFixture();
  for (const t of [state, state.additional_summoners.b]) {
    linkPlayerAccount(state, t, "Alex"); t.reported_games.NA1_1 = completed(1);
  }
  const now = Date.parse("2026-12-03T23:00:00Z"), plain = withoutProfiles(state);
  const rows = workdayRows(state, "2026-12-03", now);
  assert.deepEqual(rows.map(({ stateKey, count }) => ({ stateKey, count })), workdayRows(plain, "2026-12-03", now).map(({ stateKey, count }) => ({ stateKey, count })));
  const workday = workdayPayload(rows, "2026-12-03", now);
  assert.match(workday.embeds[0].description, /Alex — Test#NA1/);
  assert.match(workday.embeds[0].description, /Alex — Other#NA1/);
  const weekly = recapPayload(state, now - 7 * 86400_000, now), baseline = recapPayload(plain, now - 7 * 86400_000, now);
  assert.deepEqual(weekly.embeds[0].fields.map((f) => f.value), baseline.embeds[0].fields.map((f) => f.value));
  assert.equal(weekly.embeds[0].fields[0].name, "Alex — Test#NA1");
});

test("two monitor checks after linking preserve profiles through Riot renames and never replay games", async (t) => {
  const state = stateFixture();
  state.reported_games.NA1_100 = { ...completed(100), discord_message_id: "old" };
  const db = testDb(state), env = envFixture(db), messages = [];
  await accountProfileCommand(command("link", { name: "Alex", summoner: "Test#NA1" }), env);
  await accountProfileCommand(command("link", { name: "Alex", summoner: "Other#NA1" }), env);
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === "discord.com") {
      if (url.pathname.includes("/messages")) messages.push(init);
      return Response.json({ id: "999", owner_id: "111" });
    }
    if (url.pathname.includes("/realms/")) return Response.json({ v: "16.17.1" });
    if (url.pathname.endsWith("champion.json")) return Response.json({ data: {} });
    if (url.pathname.includes("accounts/by-puuid")) {
      const puuid = url.pathname.split("/").at(-1);
      return Response.json({ puuid, gameName: `${puuid}Renamed`, tagLine: "NA1" });
    }
    if (url.pathname.endsWith("/ids")) return Response.json(["NA1_100"]);
    if (url.pathname.includes("active-games")) return new Response(null, { status: 404 });
    if (url.pathname.includes("league/v4")) return Response.json([]);
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  for (let i = 0; i < 2; i++) {
    const result = await runLeagueMonitor(env);
    assert.equal(result.status, "ok"); assert.equal(result.newAlerts, 0); assert.equal(result.updatedMessages, 0);
  }
  const saved = await readState(db);
  assert.equal(saved.summoner.riot_id, "TestRenamed#NA1");
  assert.equal(playerNameFor(saved, saved), "Alex");
  assert.equal(playerNameFor(saved, saved.additional_summoners.b), "Alex");
  assert.deepEqual(saved.reported_games, state.reported_games);
  assert.equal(saved.riot_newest_completed_match_id, "NA1_100");
  assert.equal(messages.length, 0);
});

test("profile command schema preserves personal defaults and orders required options first", () => {
  const profile = COMMANDS.find((c) => c.name === "profile");
  assert.equal(profile.default_member_permissions, undefined, "personal defaults stay available to non-admins");
  assert.deepEqual(profile.options.map((s) => s.name), ["set", "show", "clear", "link", "unlink", "rename", "accounts"]);
  for (const action of profile.options) {
    let optional = false;
    for (const option of action.options ?? []) {
      if (!option.required) optional = true;
      else assert.equal(optional, false);
    }
  }
});
