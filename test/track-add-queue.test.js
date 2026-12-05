import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { acquireLease, readState, releaseLease, trackerEntries } from "../src/monitor.js";
import { drainTrackAdds, trackingCommand } from "../src/tracking.js";
import { nextTrackAdd } from "../src/track-add-queue.js";
import { envFixture, stateFixture, subcommand, testDb } from "./helpers/db.js";

const add = (riotId, id = "2000", extra = {}) => subcommand("track", "add", { summoner: riotId }, { id, ...extra });
const list = () => subcommand("track", "list");
const entries = async (db) => trackerEntries(await readState(db)).map(({ tracker }) => tracker.summoner.riot_id);
const rosterFetch = (t, request = () => null) => t.mock.method(globalThis, "fetch", async (url, init) => {
  const parsed = new URL(url);
  const override = request(parsed, init);
  if (override) return override;
  const parts = parsed.pathname.split("/");
  if (parsed.pathname.includes("/accounts/by-riot-id/")) return Response.json({ puuid: parts.at(-2), gameName: parts.at(-2), tagLine: "NA1" });
  if (parsed.pathname.endsWith("/ids")) return Response.json([]);
  if (parsed.hostname === "discord.com") return Response.json({});
  if (parsed.pathname.includes("/realms/")) return Response.json({ v: "16.23.1" });
  if (parsed.pathname.endsWith("champion.json")) return Response.json({ data: {} });
  if (parsed.pathname.includes("/accounts/by-puuid/")) return Response.json({ puuid: parts.at(-1), gameName: parts.at(-1), tagLine: "NA1" });
  if (parsed.pathname.includes("/active-games/")) return new Response(null, { status: 404 });
  if (parsed.pathname.includes("/entries/")) return Response.json([]);
  throw new Error(`Unexpected request to ${parsed.pathname}`);
});

test("another monitor can hold the lease while submissions enqueue and deduplicate without Riot requests", async (t) => {
  const state = stateFixture(), db = testDb(state), env = envFixture(db);
  const network = rosterFetch(t);
  assert.ok(await acquireLease(db, Date.now(), "monitor"));
  const replies = await Promise.all([
    trackingCommand(add("New#NA1", "2000"), env),
    trackingCommand(add("new#na1", "2001"), env),
  ]);
  assert.equal(replies.filter((r) => r.startsWith("Queued")).length, 1);
  assert.equal(replies.filter((r) => r.includes("already queued")).length, 1);
  assert.match(await trackingCommand(list(), env), /Add queue: 1 pending/);
  assert.equal((await drainTrackAdds(env)).status, "busy");
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await readState(db), state);
  await releaseLease(db, "monitor");
  assert.equal((await drainTrackAdds(env)).status, "succeeded");
  assert.equal((await drainTrackAdds(env)).status, "idle");
  assert.ok((await entries(db)).some((id) => id.toLowerCase() === "new#na1"));
  assert.match(await trackingCommand(list(), env), /Add queue: 0 pending/);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM bot_records WHERE record_key GLOB 'track:add:*'").get().n, 1);
});

