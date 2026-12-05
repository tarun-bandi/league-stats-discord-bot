import { ACTIVE_TRACKER_LIMIT, acquireLease, monitorEnabled, releaseLease, readState, saveState, trackerEntries, validateMonitorState, resolveTrackedAccount } from "./monitor.js";
import { optionsObject } from "./preferences.js";
import { parseRiotId } from "./index.js";
import { RiotRateLimitError, UserFacingError } from "./errors.js";
import { accountLabel, escapeProfileText, playerNameFor } from "./player-profiles.js";
import { checkRiotCooldown, recordRiotCooldown } from "./data-cache.js";
import { writeMonitorSnapshot } from "./monitor-snapshot.js";
import { enqueueTrackAdd, nextTrackAdd, trackQueueLines, updateTrackAdd } from "./track-add-queue.js";

const normalize = (value) => String(value).trim().toLowerCase();
export function assertMonitorAdmin(interaction, env) {
  let permissions = 0n;
  try { permissions = BigInt(interaction.member?.permissions ?? "0"); } catch { /* Deny malformed permissions. */ }
  if (!(permissions & (8n | 32n))) throw new UserFacingError("Manage Server or Administrator permission is required.");
  if (!env.DISCORD_GUILD_ID || interaction.guild_id !== env.DISCORD_GUILD_ID) throw new UserFacingError("Tracking controls are only available in the configured alerts server.");
}

class EnrollmentRetry extends UserFacingError {}

async function riot(env, path, { accountLookup = false } = {}) {
  await checkRiotCooldown(env, path);
  let response;
  try {
    // This Worker's compatibility date doesn't support redirect: "error".
    // Inspect redirects without following them or forwarding the Riot token.
    response = await fetch(path, { headers: { "X-Riot-Token": env.RIOT_API_KEY }, redirect: "manual", signal: AbortSignal.timeout(6_000) });
  } catch { throw new EnrollmentRetry("Riot is temporarily unavailable."); }
  if (response.status >= 300 && response.status < 400) throw new UserFacingError("Riot returned an unexpected redirect; tracking was not changed.");
  if (response.status === 429) throw await recordRiotCooldown(env, path, response.headers.get("Retry-After"));
  if ([401, 403].includes(response.status)) throw new EnrollmentRetry("The Riot credential is invalid or expired.");
  if (accountLookup && response.status === 404) throw new UserFacingError("Riot ID not found. Check the name and tag.");
  if (response.status === 404 || response.status >= 500) throw new EnrollmentRetry("Riot data is temporarily unavailable.");
  if (!response.ok) throw new UserFacingError(`Riot rejected the request (HTTP ${response.status}).`);
  try { return await response.json(); } catch { throw new EnrollmentRetry("Riot returned an invalid response."); }
}

async function freshBaseline(env, tracker, now) {
  const ids = await riot(env, `https://americas.api.riotgames.com/lol/match/v5/matches/by-puuid/${encodeURIComponent(tracker.summoner.puuid)}/ids?start=0&count=1`);
  if (!Array.isArray(ids)) throw new EnrollmentRetry("Riot returned an invalid match baseline.");
  const previous = tracker.newest_completed_match;
  if (ids[0]) {
    const match = await riot(env, `https://americas.api.riotgames.com/lol/match/v5/matches/${encodeURIComponent(ids[0])}`);
    if (!Array.isArray(match?.info?.participants) || !match.info.participants.some((p) => p?.puuid === tracker.summoner.puuid) ||
        !Number.isFinite(new Date(match.info.gameStartTimestamp).getTime()) || !(match.info.gameStartTimestamp > 0)) {
      throw new EnrollmentRetry("Riot did not verify the match baseline.");
    }
    tracker.newest_completed_match = { id: ids[0], started_at: new Date(match.info.gameStartTimestamp).toISOString(), source: "riot" };
  } else tracker.newest_completed_match = null;
  tracker.riot_newest_completed_match_id = ids[0] ?? null;
  tracker.baseline_history ??= [];
  tracker.baseline_history.push({ at: now, previous_cursor: previous, cursor: tracker.newest_completed_match });
  tracker.baseline = { ...(tracker.baseline ?? {}), initialized_at: now, cutoff: tracker.newest_completed_match };
  tracker.riot_cursor_initialized_at = now;
  tracker.monitor_started_at = now;
  tracker.newest_live_game_id = null;
  tracker.monitor_paused = false;
  delete tracker.removed_at;
  // A resumed player's old rank must not produce an old demotion alert.
  delete tracker.rank_checked_at;
  delete tracker.rank_snapshot;
}

