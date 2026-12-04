import { readState, trackerEntries } from "./monitor.js";
import { accountLabel, playerNameFor } from "./player-profiles.js";

// Display metadata is optional: an unavailable roster shouldn't break a game
// lookup. Only the configured server may render the shared names.
export async function readProfileDisplayState(env, guildId) {
  if (!env.MONITOR_DB || !env.DISCORD_GUILD_ID || guildId !== env.DISCORD_GUILD_ID) return null;
  try { return await readState(env.MONITOR_DB); }
  catch { return null; }
}

export function profileNameForPuuid(state, puuid) {
  if (!state || !puuid) return null;
  const entry = trackerEntries(state).find(({ tracker }) => tracker.summoner.puuid === puuid);
  return entry ? playerNameFor(state, entry.tracker) : null;
}

export async function lookupAccountLabel(env, guildId, platform, puuid, riotId) {
  if (platform !== "na1" || !puuid) return riotId;
  const state = await readProfileDisplayState(env, guildId);
  return accountLabel(riotId, profileNameForPuuid(state, puuid));
}
