import { cacheKey, cacheRead, cacheWrite, checkRiotCooldown, recordRiotCooldown } from "./data-cache.js";
import { RiotRateLimitError, UserFacingError } from "./errors.js";
import { parseRiotId } from "./index.js";
import { featureMessage } from "./features.js";
import { readState, trackerEntries } from "./monitor.js";
import { accountLabel, escapeProfileText, playerNameFor } from "./player-profiles.js";
import { optionsObject } from "./preferences.js";
import { rankLabel, rankScore } from "./ranks.js";
import { lineFields } from "./social.js";
import { TFT_QUEUES } from "./commands.js";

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

function renderTftLeaderboard(loaded, failures, queue) {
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
  return featureMessage("", [{
    title: `TFT leaderboard — ${queue.label}${failures.length ? " (incomplete)" : ""}`,
    description: `NA • ${loaded.length}/${loaded.length + failures.length} accounts loaded\nEach linked person is ranked by their highest official TFT rank. LP stays separate per account.`,
    fields: [
      ...lineFields("Standings", rankedLines.length ? rankedLines : ["No ranked accounts found in this queue."]),
      ...lineFields("Unranked", players.filter((p) => !p.bestRank).flatMap((p) => [escapeProfileText(p.name), ...accounts(p)])),
      ...lineFields("Could not load", failures.map(({ riotId, playerName, error }) => `${escapeProfileText(accountLabel(riotId, playerName))}: ${error}`)),
    ],
    footer: { text: "Official Riot TFT ranks • Active tracked NA accounts • No League matches or LP included" },
  }]);
}

export async function tftCommand(interaction, env) {
  assertTftAvailable(interaction, env);
  if (interaction.data.options?.[0]?.name !== "leaderboard") throw new UserFacingError("Use /tft leaderboard.");
  const options = optionsObject(interaction);
  const queue = TFT_QUEUES[options.queue ?? "solo"];
  if (!queue?.queueType) throw new UserFacingError("Choose Ranked or Double Up.");
  const state = await readState(env.MONITOR_DB);
  const roster = [...new Map(trackerEntries(state).filter(({ tracker }) => !tracker.monitor_paused && !tracker.removed_at)
    .map(({ tracker }) => [tracker.summoner.riot_id.toLowerCase(), {
      riotId: tracker.summoner.riot_id, profileId: tracker.player_profile_id, playerName: playerNameFor(state, tracker),
    }])).values()];
  if (!roster.length) throw new UserFacingError("No active tracked NA accounts. An admin can add accounts with /track.");
  const deadline = Date.now() + LOOKUP_BUDGET;
  const loaded = [], failures = [];
  let limited = false;
  // Up to two accounts at a time. Twenty external reads at most, and no cron.
  for (let i = 0; i < roster.length; i += 2) {
    const batch = roster.slice(i, i + 2);
    const results = await Promise.allSettled(batch.map((entry) => loadRank(env, entry.riotId, queue.queueType, deadline)));
    for (const [index, result] of results.entries()) {
      const entry = batch[index];
      if (result.status === "fulfilled") loaded.push({ ...entry, ...result.value });
      else {
        if (result.reason instanceof TftCredentialError) throw result.reason;
        if (result.reason instanceof RiotRateLimitError) limited = true;
        failures.push({ ...entry, error: result.reason instanceof UserFacingError ? result.reason.message : "TFT lookup unavailable." });
      }
    }
  }
  if (!loaded.length) throw new UserFacingError(limited ? "Riot is rate-limiting TFT requests. Try again shortly." : "No TFT ranks could be loaded from Riot. Try again shortly.");
  return renderTftLeaderboard(loaded, failures, queue);
}