const isActive = (tracker) => !tracker.removed_at && !tracker.monitor_paused;
const fullRoster = (entries) => entries.filter(({ tracker }) => isActive(tracker)).length >= ACTIVE_TRACKER_LIMIT;
const capacityError = () => new UserFacingError(`${ACTIVE_TRACKER_LIMIT} accounts are already active. Pause or archive one before enabling another.`);

function existingEnrollment(tracker) {
  if (tracker.monitor_paused) throw new UserFacingError("Account is already tracked but paused. Use /track resume.");
  return { result: "already tracking", changed: false };
}

async function applyTrackAdd(env, state, job) {
  const entries = trackerEntries(state);
  // Recover a save that succeeded before the queue update. Even if an admin
  // since paused/archived the account, the old job must not re-enroll it.
  if (entries.some(({ tracker }) => tracker.last_track_add_request_id === job.id)) return { result: "added", changed: false };
  const riotId = parseRiotId(job.riotId);
  let entry = entries.find(({ tracker }) => normalize(tracker.summoner.riot_id) === normalize(riotId.display));
  if (entry && !entry.tracker.removed_at) return existingEnrollment(entry.tracker);
  if (fullRoster(entries)) throw capacityError();
  const account = await riot(env, `https://americas.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(riotId.gameName)}/${encodeURIComponent(riotId.tagLine)}`, { accountLookup: true });
  if (![account?.puuid, account?.gameName, account?.tagLine].every((field) => typeof field === "string" && field)) {
    throw new EnrollmentRetry("Riot did not return a complete account.");
  }
  entry ??= entries.find(({ tracker }) => tracker.summoner.puuid === account.puuid);
  if (entry && !entry.tracker.removed_at) return existingEnrollment(entry.tracker);
  if (entry && entry.tracker.summoner.puuid !== account.puuid) throw new UserFacingError("This Riot ID belongs to a different account than its saved tracker.");
  const now = new Date().toISOString();
  const tracker = entry?.tracker ?? { summoner: {}, baseline: {}, newest_completed_match: null, reported_games: {}, initialized_at: now };
  Object.assign(tracker.summoner, { riot_id: `${account.gameName}#${account.tagLine}`, puuid: account.puuid, riot_account_checked_at: now });
  await freshBaseline(env, tracker, now);
  tracker.last_track_add_request_id = job.id;
  if (!entry) state.additional_summoners[`na:${crypto.randomUUID()}`] = tracker;
  state.roster_version = 2;
  validateMonitorState(state);
  return { result: "added", changed: true };
}

export async function drainTrackAdds(env) {
  const db = env.MONITOR_DB;
  if (!monitorEnabled(env) || !db || !env.RIOT_API_KEY) return { status: "disabled" };
  if (!await nextTrackAdd(db, Date.now())) return { status: "idle" };
  const owner = crypto.randomUUID();
  if (!await acquireLease(db, Date.now(), owner)) return { status: "busy" };
  try {
    const item = await nextTrackAdd(db, Date.now());
    if (!item) return { status: "idle" };
    const state = await readState(db);
    let outcome;
    try { outcome = await applyTrackAdd(env, state, item.job); }
    catch (error) {
      if (!(error instanceof UserFacingError)) throw error;
      const now = Date.now(), attempts = item.job.attempts + 1;
      const retry = error instanceof EnrollmentRetry || error instanceof RiotRateLimitError;
      if (retry && attempts < 8) {
        const delay = Math.min(15, 2 ** attempts) * 60_000;
        await updateTrackAdd(db, item, owner, { status: "pending", attempts, retryAt: Math.max(now + delay, error.retryAt ?? 0), result: error.message }, now);
        return { status: "retry" };
      }
      await updateTrackAdd(db, item, owner, { status: "failed", attempts, result: error.message }, now);
      return { status: "failed" };
    }
    if (outcome.changed) {
      // Keep the lease through the result write. This does not change the
      // monitor's check timestamps or any other account's history.
      const saved = await writeMonitorSnapshot(db, owner, state, new Date().toISOString(), { checkpoint: true });
      if (saved.meta?.changes !== 1) throw new Error("Tracking enrollment lost its monitor lease");
    }
    await updateTrackAdd(db, item, owner, { status: "succeeded", result: outcome.result }, Date.now());
    return { status: "succeeded" };
  } finally { await releaseLease(db, owner); }
}

