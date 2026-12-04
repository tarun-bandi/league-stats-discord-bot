import { cacheKey, cacheRead, cacheWrite, checkRiotCooldown, recordRiotCooldown } from "./data-cache.js";
import { RiotRateLimitError, UserFacingError } from "./errors.js";
import { parseRiotId } from "./index.js";
import { featureMessage } from "./features.js";
import { readState, trackerEntries } from "./monitor.js";
import { accountLabel, escapeProfileText, playerNameFor } from "./player-profiles.js";
import { optionsObject, userId } from "./preferences.js";
import { rankLabel, rankScore } from "./ranks.js";
import { lineFields } from "./social.js";
import { TFT_QUEUES } from "./commands.js";
import { nextRosterBatch, paginateFields, ROSTER_ACTIONS, rosterControls } from "./roster-pages.js";
import { leaseRecord, readRecord, releaseRecord, writeRecord } from "./store.js";

const ACCOUNT_HOST = "https://americas.api.riotgames.com";
const RANK_HOST = "https://na1.api.riotgames.com";
const REQUEST_TIMEOUT = 8_000;
const LOOKUP_BUDGET = 24_000;
const sortRank = (a, b) => (rankScore(b) ?? -1) - (rankScore(a) ?? -1) || (b?.leaguePoints ?? 0) - (a?.leaguePoints ?? 0);

class TftCredentialError extends UserFacingError {}

export function assertTftAvailable(interaction, env) {
  if (!env.DISCORD_GUILD_ID || interaction.guild_id !== env.DISCORD_GUILD_ID) {
    throw new UserFacingError("Use /tft in the configured tracking server.");
  }
  if (!env.RIOT_TFT_API_KEY?.trim() || env.RIOT_TFT_API_KEY.trim() === env.RIOT_API_KEY?.trim()) {
    throw new TftCredentialError("TFT needs its own Riot API credential. Ask the bot owner to configure it.");
  }
}

async function tftJson(env, url, ttl, deadline) {
  // Separate key and cache namespace. A TFT cooldown must never pause League.
  const scope = { MONITOR_DB: env.MONITOR_DB, RIOT_API_KEY: env.RIOT_TFT_API_KEY.trim() };
  const key = await cacheKey("tft", [scope.RIOT_API_KEY, url]);
  const cached = await cacheRead(scope, key);
  if (cached != null) return cached;
  await checkRiotCooldown(scope, url);
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new UserFacingError("Lookup timed out.");
  const response = await fetch(url, {
    headers: { "X-Riot-Token": scope.RIOT_API_KEY },
    redirect: "error", signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT, remaining)),
  });
  if (response.status === 401 || response.status === 403) {
    throw new TftCredentialError("The Riot TFT credential is invalid, expired, or not allowed to use TFT.");
  }
  if (response.status === 429) throw await recordRiotCooldown(scope, url, response.headers.get("Retry-After"));
  if (response.status === 404) throw new UserFacingError("Riot could not find this account or its NA TFT record.");
  if (!response.ok) throw new UserFacingError("Riot TFT data is temporarily unavailable.");
  const body = await response.json();
  await cacheWrite(scope, key, body, ttl);
  return body;
}

async function loadRank(env, riotId, queueType, deadline) {
  const { gameName, tagLine } = parseRiotId(riotId);
  // Resolve with the TFT key; don't assume a stored League PUUID can be reused.
  const account = await tftJson(env, `${ACCOUNT_HOST}/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`, 5 * 60_000, deadline);
  const canonicalId = `${account?.gameName}#${account?.tagLine}`;
  if (typeof account?.puuid !== "string" || !account.puuid || !account.gameName || !account.tagLine || canonicalId.toLowerCase() !== `${gameName}#${tagLine}`.toLowerCase()) {
    throw new UserFacingError("Riot did not confirm the saved Riot ID.");
  }
  const entries = await tftJson(env, `${RANK_HOST}/tft/league/v1/by-puuid/${encodeURIComponent(account.puuid)}`, 60_000, deadline);
  if (!Array.isArray(entries)) throw new UserFacingError("Riot returned an invalid TFT rank response.");
  const rank = entries.find((entry) => entry?.queueType === queueType);
  if (rank && ((rank.puuid && rank.puuid !== account.puuid) || rankScore(rank) === null || !Number.isInteger(rank.leaguePoints))) {
    throw new UserFacingError("Riot returned an invalid TFT rank.");
  }
  return { riotId: canonicalId, puuid: account.puuid, rank: rank ?? null };
}

