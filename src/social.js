import { RiotRateLimitError } from "./errors.js";
import { opggStats, sourceNote } from "./opgg.js";
import { aggregateMatches, parseRiotId, resolveAccount, getRegion, getMode, loadMoreMatches, UserFacingError } from "./index.js";
import { optionsObject, userId } from "./preferences.js";
import { featureMessage } from "./features.js";
import { readState, trackerEntries } from "./monitor.js";
import { readRecord, writeRecord, leaseRecord, releaseRecord } from "./store.js";
import { LEADERBOARD_METRICS } from "./commands.js";
import { queueName, modeNote } from "./league.js";
import { accountLabel, escapeProfileText, playerNameFor } from "./player-profiles.js";
import { readProfileDisplayState } from "./profile-display.js";
import { leaderboardSample, groupLeaderboardRows } from "./leaderboard-sample.js";
import { nextRosterBatch, paginateFields, ROSTER_ACTIONS, rosterControls } from "./roster-pages.js";
import { renderScorecard } from "./leaderboard-scorecard.js";

const TTL = 3600_000;
const asInteraction = (query) => ({ data: { options: Object.entries(query).map(([name, value]) => ({ name, value })) } });
const safeName = (name) => name.replace(/[\\`*_~|<>]/g, "");
const integer = (value, fallback, max) => {
  const n = Number(value ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new UserFacingError(`Choose a whole number from 1 to ${max}.`);
  return n;
};

export async function playerStats(query, env, window, count) {
  try { return await riotPlayerStats(query, env, window, count); }
  catch (error) {
    if (!(error instanceof RiotRateLimitError)) throw error;
    const { rows, ...fallback } = await opggStats(query, env, window, count);
    return fallback;
  }
}

async function riotPlayerStats(query, env, window, count) {
  const interaction = asInteraction(query);
  const account = await resolveAccount(env, parseRiotId(query.summoner), getRegion(interaction));
  const snapshot = { startTime: window.startTime, endTime: window.endTime, account, matches: [], offset: 0 };
  await loadMoreMatches(interaction, env, snapshot, count);
  const { rows, ...stats } = aggregateMatches(snapshot.matches, account.puuid, query.days);
  const riotId = `${account.gameName}#${account.tagLine}`;
  return { name: safeName(riotId), riotId, puuid: account.puuid, ...stats,
    ...(query.metric ? { sample: leaderboardSample(rows) } : {}),
    hours: rows.reduce((sum, row) => sum + row.duration, 0) / 3600, capped: snapshot.more, accountId: `${query.region ?? "na"}:${parseRiotId(query.summoner).display.toLowerCase()}` };
}

export function rankPlayers(players, metric, minimum) {
  return players.filter((p) => p.games >= minimum && Number.isFinite(p[metric]))
    .sort((a, b) => b[metric] - a[metric] || a.name.localeCompare(b.name))
    .map((player, i, sorted) => ({ ...player, position: sorted.findIndex((other) => other[metric] === player[metric]) + 1 }));
}
const format = (metric, value) => value == null ? "N/A" : `${Number(value).toFixed(metric === "games" ? 0 : metric === "winRate" ? 1 : 2)}${metric === "winRate" ? "%" : metric === "hours" ? "h" : ""}`;
const context = (view) => `Last ${view.query.days} days • ${view.query.mode ? queueName(view.query.mode) : "All modes"} • Through <t:${view.endTime}:f>`;

export const lineFields = (name, lines) => {
  const fields = [];
  for (const line of lines) {
    let field = fields.at(-1);
    if (!field || field.value.length + line.length + 1 > 1024) {
      field = { name: fields.length ? `${name} (continued)` : name, value: "" }; fields.push(field);
    }
    field.value += `${field.value ? "\n" : ""}${line}`;
  }
  return fields;
};

const riotId = (p) => p.riotId ?? (p.source === "opgg" ? p.summoner : null) ?? p.name;
const accountName = (p) => p.accounts?.length === 1 ? accountLabel(riotId(p.accounts[0]), p.name) : p.accounts ? p.name : riotId(p);

function leaderboardModel(view, state) {
  const metric = view.query.metric;
  const label = LEADERBOARD_METRICS.find(([, key]) => key === metric)[0];
  const pending = view.roster.length - view.players.length;
  const profilesByPuuid = new Map(), rosterNames = new Map();
  for (const { tracker } of state ? trackerEntries(state) : []) {
    const name = playerNameFor(state, tracker);
    if (!name) continue;
    rosterNames.set(tracker.summoner.riot_id, name);
    if (tracker.summoner.puuid) profilesByPuuid.set(tracker.summoner.puuid, { id: tracker.player_profile_id, name });
  }
  const entries = groupLeaderboardRows(view.players, profilesByPuuid);
  const ranked = rankPlayers(entries, metric, view.query.min_games);
  const excluded = entries.filter((p) => p.games < view.query.min_games || !Number.isFinite(p[metric]));
  const fallback = view.players.filter((p) => p.source === "opgg");
  return { metric, label, pending, ranked, excluded, fallback, rosterNames };
}

const hasUnattempted = (view) => {
  const attempted = new Set(view.attempted ?? view.roster);
  return view.roster.some((id) => !attempted.has(id));
};

function leaderboardActions(view, pending, page = 0, pages = 1) {
  const components = rosterControls("social", view, page, pages, pending)[0]?.components ?? [];
  return [{ type: 1, components: [...components,
    { type: 2, style: 2, label: "Account breakdown", custom_id: `social:${view.id}:accounts` },
  ] }];
}

export function renderLeaderboard(view, state = null, breakdownPage = null) {
  const { metric, label, pending, ranked, excluded, fallback, rosterNames } = leaderboardModel(view, state);
  const display = (p) => escapeProfileText(accountName(p));
  const accounts = (p) => p.accounts?.length > 1
    ? [...p.accounts].sort((a, b) => b.games - a.games)
      .map((account) => `↳ ${escapeProfileText(riotId(account))} (${account.games}g)${account.games ? ` · ${account.wins}W–${account.losses}L` : ""}`)
    : [];
  const { fields, page, pages } = paginateFields([
      ...lineFields(pending ? "Provisional standings" : "Standings", ranked.length ? ranked.flatMap((p) => [`**${p.position}. ${display(p)}** — ${format(metric, p[metric])} • ${p.wins}W–${p.losses}L (${p.games}g${p.capped ? ", capped" : ""})`, ...accounts(p)]) : ["No qualifying entries loaded."]),
      ...lineFields("Data sources", fallback.map((p) => `${display(p)}: ${sourceNote(p)}`)),
      ...lineFields("Could not load", (view.failures ?? []).map(({ summoner, error }) => `${escapeProfileText(accountLabel(summoner, rosterNames.get(summoner)))}: ${error}`)),
      ...lineFields("Not qualified", excluded.flatMap((p) => [`${display(p)}: ${p.games} games${!Number.isFinite(p[metric]) ? "; metric unavailable" : ""}`, ...accounts(p)])),
  ], breakdownPage ?? view.page);
  if (breakdownPage === null) view.page = page;
  const notice = hasUnattempted(view) ? "Load more accounts to complete the standings." : "Some account lookups failed or timed out; combined totals may be incomplete.";
  const payload = featureMessage("", [{ title: `Tracked roster — ${label}${pending ? " (incomplete)" : ""}${breakdownPage !== null ? " — account breakdown" : ""}`,
    description: `${context(view)}\nNA • ${view.players.length}/${view.roster.length} accounts loaded • Minimum ${view.query.min_games} sampled games per entry\nLinked accounts rank together; unlinked accounts rank separately.${pending ? `\n${notice}` : ""}\n${modeNote(view.query.mode) || ""}`,
    fields, footer: { text: `Riot: newest 30 games per account. Ties share a rank.${fallback.length ? " OP.GG: limited public sample shown separately (account identity unverified)." : ""}${pages > 1 ? ` • Page ${page + 1}/${pages}` : ""}` },
  }]);
  const pageButton = (label, target, disabled) => ({ type: 2, style: 2, label, disabled,
    custom_id: `social:${view.id}:accounts:${Math.max(0, target)}` });
  payload.components = breakdownPage === null ? leaderboardActions(view, pending, page, pages) : pages > 1 ? [{
    type: 1, components: [pageButton("Previous page", page - 1, page === 0), pageButton("Next page", page + 1, page === pages - 1)],
  }] : [];
  return payload;
}

export async function renderLeaderboardCard(view, state, render = renderScorecard) {
  const { metric, label, pending, ranked, excluded, fallback } = leaderboardModel(view, state);
  const minimum = view.query.min_games;
  const modeLabel = view.query.mode ? queueName(view.query.mode) : "All modes";
  const warning = pending ? (hasUnattempted(view) ? "PARTIAL RESULTS · More accounts to load" : "PARTIAL RESULTS · Some account lookups failed")
    : fallback.length ? "MIXED SOURCES · OP.GG results rank separately" : modeNote(view.query.mode);
  const entry = (p) => ({
    name: p.accounts ? p.name : riotId(p),
    detail: p.accounts?.length > 1 ? `Games on ${p.accounts.filter((a) => a.games > 0).length} of ${p.accounts.length} linked accounts` : p.accounts ? riotId(p.accounts[0]) : `${p.games} sampled games`,
  });
  const filename = "league-scorecard.png";
  try {
    const data = await render({
      metric, metricLabel: label, days: view.query.days, modeLabel, endTime: view.endTime, warning,
      ranked: ranked.map((p) => ({ ...entry(p), position: p.position, metric: format(metric, p[metric]), value: p[metric],
        record: `${p.wins}W–${p.losses}L · ${p.games} games${p.capped ? "+" : ""}` })),
      excluded: excluded.map((p) => ({ ...entry(p), status: p.games < minimum ? `${p.games} / ${minimum} games` : "Metric unavailable" })),
    });
    const summary = ranked.length ? ranked.slice(0, 3).map((p) => `#${p.position} **${escapeProfileText(accountName(p))}** · ${format(metric, p[metric])} · ${p.games} games`).join("\n") : "No qualifying entries loaded.";
    const payload = featureMessage("", [{
      title: `Tracked roster — ${label}${pending ? " (incomplete)" : ""}`,
      description: [
        context(view),
        `${view.players.length}/${view.roster.length} accounts loaded · Minimum ${minimum} sampled games`,
        warning,
        summary,
      ].filter(Boolean).join("\n"),
      image: { url: `attachment://${filename}` },
      footer: { text: "Full standings, account results and data sources in Account breakdown." },
    }]);
    return { ...payload, components: leaderboardActions(view, pending), files: [{
      filename, data, description: `${label} leaderboard. ${ranked.length} ranked entries; ${excluded.length} did not qualify. Full accessible standings in Account breakdown.`,
    }] };
  } catch {
    // A renderer error shouldn't prevent access to the original text standings.
    return { ...renderLeaderboard(view, state), attachments: [] };
  }
}

export async function leaderboardBreakdown(interaction, env) {
  const view = await readSocialView(interaction, env, "accounts");
  const state = await readProfileDisplayState(env, view.guild);
  const page = Number(String(interaction.data.custom_id).split(":")[3] ?? 0);
  return renderLeaderboard(view, state, page);
}

export async function createSocial(interaction, env, playerService) {
  const options = optionsObject(interaction);
  const query = { ...options, days: integer(options.days, 7, 30), mode: getMode(interaction) };
  const endTime = Math.floor(Date.now() / 1000);
  const window = { startTime: endTime - query.days * 86400, endTime };
  if (interaction.data.name === "compare") {
    parseRiotId(query.summoner); parseRiotId(query.opponent);
    const region = getRegion(interaction);
    // Two players × 15 details plus account/ID cache operations stay under 50 subrequests.
    const players = [];
    for (const summoner of [query.summoner, query.opponent]) players.push(await playerStats({ ...query, summoner }, env, window, 15));
    if ((players[0].puuid && players[0].puuid === players[1].puuid) || players[0].accountId === players[1].accountId) throw new UserFacingError("Choose two different accounts to compare.");
    return featureMessage("", [{ title: "Player comparison", description: `${context({ query, endTime })}\n${region.label} • Same period and mode for both players.\n${modeNote(query.mode) || ""}`,
      fields: players.map((p) => ({ name: p.name, inline: true, value: p.games ? [
        `**${p.wins}W–${p.losses}L • ${format("winRate", p.winRate)}**`, `${p.games} sampled games${p.capped ? " (capped)" : ""} • ${format("hours", p.hours)} played`,
        `${format("kda", p.kda)} KDA`, `${format("csPerMinute", p.csPerMinute)} CS/min`,
        sourceNote(p),
        `${format("damage", p.averageDamagePerMinute)} damage/min`, `${format("vision", p.averageVision)} avg vision`,
      ].filter(Boolean).join("\n") : `No matching games in the available sample. ${sourceNote(p)}` })),
      footer: { text: "Up to 15 games per player; OP.GG may expose fewer. N/A means unavailable, not zero. Samples may differ in coverage." },
    }]);
  }
  if (!env.DISCORD_GUILD_ID || interaction.guild_id !== env.DISCORD_GUILD_ID) throw new UserFacingError("Use /leaderboard in the configured tracking server.");
  query.region = "na"; // The tracked roster is NA; personal region defaults must not change it.
  query.metric = options.metric ?? "winRate";
  if (!LEADERBOARD_METRICS.some(([, key]) => key === query.metric)) throw new UserFacingError("Choose a supported leaderboard metric.");
  query.min_games = integer(options.min_games, 5, 30);
  const state = await readState(env.MONITOR_DB);
  const roster = [...new Set(trackerEntries(state).filter(({ tracker }) => !tracker.removed_at && !tracker.monitor_paused).map(({ tracker }) => tracker.summoner.riot_id))];
  if (!roster.length) throw new UserFacingError("No active tracked players. An admin can add or resume accounts with /track.");
  const view = { id: crypto.randomUUID(), owner: userId(interaction), guild: interaction.guild_id, channel: interaction.channel_id, private: Boolean(query.private),
    query: { days: query.days, mode: query.mode, region: "na", metric: query.metric, min_games: query.min_games }, ...window, roster, players: [], expires: Date.now() + TTL };
  await loadRoster(view, playerService);
  const payload = await renderLeaderboardCard(view, state);
  await writeRecord(env.MONITOR_DB, `social:${view.id}`, view, view.expires);
  return payload;
}

async function readSocialView(interaction, env, expectedAction) {
  const [prefix, id, action, page, extra] = String(interaction.data.custom_id).split(":");
  const details = expectedAction === "accounts";
  const validAction = details
    ? action === "accounts" && (page === undefined || /^(0|[1-9][0-9]{0,2})$/.test(page) && (Number(interaction.message?.flags) & 64) !== 0)
    : ROSTER_ACTIONS.includes(action) && page === undefined;
  if (prefix !== "social" || !/^[0-9a-f-]{36}$/.test(id) || !validAction || extra !== undefined) throw new UserFacingError("Unsupported leaderboard control.");
  const view = await readRecord(env.MONITOR_DB, `social:${id}`);
  if (!view) throw new UserFacingError("This leaderboard expired after an hour. Run /leaderboard again.");
  const ownerOnly = !details || view.private !== false;
  if (!userId(interaction) || ownerOnly && view.owner !== userId(interaction) ||
      !env.DISCORD_GUILD_ID || view.guild !== env.DISCORD_GUILD_ID || view.guild !== interaction.guild_id || view.channel !== interaction.channel_id) {
    throw new UserFacingError("Only the requester can load this leaderboard outside its original context. Run /leaderboard for your own card.");
  }
  return view;
}

export const resolveSocial = (interaction, env) => readSocialView(interaction, env);

export async function updateSocial(interaction, env, playerService) {
  const initial = await resolveSocial(interaction, env);
  const key = `social:${initial.id}`, owner = crypto.randomUUID();
  if (!await leaseRecord(env.MONITOR_DB, key, owner)) throw new UserFacingError("This leaderboard is already updating. Try again shortly.");
  try {
    const view = await resolveSocial(interaction, env);
    const action = interaction.data.custom_id.split(":")[2];
    if (action === "next") await loadRoster(view, playerService);
    else view.page = (view.page ?? 0) + (action === "nextpage" ? 1 : -1);
    const state = await readProfileDisplayState(env, view.guild);
    const payload = action === "next" ? await renderLeaderboardCard(view, state) : { ...renderLeaderboard(view, state), attachments: [] };
    await writeRecord(env.MONITOR_DB, key, view, view.expires);
    return payload;
  } finally { await releaseRecord(env.MONITOR_DB, key, owner); }
}

// Each RPC is a separate Worker invocation with its own external request budget.
// Run at most two players concurrently, and leave time for D1 + the Discord PATCH
// within the HTTP waitUntil deadline. No interaction tokens leave the caller.
export async function loadRoster(view, playerService, timeoutMs = 24000) {
  if (!playerService?.load) throw new UserFacingError("Leaderboard loading is temporarily unavailable. Try again shortly.");
  const completed = new Map(view.players.map((p) => [p.summoner ?? p.name, p]));
  const attempted = new Set(view.attempted ?? [...completed.keys(), ...(view.failures ?? []).map((failure) => failure.summoner)]);
  const pending = nextRosterBatch(view.roster, completed, [...attempted]);
  const results = new Map();
  const deadline = Date.now() + timeoutMs;
  let next = 0;
  async function consume() {
    while (next < pending.length) {
      const summoner = pending[next++];
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        results.set(summoner, { error: "Lookup timed out. Please retry." });
        continue;
      }
      let timer;
      try {
        const result = await Promise.race([
          playerService.load({ ...view.query, summoner }, { startTime: view.startTime, endTime: view.endTime }),
          new Promise((resolve) => { timer = setTimeout(() => resolve({ error: "Lookup timed out. Please retry." }), remaining); }),
        ]);
        results.set(summoner, result?.player ? { player: { ...result.player, summoner } } : { error: result?.error || "Player data is unavailable. Please retry." });
      } catch {
        results.set(summoner, { error: "Player data is unavailable. Please retry." });
      } finally { clearTimeout(timer); }
    }
  }
  await Promise.all([consume(), consume()]);
  view.players = view.roster.flatMap((id) => completed.has(id) ? [completed.get(id)] : results.get(id)?.player ? [results.get(id).player] : []);
  const nextFailures = new Map((view.failures ?? []).map((failure) => [failure.summoner, failure]));
  for (const summoner of pending) {
    attempted.delete(summoner);
    attempted.add(summoner);
    if (results.get(summoner)?.player) nextFailures.delete(summoner);
    else nextFailures.set(summoner, { summoner, error: results.get(summoner)?.error || "Please retry." });
  }
  view.failures = [...nextFailures.values()];
  view.attempted = [...attempted];
}
