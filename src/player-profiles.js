import { UserFacingError } from "./errors.js";

export const ACCOUNT_PROFILE_ACTIONS = ["link", "unlink", "rename", "accounts"];
export const PROFILE_EDIT_ACTIONS = ["link", "unlink", "rename"];
export const normalizePlayerName = (name) => String(name ?? "").normalize("NFKC").trim().replace(/ +/g, " ").toLowerCase();
export const escapeProfileText = (value) => String(value).replace(/[\\`*_~|<>\[\]]/g, "\\$&").replace(/[\r\n]/g, " ");

export function validatePlayerName(value) {
  if (typeof value !== "string") throw new UserFacingError("Enter a player display name.");
  const name = value.normalize("NFKC").trim().replace(/ +/g, " ");
  if (!name || name.length > 32 || !/^[\p{L}\p{M}\p{N} ._'’-]+$/u.test(name)) {
    throw new UserFacingError("Use a display name of 1–32 characters: letters, numbers, spaces, periods, apostrophes, underscores or hyphens.");
  }
  return name;
}

export function findPlayerProfile(state, name) {
  const normalized = normalizePlayerName(name);
  return Object.entries(state.player_profiles ?? {}).find(([, profile]) => normalizePlayerName(profile.name) === normalized);
}

export const playerNameFor = (state, tracker) => state.player_profiles?.[tracker.player_profile_id]?.name ?? null;
export const accountLabel = (riotId, playerName) => playerName ? `${playerName} — ${riotId}` : riotId;

export function linkPlayerAccount(state, tracker, input) {
  const name = validatePlayerName(input);
  const current = playerNameFor(state, tracker);
  if (current && normalizePlayerName(current) !== normalizePlayerName(name)) {
    throw new UserFacingError(`That account is already linked to ${current}. Unlink it first before moving it to another player.`);
  }
  let found = findPlayerProfile(state, name);
  if (!found) {
    found = [crypto.randomUUID(), { name }];
    state.player_profiles ??= {};
    state.player_profiles[found[0]] = found[1];
  }
  tracker.player_profile_id = found[0];
  return found[1].name;
}

// Additive validation: old states need no migration. Links use the existing stable
// tracker, not a Riot ID string, so renames do not move an account to another person.
export function validatePlayerProfiles(state, trackers) {
  const profiles = state.player_profiles === undefined ? {} : state.player_profiles;
  if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) throw new Error("Invalid player profiles");
  const seen = new Set();
  for (const [id, profile] of Object.entries(profiles)) {
    if (!id || !profile || typeof profile.name !== "string" || validatePlayerName(profile.name) !== profile.name) throw new Error("Invalid player profile");
    const key = normalizePlayerName(profile.name);
    if (seen.has(key)) throw new Error("Duplicate player profile name");
    seen.add(key);
  }
  for (const tracker of trackers) {
    if (tracker.player_profile_id !== undefined && (typeof tracker.player_profile_id !== "string" || !Object.hasOwn(profiles, tracker.player_profile_id))) {
      throw new Error("Unknown player profile link");
    }
  }
}