function renderTftLeaderboard(view) {
  const { loaded, failures, roster } = view;
  const queue = TFT_QUEUES[view.queue];
  const pending = roster.length - loaded.length;
  const grouped = new Map(), seen = new Set();
  for (const account of loaded) {
    if (seen.has(account.puuid)) continue;
    seen.add(account.puuid);
    const id = account.profileId ? `profile:${account.profileId}` : `account:${account.puuid}`;
    if (!grouped.has(id)) grouped.set(id, { name: account.playerName, accounts: [] });
    grouped.get(id).accounts.push(account);
  }
  const players = [...grouped.values()].map((group) => {
    group.accounts.sort((a, b) => sortRank(a.rank, b.rank) || a.riotId.localeCompare(b.riotId));
    const best = group.accounts[0];
    const displayName = group.accounts.length === 1 ? accountLabel(best.riotId, group.name) : group.name;
    return { ...group, name: displayName, bestRank: best.rank };
  }).sort((a, b) => sortRank(a.bestRank, b.bestRank) || a.name.localeCompare(b.name));
  const accounts = (player) => player.accounts.length > 1 ? player.accounts
    .map(({ riotId, rank }) => `↳ ${escapeProfileText(riotId)} — ${rank ? rankLabel(rank) : "Unranked"}`) : [];
  const ranked = players.filter((player) => player.bestRank);
  const rankedLines = ranked.flatMap((player) => {
    const position = ranked.findIndex((other) => sortRank(other.bestRank, player.bestRank) === 0) + 1;
    return [`**${position}. ${escapeProfileText(player.name)}** — ${rankLabel(player.bestRank)}`, ...accounts(player)];
  });
  const { fields, page, pages } = paginateFields([
      ...lineFields("Standings", rankedLines.length ? rankedLines : ["No ranked accounts found in this queue."]),
      ...lineFields("Unranked", players.filter((p) => !p.bestRank).flatMap((p) => [escapeProfileText(p.name), ...accounts(p)])),
      ...lineFields("Could not load", failures.map(({ riotId, playerName, error }) => `${escapeProfileText(accountLabel(riotId, playerName))}: ${error}`)),
  ], view.page);
  view.page = page;
  const payload = featureMessage("", [{
    title: `TFT leaderboard — ${queue.label}${pending ? " (incomplete)" : ""}`,
    description: `NA • ${loaded.length}/${roster.length} accounts loaded\nEach linked person is ranked by their highest official TFT rank. LP stays separate per account.${pending ? "\nStandings are provisional until all accounts load." : ""}`,
    fields,
    footer: { text: `Official Riot TFT ranks • Active tracked NA accounts • No League matches or LP included${pages > 1 ? ` • Page ${page + 1}/${pages}` : ""}` },
  }]);
  payload.components = rosterControls("tft", view, page, pages, pending);
  return payload;
}

export async function tftCommand(interaction, env) {
  assertTftAvailable(interaction, env);
  if (interaction.data.options?.[0]?.name !== "leaderboard") throw new UserFacingError("Use /tft leaderboard.");
  const options = optionsObject(interaction);
  const queueKey = options.queue ?? "solo", queue = TFT_QUEUES[queueKey];
  if (!queue?.queueType) throw new UserFacingError("Choose Ranked or Double Up.");
  const state = await readState(env.MONITOR_DB);
  const accounts = [...new Map(trackerEntries(state).filter(({ tracker }) => !tracker.monitor_paused && !tracker.removed_at)
    .map(({ tracker }) => [tracker.summoner.riot_id.toLowerCase(), {
      riotId: tracker.summoner.riot_id, profileId: tracker.player_profile_id, playerName: playerNameFor(state, tracker),
    }])).values()];
  if (!accounts.length) throw new UserFacingError("No active tracked NA accounts. An admin can add accounts with /track.");
  const view = { id: crypto.randomUUID(), owner: userId(interaction), guild: interaction.guild_id, channel: interaction.channel_id,
    queue: queueKey, roster: accounts.map((a) => a.riotId), accounts, loaded: [], attempted: [], failures: [], expires: Date.now() + 3600_000 };
  await loadTftBatch(view, env);
  const payload = renderTftLeaderboard(view);
  if (payload.components.length) await writeRecord(env.MONITOR_DB, `tft:${view.id}`, view, view.expires);
  return payload;
}

