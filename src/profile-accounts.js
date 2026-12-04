import { acquireLease, releaseLease, readState, saveState, trackerEntries, validateMonitorState } from "./monitor.js";
import { assertMonitorAdmin } from "./tracking.js";
import { optionsObject } from "./preferences.js";
import { UserFacingError } from "./errors.js";
import { accountLabel, escapeProfileText, findPlayerProfile, linkPlayerAccount, playerNameFor, validatePlayerName } from "./player-profiles.js";

export function assertProfileGuild(interaction, env) {
  if (!env.DISCORD_GUILD_ID || interaction.guild_id !== env.DISCORD_GUILD_ID) throw new UserFacingError("Player account profiles are only available in the configured tracking server.");
}

function accountsList(state, options) {
  const profile = options.name === undefined ? null : findPlayerProfile(state, validatePlayerName(options.name));
  if (options.name !== undefined && !profile) throw new UserFacingError("No player profile has that name. Use /profile link to create one.");
  const accounts = trackerEntries(state).filter(({ tracker }) => !profile || tracker.player_profile_id === profile[0])
    .map(({ tracker }) => ({ label: accountLabel(tracker.summoner.riot_id, playerNameFor(state, tracker) ?? "Unassigned"),
      status: tracker.removed_at ? "archived" : tracker.monitor_paused ? "paused" : "active" }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const pages = Math.max(1, Math.ceil(accounts.length / 10));
  const page = options.page ?? 1;
  if (!Number.isInteger(page) || page < 1 || page > pages) throw new UserFacingError(`Choose an accounts page from 1 to ${pages}.`);
  return `Player accounts${profile ? ` — ${escapeProfileText(profile[1].name)}` : ""} (page ${page}/${pages})\n` +
    (accounts.slice((page - 1) * 10, page * 10).map((account) => `${escapeProfileText(account.label)} · ${account.status}`).join("\n") || "No linked accounts.") +
    "\n/leaderboard combines linked accounts; individual stats and game histories stay separate. /profile set/show/clear still manage your personal defaults.";
}

export async function accountProfileCommand(interaction, env) {
  assertProfileGuild(interaction, env);
  const action = interaction.data.options?.[0]?.name;
  const options = optionsObject(interaction);
  if (action === "accounts") return accountsList(await readState(env.MONITOR_DB), options);
  assertMonitorAdmin(interaction, env);
  const owner = crypto.randomUUID();
  if (!await acquireLease(env.MONITOR_DB, Date.now(), owner)) throw new UserFacingError("The monitor is checking games. Try again in a few seconds.");
  try {
    const state = await readState(env.MONITOR_DB);
    let result;
    if (action === "rename") {
      const from = findPlayerProfile(state, validatePlayerName(options.name));
      if (!from) throw new UserFacingError("No player profile has that name.");
      const name = validatePlayerName(options.to);
      const collision = findPlayerProfile(state, name);
      if (collision && collision[0] !== from[0]) throw new UserFacingError("That player name already exists. Profiles were not merged.");
      from[1].name = name;
      result = `Player profile renamed to ${escapeProfileText(name)}. All linked accounts are unchanged.`;
    } else {
      const tracker = trackerEntries(state).find(({ tracker }) => tracker.summoner.riot_id.toLowerCase() === String(options.summoner ?? "").trim().toLowerCase())?.tracker;
      if (!tracker) throw new UserFacingError("That account is not tracked. Add it with /track add first, then link it to a player.");
      if (action === "link") {
        const name = linkPlayerAccount(state, tracker, options.name);
        result = `Linked ${escapeProfileText(tracker.summoner.riot_id)} to ${escapeProfileText(name)}. Match history and tracking status are unchanged.`;
      } else if (action === "unlink") {
        delete tracker.player_profile_id;
        result = `Unlinked ${escapeProfileText(tracker.summoner.riot_id)} from its player profile. The account is still tracked; its history is unchanged.`;
      } else throw new UserFacingError("Unknown player profile action.");
    }
    validateMonitorState(state);
    await saveState(env.MONITOR_DB, owner, state, new Date().toISOString());
    return result;
  } finally { await releaseLease(env.MONITOR_DB, owner); }
}
