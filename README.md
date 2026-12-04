# LeagueStats Discord Bot

[![CI](https://github.com/tarun-bandi/league-stats-discord-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/tarun-bandi/league-stats-discord-bot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Cloudflare Worker for League of Legends Discord slash commands and a one-minute game monitor.

## Features

- `/help`, `/stats`, `/recent`, `/session`, `/live`, `/profile`, `/track`, and `/ping`
- Arbitrary Riot IDs and supported League regions for interactive commands
- Monitored-account autocomplete for the `summoner` option on `/stats`, `/recent`, and `/live`
- One-minute Cloudflare Cron Trigger with an admin-managed NA roster
- Riot Match-v5 and Spectator-v5 monitoring
- D1-backed durable cursors, live-game correlation, and Discord message IDs
- One Discord alert per game, authored by the LeagueStats bot and edited when the game completes
- Discord mentions disabled in every response
- Solo/Duo and Flex demotion alerts (tier/division drops, not LP fluctuations)
- Game-mode filters, including ARAM Mayhem, with current queue labels
- Optional `/stats champion` filter with champion-name autocomplete
- Damage, vision, gold, placement and pentakill details where Riot supplies them
- Champion portraits on recent-game cards, live/completed alerts, live responses and stats
- Automatic slash-command registration after a deployment
- Per-user, per-server account/region/mode/privacy defaults
- Owner-only interactive cards, recent pagination and cached history up to 300 games
- Session summaries with time played and observed (not reconstructed) LP changes
- One-time credential-failure/recovery notifications to the configured owner
- `/9-5` game-count leaderboard and an automatic daily report after 5 PM Eastern

## Try it

```text
/stats summoner:HelloThere#9494
/stats summoner:TIXBS Chaos#NA1 mode:ARAM
/stats summoner:HelloThere#9494 champion:Zed days:30
/recent summoner:Knaye East#YEEZY mode:ARAM Mayhem
/live summoner:HelloThere#9494
/profile set summoner:TIXBS Chaos#NA1 mode:Ranked Solo/Duo
/stats champion:Xerath private:true
/session
/9-5
/9-5 summoner:HelloThere#9494 private:true
```

Select `summoner` to see the three monitored accounts. Any valid Riot ID still
works. `mode` defaults to all modes; stats cover seven days by default and at most
30 matches initially. Use **Load 30 more** to scan older games in cached batches,
up to 300 per card. Add `champion` to get that champion's win rate, KDA, CS/min, games/day
and impact stats, with its portrait. Champion names are suggested as you type;
punctuation/case and canonical aliases such as Cho'Gath/Chogath and
Wukong/MonkeyKing are accepted. It combines with `days`, `mode` and `region`.
Champion filtering applies **within the games scanned for the chosen
period and mode**, not the newest games on that champion. The response labels
the sample; older champion games may be excluded. Rank stays account-wide.
Omit `champion` for the existing overall stats. Riot may not expose completed ARAM Mayhem matches. See the
[payload and mode guide](docs/payload.md) for exactly what we can show.

## Leaderboards and comparisons

- `/leaderboard metric:Win rate days:7 mode:Ranked Solo/Duo min_games:5`
  ranks each linked person once in the configured tracking server. Standings
  and the minimum-game requirement combine the samples from their active NA
  accounts. The Discord scorecard shows the top standings as an image with a
  short text summary. **Account breakdown** privately opens the full, paginated
  standings and the contributing Riot IDs, sample counts and results; it does
  not repeat any Riot lookups or edit the shared message.
  Unlinked accounts rank individually. The roster supports **100 active accounts**
  (not paused or archived). It loads up to ten at a time using a fixed time window.
  Use **Load more accounts** to bring in the next batch; standings are provisional
  until all accounts load. **Retry missing accounts** retries failures without
  reloading successes. Controls expire after one hour. Only the command requester
  can load or retry accounts on the shared card.
- Metrics: win rate, KDA, CS/min, damage/min, average vision, hours played and
  games played. The default minimum is five sampled games; missing metrics do
  not qualify, and equal values share a rank.
- `/compare summoner:HelloThere#9494 opponent:TIXBS Chaos#NA1 days:7 mode:Ranked Solo/Duo`
  shows two accounts side by side. `summoner` can use your saved profile default;
  `opponent` is required. Both use the same region, rolling period and mode.
- Both commands honor saved mode/privacy defaults and explicit `private:true`.
  Leaderboards always use NA, regardless of your saved region.

To fit the Worker request budget, leaderboards sample the newest **30 games per
account**, fetched automatically through private Worker RPC calls; comparisons
sample **15 per account**. Each account lookup stays within the free external
request budget. Two accounts load concurrently, with a 24-second total loading
deadline so the bot can return a partial result instead of leaving Discord waiting.
These are sampled totals, including hours/games played, not guaranteed totals for
an entire week or month. Combined rates use totals or per-game samples, not an
average of account averages. A match played by two linked accounts counts as
one appearance per account. OP.GG results stay separate because that fallback
doesn't verify the stable Riot account ID. Capped samples and unavailable metrics
are labeled. These commands do not enroll accounts or change monitor state.

## Teamfight Tactics

`/tft leaderboard` shows the tracked NA roster's **official TFT rank and LP**.
Choose `queue:Double Up` for the Double Up ladder instead of standard Ranked.
A linked person has one row, sorted by their highest-ranked account, with
the other accounts and their ranks listed below. LP is never combined across
accounts. The command honors `private:true` and your saved privacy default.

TFT uses the same active roster and profile labels but does not change League
standings, match history, alerts, or the 9–5 tracker. It only fetches ranks when
requested and uses a short-lived TFT cache. Larger rosters use the same
**Load more accounts** and pagination controls as the League leaderboard.
Accounts whose data could not be loaded are shown separately from unranked accounts.

Before using it in production, register or obtain a TFT-authorized key for
this use case in the [Riot Developer Portal](https://developer.riotgames.com/docs/tft).
[Riot requires a separate application and key per game](https://developer.riotgames.com/docs/faqs#using-multiple-applications);
the League key cannot be reused. Store the authorized key as the encrypted
Worker secret `RIOT_TFT_API_KEY` (for example, run
`pnpm exec wrangler secret put RIOT_TFT_API_KEY` and enter it at the prompt).
Do not commit the key or replace `RIOT_API_KEY`. Deploy the Worker and let its
existing command sync register `/tft`. No database migration is required.

## Cache and rate-limit fallback

Completed Riot matches are cached in D1 for seven days, using only the requested
player's stat fields. The cache is shared across Worker invocations and new
stats/recent/session/compare/leaderboard views; a new view fetches missing games
rather than downloading the same match details again. Entries are isolated by
Riot credential fingerprint, region and player. Existing account/rank/match-list
edge caches keep their shorter TTLs. Expired records use the existing hourly cleanup.

Riot HTTP 429 responses establish a shared, per-key/per-host cooldown using
`Retry-After` (120 seconds if missing). Both interactive lookups and the monitor
respect it. A cache failure does not break otherwise valid lookups, and failed
Riot responses are never cached as match data.

During that cooldown, stats/recent/session/compare/leaderboard lookups can use
OP.GG's public profile HTML. The fallback makes one bounded, six-second request,
caches validated profile data for five minutes, checks Riot ID and region, and
filters the available match sample by the requested period. All modes, Solo/Duo,
Flex and ARAM are supported; ambiguous queue mappings are rejected. Champion
filters use the existing champion catalog. It does not trigger on expired keys,
404s or arbitrary server errors.

Fallback cards link to OP.GG and show retrieval/profile-update times. OP.GG's
public structured sample currently contains up to ten recent games, which can
be stale or incomplete. It supplies record and KDA; duration, CS/min, damage,
vision, rank and LP are unavailable and never estimated. Unsupported metrics do
not qualify for leaderboards. Mixed sources are labeled because their sample
coverage can differ. OP.GG data never advances monitor cursors or generates
monitor alerts. The monitor and live-game lookup continue to use Riot.

OP.GG errors, access denials, redirects or changed markup fail closed with a
cached backoff, without browser challenges or private API access. Source:
[OP.GG's crawling guidance](https://help.op.gg/hc/en-us/articles/31091405109401-Can-I-use-OP-GG-data).

## Cloudflare bindings

- `DISCORD_PUBLIC_KEY` — Worker secret used to verify Discord interactions
- `RIOT_API_KEY` — Worker secret used for Riot API requests
- `DISCORD_BOT_TOKEN` — Worker secret used to create and edit monitor alerts
- `DISCORD_ALERT_CHANNEL_ID` — destination channel for monitor alerts
- `MONITOR_ENABLED` — explicit monitor kill switch; only `true`, `1`, `yes`, or `on` enables checks
- `MONITOR_DB` — D1 binding containing the authoritative monitor state
- `DISCORD_APPLICATION_ID` — public bot application ID, enables automatic command reconciliation
- `DISCORD_GUILD_ID` — public alerts-server ID; restricts admin tracking controls

The production Cron Trigger is `* * * * *`. The monitor does not access D1,
Riot, or Discord while `MONITOR_ENABLED` is false. When enabled, it refuses to
access Riot or Discord if its D1 state is missing, corrupt, or invalid.

## 9–5 tracker

`/9-5` shows today's counts for the tracked roster, highest count first. Select
`summoner` to show one tracked player. It honors your private-response preference,
but deliberately ignores saved summoner, mode and timezone defaults for the
roster-wide report. It is available in the configured tracking server.

- Window: **9:00 AM inclusive to 5:00 PM exclusive, America/New_York**.
  Daylight-saving changes are handled automatically. Weekends count too.
- A game counts by its **start time**, not its finish/detection time. A game that
  starts at 4:59 PM counts even if still live at 5 PM; one starting at 8:59 AM does
  not. All game modes count, with shared matches counted separately per player.
- The existing one-minute Worker schedule posts a fresh **9–5 tracker** message
  to `DISCORD_ALERT_CHANNEL_ID` on its first run at/after 5 PM Eastern, including
  zero-game days. The bot authors it; no webhook or Codex heartbeat is involved.
  The post shows the first 25 accounts and totals across the entire roster.
  Use `/9-5 page:2` and subsequent pages for today's remaining accounts.
- Delivery IDs, retry nonces and the schedule are stored separately in
  `bot_records`. Repeated checks do not repost an unchanged report. Late data
  edits its original message; the last seven posted dates are revisited in a
  round-robin (normally within seven minutes).
- The first run establishes today's start date; installation does not flood the
  channel with historical daily reports. Missed dates after activation are
  caught up one per tick when service resumes. `MONITOR_ENABLED=false` also
  pauses this feature.
- Counts use saved monitor observations since enrollment, not an independent
  historical Riot scan. Pauses, outages and unavailable Riot matches can leave
  gaps; the card labels delayed data and partial tracking. Live counts are saved
  even in completed-only alert mode without sending extra live alerts. The
  additional live-count cache retains 14 days; existing game history is intact.
- A private loopback Worker entrypoint gives daily delivery its own request
  budget. Riot outages do not suppress the daily report: it uses saved counts
  with a delayed-data warning. Missing/corrupt state fails closed, not as zeroes.

`/monitor/status` exposes `nineToFive` with the timezone, posting time, first/next
date, last sent date/time and a delivery-error flag (no credentials). No new
secrets, database migrations, channel permissions or external scheduler are needed.
Discord's nonce protects ambiguous retries only within its recent-nonce window;
the persisted message ID prevents repeat creation once acknowledged.

## Local development

```sh
pnpm install
pnpm test
pnpm wrangler dev
```

Put local-only secrets in `.dev.vars`; that file is ignored by Git.

## Deployment

Apply the additive migrations in `migrations/` (including `0002_bot_records.sql`), seed the `league-game-monitor` row
from a validated state backup, configure the five secrets, and deploy with
Wrangler. Do not enable the Cron Trigger until the state row is present.

Global Discord commands can be bulk-registered with:

```sh
DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN_FILE=/secure/path/token \
  pnpm register:commands
```

The registration script reads the bot token from the file and never prints it.
For the running monitor, command schema changes are also registered automatically
on the next successful check. The encrypted runtime bot token stays in Cloudflare,
not in CI. Command reconciliation is skipped while monitoring is disabled.
Autocomplete suggestions are read from the authoritative D1 monitor state, so a
Riot ID rename tracked by the monitor is reflected without another command
registration. The three current IDs are used as a fallback if state is
temporarily unavailable; users may still enter any valid Riot ID.

Before enabling bot-authored monitor alerts, verify channel permissions with a
temporary create/edit/delete smoke message:

```sh
DISCORD_ALERT_CHANNEL_ID=... DISCORD_BOT_TOKEN_FILE=/secure/path/token \
  pnpm smoke:alert
```

## CI/CD

Pull requests run tests and a Wrangler dry-run with no production secrets.
Main-branch pushes run tests, deploy the Worker, then check public health and
the command schema. The production job is serialized and does not cancel a
deployment already in progress. All third-party actions are pinned to commits.

Configure encrypted GitHub Actions secrets `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`. The token is scoped to the intended Cloudflare account;
this deployment needs Workers Scripts edit and D1 read. Keep the five runtime
secrets in Cloudflare. CI does not export secrets, reset D1, run production
migrations, or resurrect the retired webhook. Review production environment
permissions before granting collaborators write access.

## Running your own copy

Change the Worker name, D1 ID/name and public application ID in `wrangler.jsonc`,
the deployment URL in `.github/workflows/deploy.yml`, and the URLs in
`src/branding.js`. Use your own Discord application and Riot API credential.
Riot development keys expire; use an approved personal/production key for
long-running service where appropriate. This repository cannot make a temporary
Riot key permanent.

When rotating `RIOT_API_KEY`, command caches are isolated by a one-way credential
fingerprint. The next monitor check refreshes all tracked account identifiers;
if Riot requires a new encrypted PUUID, the bot verifies that account against a
previously saved Riot match before changing it. Existing cursors, rank baselines
and Discord message records are retained. If identity cannot be verified, the
check fails without saving state; do not reset history to work around it.

The original three-track state remains valid without conversion. Admin roster
commands upgrade its validation version in place; no existing records are erased.
Use `/track add/remove/list/pause/resume` in the configured alerts server with
Manage Server or Administrator permission. Up to **100 accounts** may be active;
paused/archived records remain available for deduplication and grouped-message edits.
Browse the full roster with `/track list page:2` and subsequent pages.
`/track add` acknowledges privately and queues the account even during a monitor
check. The minute scheduler processes one eligible add at a time. `/track list`
shows the pending count, the first queued accounts, and the latest outcomes.
Duplicate pending requests for the same Riot ID are coalesced. Temporary Riot
errors are retried with backoff, honoring Retry-After. Invalid IDs and a full
active roster produce a failed result without changing the roster.
Adding or resuming an account establishes a fresh completed-match cutoff when
it is enabled, so completed games from before enrollment are not replayed.
The one-minute scheduler rotates unfinished work when its request budget is used;
at 100 accounts it takes many ticks to revisit everyone. One tick is not one full
roster pass, so live alerts can arrive later or only be seen at completion.
Each tracker retains its own cursor. Existing live alerts finish even after
pause/removal or an alert-mode change.

Large monitor snapshots use numbered pages in the same D1 `monitor_state` table.
The manifest and pages publish atomically under the existing lease; missing pages
fail closed. No manual migration or history pruning is required. Releases
before this feature cannot read paged snapshots or a roster above ten; do not
roll back to one after the state has expanded. Keep a verified D1 backup and use
a fix-forward release if needed.

Riot rate limits defer only the affected account/completed/live/rank check. Successful
checks are saved after any required Discord deliveries succeed; failed completed
scans retain their cursors and failed live lookups never mean “not in game.” Each
deferred check honors Riot's Retry-After and backs off for 2, 4, 8, then 15 minutes
on repeated throttling. Other accounts and available data sources keep progressing.
`/monitor/status` exposes `lastRun.status` (`ok` or `partial`), per-player completed
and live check times, and deferred stages/retry times. `lastCheckAt` is the last
committed monitor tick, not proof that every source succeeded. The 9–5 report warns
when game observations are incomplete. Authentication, unexpected source, and Discord
failures still prevent the affected invocation from committing authoritative state.

### Alert delivery and replay protection

The monitor validates all grouped payloads and applies completion edits before
creating a new alert. A failed edit cannot repeatedly announce the same new games.
Discord `404` with code `10008` (Unknown Message) is recorded as a deleted alert:
its message ID and game history remain, and the bot never recreates it. Missing
channels, missing permissions, throttling and other errors are not treated as
deleted messages.

Before creating a message, the monitor writes a non-expiring `monitor:delivery`
attempt in the existing `bot_records` table, under its D1 monitor lease. After
Discord accepts the message, it stores the returned ID in that receipt before
saving the main monitor state. The next lease holder restores delivered records
before any Riot lookups or new alerts, preserving roster changes, cursors and
newer completion details. The last receipt is cleared only after this checkpoint;
no database migration or new secret is required.

`/monitor/status` includes `delivery.status`:

- `idle`: no outstanding receipt.
- `checkpoint_pending`: a known sent message will be reconciled on the next tick
  (also normal briefly after a successful alert).
- `needs_review`: the POST outcome is unknown; automatic monitor sends and source
  checks are blocked until the receipt is reconciled. The original state remains.

Explicit Discord POST rejections can retry on the next tick. A timeout, 5xx,
malformed success response, or crash before the message ID is recorded leaves the
attempt in place indefinitely. This deliberately favors avoiding duplicate alerts
over automatic retries that might deliver a second copy. A nonce with
`enforce_nonce` is sent as additional protection, but [Discord checks nonce
uniqueness only for a few minutes](https://docs.discord.com/developers/resources/message#create-message);
it is not permanent exactly-once delivery.

The nonce is a 24-character SHA-256 prefix of a versioned, sorted batch of
`(stateKey, collection, recordKey, status)` plus the destination channel. Rebuilding
the same batch gives the same nonce even if item order or game detection text
changes. This can suppress an accidentally recreated batch inside Discord's
window, but adds no long-term guarantee beyond the D1 receipt and saved history.
Changed batch membership, lifecycle status or channel produces a new nonce.
Rank record keys currently include detection time, so re-observing the same rank
transition at a different time also produces a new nonce. We intentionally do not
collapse repeated rank transitions by rank labels alone. The 96-bit hash is
collision-resistant defense in depth, not an exactly-once identity ledger.

**Operator recovery:** see the [guarded SQL runbook, downtime estimate and player impact](docs/monitor-delivery-recovery.md). In brief, disable `MONITOR_ENABLED`, wait for any in-flight lease to
end, and back up `monitor_state` and the `monitor:delivery` row. Inspect that row's
channel, attempt time and game/rank entries against the bot-authored Discord
message. If delivery is confirmed, update only that receipt's `status` to `sent`
and `messageId` to the verified message ID, preserving its nonce and entries.
Re-enable monitoring: it checkpoints the receipt before continuing. Only remove an
uncertain attempt if non-delivery has been established; never clear it merely to
make retries start again. An absent message in a partial history view is not proof
of non-delivery. A corrupt/conflicting receipt requires investigation, not a state
reset. No recovery operation should erase reported-game maps or move cursors.

This protection cannot reconstruct IDs lost by older releases. When deploying
after a repeat-alert incident, reconcile already-posted games against saved history
before resuming to avoid one final catch-up announcement. The change does not delete
existing duplicate Discord messages or modify the paused legacy webhook monitor.

`/track alerts mode:Completed only` suppresses new live announcements but retains
completion and demotion alerts. `Live + completed` restores the original policy.
The slash commands can query other regions/accounts without enrolling them.

## Player profiles: mains and smurfs

Group already-tracked NA accounts under a shared player display name:

```text
/profile link name:Alex summoner:MainAccount#NA1
/profile link name:Alex summoner:SmurfAccount#NA1
/profile accounts name:Alex
/profile rename name:Alex to:Alex S
/profile unlink summoner:SmurfAccount#NA1
```

Replace the example Riot IDs with accounts in `/track list`. For a new account,
run `/track add summoner:SmurfAccount#NA1` first; linking alone never enrolls an
account, changes its cutoff, or replays old games. One profile can have many
accounts; an account can belong to only one profile. Linking creates a profile
when needed and reuses names case-insensitively. Unlink before moving an account
to a different person. Renaming to another existing profile is rejected, not merged.

Manage Server or Administrator permission is required to link, unlink or rename.
These operations are limited to the configured tracking server and all replies
are private. `/profile accounts` is available to its members; omit `name` to list
everyone, including unassigned, paused and archived accounts. Use `page:2` etc.
for more than ten saved accounts. Empty profiles are retained so names can be reused.
Names allow 1–32 characters: letters, numbers, spaces, periods, apostrophes,
underscores and hyphens. Use a nickname people agree to share in the server,
not private identifying information; these are admin-supplied labels, not verified ownership.

New alerts and subsequent completion edits display **Alex — MainAccount#NA1**.
The tracking list, daily 9–5 report and weekly summary also show these labels.
In the tracking server, `/recent` and `/live` show the same label for linked NA
accounts that Riot identifies. `/leaderboard` combines those accounts under one
entry per person and lists the Riot IDs beneath it. Unlinked accounts and game
data from the OP.GG fallback display only the Riot ID.
Type either a player name or a Riot ID in account autocomplete; each suggestion
still selects one exact Riot ID. Labels are not exposed by public health/status
endpoints or autocomplete in another server. Existing messages are not mass-edited.
Outside the leaderboard, stats, match deduplication, LP and report counts remain
**per account**. Linking does not alter `/profile set/show/clear` defaults.

Profiles are stored additively in the existing D1 state as `player_profiles`
(stable profile IDs to names) and each tracker's `player_profile_id`. No migration
or new secret is needed. Riot ID renames, pauses and archives retain the link.
Writes share the monitor lease and fail without changing state if the monitor is
busy. Deploy the Worker and let its existing command-schema sync register the new
subcommands (or use `pnpm register:commands`); Discord clients may need a refresh.

## Personal defaults and interactive cards

Use `/profile set` to save your summoner, region, mode, private-response preference
and IANA session timezone. `/profile show` and `/profile clear` are private.
Defaults are scoped to the invoking Discord user and server, not shared by friends.
Explicit lookup options win, including `private:false` to share a result.
There is no account-ownership claim: this is a convenience preference for public stats.

Stats cards provide 7/30-day switches, a champion-name form, recent games,
refresh and load-more. Recent cards have previous/next pages. Only the requester
can operate a card, and controls expire after one hour. Expiring cached views keep
only the requested participant's public stat fields; hourly cleanup removes expired
views. No interaction tokens or API credentials are stored in these records.

`/session` covers games started since local midnight (America/New_York by default).
It shows W/L, time played, most wins by champion, KDA and CS/min. LP change is only
shown from a same-day tracked rank observation, with its actual observation time.
It is not an estimate of an unobserved midnight rank. Rank observations are bounded
to the most recent 500 points/32 days; pauses and season resets may leave no valid baseline.

## Credential health

A confirmed Riot authentication failure queues one private failure notice, then
one recovery notice once authenticated requests succeed again. Repeated failures
do not create new events. Failed DM delivery stays queued, uses a stable Discord
nonce on retry, and appears in `/monitor/status` without exposing credentials or
recipient IDs. Discord nonce deduplication has a limited window; it is not a
permanent exactly-once guarantee across a crash after delivery but before storage.
The default recipient is the configured server's owner; admins can select a
different recipient with `/track notifications owner:<user>`. Allow bot DMs for
that recipient. No failure/recovery tests should invalidate a working production key.

See [QoL delivery acceptance](docs/qol-delivery.md) for verification status.

[Backlog coverage](docs/backlog.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

LeagueStats is not endorsed by Riot Games and does not reflect the views or
opinions of Riot Games or anyone officially involved in producing or managing
Riot Games properties. Riot Games and all associated properties are trademarks
or registered trademarks of Riot Games, Inc. The original code is MIT-licensed;
Riot assets and data are not relicensed by this project.

## Weekly summaries and LP gains

- `/summary` shows the last seven days of saved monitor observations, with
  `private:true` available. It respects your saved privacy preference and is
  restricted to the configured tracking server.
- `/weekly enable` opts the server into a recap **in the channel where you run
  it**, every Monday at **16:00 UTC**. The first post is at the next scheduled
  Monday, covering the preceding seven days. Manage Server or Administrator
  permission is required. Ensure the bot can view that channel, send messages,
  and embed links.
- `/weekly status` shows the channel, next delivery time and last delivery status;
  `/weekly disable` stops scheduled posts. Settings responses are private.
  Recaps are disabled by default and also respect `MONITOR_ENABLED`.

Summaries include each non-archived tracked player's observed W–L record,
most games, best win rate (minimum five observed games), longest observed loss
streak, and separate **Solo/Duo and Flex net LP changes**. Promotions and demotions
are included in net ranked progress; Master/Grandmaster/Challenger use the same
LP scale. Biggest-climber highlights require observations near both ends of the
period; ties use roster order. Highlights include the full roster. The scheduled
card shows the first ten accounts; use `/summary page:2` and subsequent pages to
browse the current seven-day summary. Paused trackers are labeled. Games shared
by tracked players count once per player.

These summaries read existing D1 history and make **no Riot or OP.GG requests**.
They do not reconstruct missing games or per-game LP. The match window uses game
start times, includes the start and excludes the end. LP shows the exact first
and last observation timestamps within that window. Insufficient history,
missing ranked queues, ranked counter resets, or gaps exceeding 48 hours produce
an unavailable LP value. New/resumed tracking starts a new comparison period;
shorter or stale histories are labeled partial. Pauses and outages may leave
match history incomplete. History retention can also limit the LP sample.

Delivery uses the existing minute cron and a separate Worker invocation, with
D1 leases and a durable attempt marker. Confirmed Discord 4xx failures retry
with backoff (429 respects Retry-After). An ambiguous timeout, 5xx, or crash after
starting delivery suppresses automatic resends to avoid duplicate posts; check
`/weekly status` and use `/summary` if needed. After a prolonged outage, only the
latest due week is posted. All recap messages suppress mentions. Existing match
cursors, roster baselines and historical alerts are never modified by recaps.

## Rank and LP graphs

`/lpgraph summoner:Name#Tag days:7 queue:both` attaches separate Solo/Duo and Flex
PNG graphs directly to the Discord response. `days` accepts 1–30 (default 7),
`queue` accepts Both/Solo/Duo/Flex, and `private:true` keeps the response private.
Your saved summoner and privacy defaults apply. The command uses the configured
NA tracking roster, including retained history from paused or archived players.
It does not require a new Riot request or upload history to a chart service.

Each graph shows rank + LP, UTC dates/times, exact observations, net LP change,
peak rank and latest observed rank. Promotions/demotions use a continuous ranked
progress scale; Master/Grandmaster/Challenger share the same LP scale. Step lines
connect nearby observations only. Missing queues, ranked counter resets,
resumed tracking and gaps exceeding two hours break the line. A net change is
not reported across those breaks. One observation appears as a dot, not a trend;
no observations produce an explanatory card. Partial periods and stale latest
observations are labeled, and the requested date range remains visible.

**Historical backfill:** existing saved rank history is used automatically.
Riot's [League-v4 and Match-v5 API schemas](https://developer.riotgames.com/apis)
expose current ranked entries and match details, not dated historical LP in
match results. OP.GG's public page can contain timestamped `lpHistories` snapshots,
but the inspected payload did not identify their ranked queue. They are therefore
not imported into either queue's graph. Partial cards link to the player's OP.GG
page for inspection. Wins/losses, season-end ranks and undocumented server actions
are not used to manufacture daily LP history. Current monitor retention is up to
32 days and 500 observations per player, so busy accounts can have shorter coverage.