async function loadTftBatch(view, env) {
  const queue = TFT_QUEUES[view.queue];
  const byId = new Map(view.accounts.map((entry) => [entry.riotId, entry]));
  const loaded = new Map(view.loaded.map((entry) => [entry.requested, entry]));
  const failed = new Map(view.failures.map((entry) => [entry.riotId, entry]));
  const attempted = new Set(view.attempted);
  const pending = nextRosterBatch(view.roster, loaded, view.attempted);
  const deadline = Date.now() + LOOKUP_BUDGET;
  let limited = false;
  // Up to two accounts at a time and ten per click. No background polling.
  for (let i = 0; i < pending.length; i += 2) {
    const batch = pending.slice(i, i + 2).map((id) => byId.get(id));
    const results = await Promise.allSettled(batch.map((entry) => loadRank(env, entry.riotId, queue.queueType, deadline)));
    for (const [index, result] of results.entries()) {
      const entry = batch[index], id = entry.riotId;
      attempted.delete(id); attempted.add(id);
      if (result.status === "fulfilled") {
        loaded.set(id, { ...entry, ...result.value, requested: id });
        failed.delete(id);
      } else {
        if (result.reason instanceof TftCredentialError) throw result.reason;
        if (result.reason instanceof RiotRateLimitError) limited = true;
        failed.set(id, { ...entry, error: result.reason instanceof UserFacingError ? result.reason.message : "TFT lookup unavailable." });
      }
    }
  }
  if (!loaded.size && (limited || attempted.size >= view.roster.length)) throw new UserFacingError(limited ? "Riot is rate-limiting TFT requests. Try again shortly." : "No TFT ranks could be loaded from Riot. Try again shortly.");
  view.loaded = [...loaded.values()];
  view.failures = [...failed.values()];
  view.attempted = [...attempted];
}

export async function resolveTftView(interaction, env) {
  assertTftAvailable(interaction, env);
  const [prefix, id, action, extra] = String(interaction.data.custom_id).split(":");
  if (prefix !== "tft" || !/^[0-9a-f-]{36}$/.test(id ?? "") || !ROSTER_ACTIONS.includes(action) || extra) throw new UserFacingError("Unsupported TFT leaderboard control.");
  const key = `tft:${id}`;
  const view = await readRecord(env.MONITOR_DB, key);
  if (!view) throw new UserFacingError("This TFT leaderboard expired. Run /tft leaderboard again.");
  if (view.owner !== userId(interaction) || view.guild !== interaction.guild_id || view.channel !== interaction.channel_id) throw new UserFacingError("Only the requester can update this TFT leaderboard.");
  return { key, view, action };
}

export async function updateTftView(interaction, env) {
  const { key } = await resolveTftView(interaction, env);
  const owner = crypto.randomUUID();
  if (!await leaseRecord(env.MONITOR_DB, key, owner)) throw new UserFacingError("This TFT leaderboard is already updating.");
  try {
    const { view, action } = await resolveTftView(interaction, env);
    if (action === "next") await loadTftBatch(view, env);
    else view.page = (view.page ?? 0) + (action === "nextpage" ? 1 : -1);
    const payload = renderTftLeaderboard(view);
    await writeRecord(env.MONITOR_DB, key, view, view.expires);
    return payload;
  } finally { await releaseRecord(env.MONITOR_DB, key, owner); }
}