test("one eligible add per tick, ordered by arrival; an invalid ID cannot block later requests", async (t) => {
  const db = testDb(stateFixture()), env = envFixture(db);
  const accountCalls = [];
  rosterFetch(t, (url) => {
    if (!url.pathname.includes("/accounts/by-riot-id/")) return;
    const name = url.pathname.split("/").at(-2);
    accountCalls.push(name);
    if (name === "Typo") return new Response(null, { status: 404 });
  });
  await trackingCommand(add("Typo#NA1", "2000"), env);
  await trackingCommand(add("Second#NA1", "2001"), env);
  await trackingCommand(add("ThirdNew#NA1", "2002"), env);
  assert.equal((await drainTrackAdds(env)).status, "failed");
  assert.deepEqual(accountCalls, ["Typo"]);
  assert.match(await trackingCommand(list(), env), /Typo#NA1 — not added: Riot ID not found/);
  assert.equal((await drainTrackAdds(env)).status, "succeeded");
  assert.deepEqual(accountCalls, ["Typo", "Second"]);
  assert.equal((await drainTrackAdds(env)).status, "succeeded");
  assert.deepEqual(accountCalls, ["Typo", "Second", "ThirdNew"]);
});

test("transient errors back off durably without stopping other jobs or changing monitor state", async (t) => {
  let now = Date.now(), retry = true;
  t.mock.method(Date, "now", () => now);
  const state = stateFixture(), db = testDb(state), env = envFixture(db);
  const network = rosterFetch(t, (url) => {
    if (retry && url.pathname.includes("/Retry/")) return new Response(null, { status: 503 });
  });
  await trackingCommand(add("Retry#NA1", "2000"), env);
  await trackingCommand(add("Ready#NA1", "2001"), env);
  assert.equal((await drainTrackAdds(env)).status, "retry");
  assert.deepEqual(await readState(db), state);
  assert.equal((await drainTrackAdds(env)).status, "succeeded");
  assert.ok((await entries(db)).includes("Ready#NA1"));
  assert.equal((await drainTrackAdds(env)).status, "idle");
  assert.equal(network.mock.callCount(), 3);
  retry = false;
  now += 120_001;
  assert.equal((await drainTrackAdds(env)).status, "succeeded");
  assert.ok((await entries(db)).includes("Retry#NA1"));
});

test("Workers-compatible Riot requests encode spaced IDs and never follow redirects", async (t) => {
  const state = stateFixture(), db = testDb(state), env = envFixture(db);
  const network = rosterFetch(t, (url, init) => {
    assert.equal(init.redirect, "manual");
    assert.equal(url.hostname, "americas.api.riotgames.com");
    if (url.pathname.endsWith("/Test%20Account/NA1")) {
      return Response.json({ puuid: "spaced-id", gameName: "Test Account", tagLine: "NA1" });
    }
    if (url.pathname.endsWith("/Redirected/NA1")) return Response.redirect("https://example.invalid/", 302);
    assert.ok(url.pathname.endsWith("/spaced-id/ids"));
  });
  await trackingCommand(add("Redirected#NA1", "2000"), env);
  assert.equal((await drainTrackAdds(env)).status, "failed");
  assert.deepEqual(await readState(db), state);
  assert.equal(network.mock.callCount(), 1);
  assert.match(await trackingCommand(list(), env), /Redirected#NA1 — not added: Riot returned an unexpected redirect/);
  await trackingCommand(add("Test Account#NA1", "2001"), env);
  assert.equal((await drainTrackAdds(env)).status, "succeeded");
  assert.ok((await entries(db)).includes("Test Account#NA1"));
  assert.equal(network.mock.callCount(), 3);
});

test("Riot rate-limit cooldown is honored and disabled monitor leaves queued work untouched", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const db = testDb(stateFixture()), env = envFixture(db);
  const network = rosterFetch(t, () => new Response(null, { status: 429, headers: { "Retry-After": "900" } }));
  await trackingCommand(add("Later#NA1"), env);
  assert.equal((await drainTrackAdds({ ...env, MONITOR_ENABLED: "false" })).status, "disabled");
  assert.equal(network.mock.callCount(), 0);
  assert.equal((await drainTrackAdds(env)).status, "retry");
  assert.equal(await nextTrackAdd(db, now + 899_999), null);
  assert.equal((await nextTrackAdd(db, now + 900_000)).job.attempts, 1);
  assert.equal(network.mock.callCount(), 1);
});

test("a lost result write cannot re-enroll a previously added account after an admin archives it", async (t) => {
  const db = testDb(stateFixture()), env = envFixture(db);
  const network = rosterFetch(t);
  await trackingCommand(add("Recover#NA1"), env);
  const prepare = db.prepare.bind(db);
  const failure = t.mock.method(db, "prepare", (sql) => {
    if (sql.startsWith("UPDATE bot_records SET payload=?1,expires_at=?2")) throw new Error("Queue outcome save unavailable");
    return prepare(sql);
  });
  await assert.rejects(drainTrackAdds(env), /outcome save unavailable/);
  assert.ok((await entries(db)).includes("Recover#NA1"));
  failure.mock.restore();
  await trackingCommand(subcommand("track", "remove", { summoner: "Recover#NA1" }), env);
  const before = await readState(db), calls = network.mock.callCount();
  assert.equal((await drainTrackAdds(env)).status, "succeeded");
  assert.equal(network.mock.callCount(), calls);
  assert.deepEqual(await readState(db), before);
  assert.equal((await drainTrackAdds(env)).status, "idle");
});

test("signed /track add defers privately, persists only the request data, and cron drains it", async (t) => {
  const db = testDb(stateFixture()), env = envFixture(db), context = { exports: {
    NineToFive: { run: async () => {} }, WeeklyRecap: { run: async () => {} },
  } };
  const replies = [];
  rosterFetch(t, (url, init) => {
    if (url.hostname === "discord.com" && init?.method === "PATCH") replies.push(JSON.parse(init.body));
  });
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");
  async function send(interaction) {
    const pending = [];
    const body = JSON.stringify(interaction), timestamp = String(Math.floor(Date.now() / 1000));
    const signature = Buffer.from(await crypto.subtle.sign("Ed25519", key.privateKey, new TextEncoder().encode(timestamp + body))).toString("hex");
    const response = await worker.fetch(new Request("https://worker.test/", { method: "POST", body,
      headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp } }),
    { ...env, DISCORD_PUBLIC_KEY: publicKey }, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
    return response.json();
  }
  const denied = await send(add("Denied#NA1", "2001", { member: { permissions: "0" } }));
  assert.equal(denied.type, 4);
  assert.equal(await nextTrackAdd(db, Date.now()), null);
  const reply = await send(add("Cron#NA1", "2002"));
  assert.equal(reply.type, 5);
  assert.equal(reply.data.flags, 64);
  assert.match(replies[0].content, /Queued/);
  assert.deepEqual(replies[0].allowed_mentions, { parse: [] });
  const pending = await nextTrackAdd(db, Date.now());
  assert.equal(pending.job.id, "2002");
  assert.doesNotMatch(JSON.stringify(pending), /test-interaction-token|test-bot-token/);
  await worker.scheduled({ scheduledTime: Date.now() }, env, context);
  assert.ok((await entries(db)).includes("Cron#NA1"));
  assert.equal(await nextTrackAdd(db, Date.now()), null);
});
