const emptyTotals = () => ({
  killsAndAssists: 0, deaths: 0, cs: 0, seconds: 0,
  damagePerMinuteSum: 0, damageSamples: 0, visionSum: 0, visionSamples: 0,
});

// Keep exact numerators and denominators so pooled metrics aren't averages of
// account averages. This is constant-size per account, not a copy of match data.
export function leaderboardSample(rows) {
  const totals = emptyTotals();
  for (const row of rows) {
    totals.killsAndAssists += row.kills + row.assists;
    totals.deaths += row.deaths;
    totals.cs += row.cs;
    totals.seconds += row.duration;
    if (Number.isFinite(row.metrics.damage_per_minute)) {
      totals.damagePerMinuteSum += row.metrics.damage_per_minute;
      totals.damageSamples++;
    }
    if (Number.isFinite(row.metrics.vision)) {
      totals.visionSum += row.metrics.vision;
      totals.visionSamples++;
    }
  }
  return totals;
}

function combineAccounts(name, accounts) {
  if (accounts.length === 1) return { ...accounts[0], name, accounts };
  let games = 0, wins = 0, losses = 0, hours = 0;
  const totals = emptyTotals();
  let hasTotals = true;
  for (const account of accounts) {
    games += account.games;
    wins += account.wins;
    losses += account.losses;
    hours += account.hours ?? 0;
    if (account.sample) {
      for (const key of Object.keys(totals)) totals[key] += account.sample[key];
    } else if (account.games) {
      // Cards made before this release may still be retried. Don't report an
      // inaccurate pooled rate from historical account summaries.
      hasTotals = false;
    }
  }
  return {
    name, accounts, games, wins, losses,
    hours: hasTotals ? totals.seconds / 3600 : hours,
    winRate: games ? wins / games * 100 : 0,
    kda: hasTotals ? totals.killsAndAssists / (totals.deaths || 1) : null,
    csPerMinute: hasTotals ? (totals.seconds ? totals.cs / (totals.seconds / 60) : 0) : null,
    averageDamagePerMinute: hasTotals && totals.damageSamples ? totals.damagePerMinuteSum / totals.damageSamples : null,
    averageVision: hasTotals && totals.visionSamples ? totals.visionSum / totals.visionSamples : null,
    capped: accounts.some((account) => account.capped),
  };
}

export function groupLeaderboardRows(players, profilesByPuuid) {
  const standalone = [], groups = new Map();
  const seenPuuids = new Set();
  for (const player of players) {
    // Public fallback data lacks a verified identity and must stay standalone.
    const puuid = player.source === "opgg" ? null : player.puuid;
    if (puuid && seenPuuids.has(puuid)) continue;
    if (puuid) seenPuuids.add(puuid);
    const profile = profilesByPuuid.get(puuid);
    if (!profile) {
      standalone.push(player);
      continue;
    }
    if (!groups.has(profile.id)) groups.set(profile.id, { name: profile.name, accounts: [] });
    groups.get(profile.id).accounts.push(player);
  }
  return [...standalone, ...[...groups.values()].map(({ name, accounts }) => combineAccounts(name, accounts))];
}