export async function trackingCommand(interaction, env) {
  assertMonitorAdmin(interaction, env);
  const action = interaction.data.options?.[0]?.name;
  const options = optionsObject(interaction);
  if (action === "add") {
    const riotId = parseRiotId(options.summoner);
    return enqueueTrackAdd(env.MONITOR_DB, riotId.display, interaction.id);
  }
  if (action === "list") {
    const state = await readState(env.MONITOR_DB);
    const entries = trackerEntries(state);
    const active = entries.filter(({ tracker }) => isActive(tracker)).length;
    const page = options.page ?? 1, pages = Math.max(1, Math.ceil(entries.length / 10));
    if (!Number.isInteger(page) || page < 1 || page > pages) throw new UserFacingError(`Choose a roster page from 1 to ${pages}.`);
    const lines = entries.slice((page - 1) * 10, page * 10).map(({ tracker }) =>
      `${escapeProfileText(accountLabel(tracker.summoner.riot_id, playerNameFor(state, tracker))).slice(0, 94)} — ${tracker.removed_at ? "archived" : tracker.monitor_paused ? "paused" : "active"}`);
    const roster = `Tracking roster — page ${page}/${pages} (${active}/${ACTIVE_TRACKER_LIMIT} active; ${entries.length} saved)\n${lines.join("\n")}\nAlerts: ${state.alert_mode === "completed" ? "completed only" : "live + completed"}. Archived history is retained.`;
    const queue = await trackQueueLines(env.MONITOR_DB);
    return queue ? `${roster}\n\n${queue}`.slice(0, 2000) : roster;
  }
  const owner = crypto.randomUUID();
  const now = new Date().toISOString();
  if (!await acquireLease(env.MONITOR_DB, Date.now(), owner)) throw new UserFacingError("The monitor is checking games. Try again in a few seconds.");
  try {
    const state = await readState(env.MONITOR_DB);
    const entries = trackerEntries(state);
    state.roster_version = 2;
    let result;
    if (action === "alerts") {
      if (!["all", "completed"].includes(options.mode)) throw new UserFacingError("Choose a supported alert mode.");
      state.alert_mode = options.mode;
      result = `Alert mode is now ${options.mode === "all" ? "live + completed" : "completed only"}. Existing live messages will still receive completion edits.`;
    } else if (action === "notifications") {
      if (!/^\d+$/.test(String(options.owner ?? ""))) throw new UserFacingError("Select a notification recipient.");
      state.health_notification_owner = String(options.owner);
      result = "Credential failure/recovery notifications will be sent privately to the selected user. No mentions are generated.";
    } else {
      const riotId = parseRiotId(options.summoner);
      const entry = entries.find(({ tracker }) => normalize(tracker.summoner.riot_id) === normalize(riotId.display));
      if (action === "resume" && entry && !isActive(entry.tracker) && fullRoster(entries)) throw capacityError();
      if (!entry) throw new UserFacingError("That account is not in the saved roster. Use /track list.");
      if (action === "pause" || action === "remove") {
        entry.tracker.monitor_paused = true;
        if (action === "remove") entry.tracker.removed_at = now;
        result = `${entry.tracker.summoner.riot_id} is ${action === "remove" ? "archived" : "paused"}. History is retained and existing live alerts will finish.`;
      } else if (action === "resume") {
        if (isActive(entry.tracker)) throw new UserFacingError("That tracker is already active.");
        // Resolve by stable ID, never trust a reused Riot ID when resuming.
        await resolveTrackedAccount(env, entry.tracker, Date.now(), { force: true });
        await freshBaseline(env, entry.tracker, now);
        result = `Resumed ${entry.tracker.summoner.riot_id} from now. Games played while paused will not be replayed.`;
      } else throw new UserFacingError("Unknown tracking action.");
    }
    validateMonitorState(state);
    await saveState(env.MONITOR_DB, owner, state, now);
    return result;
  } finally { await releaseLease(env.MONITOR_DB, owner); }
}
