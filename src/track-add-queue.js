import { cacheKey } from "./data-cache.js";
import { UserFacingError } from "./errors.js";
import { escapeProfileText } from "./player-profiles.js";
import { readRecord } from "./store.js";
import { MONITOR_STATE_KEY } from "./monitor-snapshot.js";

const PREFIX = "track:add:";
const KEYS = `${PREFIX}*`;
const MAX_PENDING = 100;
const RESULT_TTL = 7 * 86400_000;

export async function enqueueTrackAdd(db, riotId, id, now = Date.now()) {
  if (!/^\d{1,30}$/.test(id ?? "")) throw new UserFacingError("That tracking request is invalid. Run /track add again.");
  const key = await cacheKey("track:add", riotId.toLowerCase());
  const job = { id, riotId, createdAt: now, retryAt: now, attempts: 0, status: "pending" };
  // D1 serializes this statement: one pending row per Riot ID even if several
  // admins submit it together. Re-delivery of an interaction cannot reopen it.
  const result = await db.prepare(`INSERT INTO bot_records(record_key,payload)
    SELECT ?1,?2 WHERE (SELECT COUNT(*) FROM bot_records WHERE record_key GLOB ?3 AND expires_at=0) < ?4
    ON CONFLICT(record_key) DO UPDATE SET payload=excluded.payload,expires_at=0
    WHERE bot_records.expires_at>0 AND json_extract(bot_records.payload,'$.id')<>?5`)
    .bind(key, JSON.stringify(job), KEYS, MAX_PENDING, id).run();
  const label = escapeProfileText(riotId);
  if (result.meta?.changes === 1) return `Queued **${label}** for tracking. Check **/track list** for the result; you don't need to submit again.`;
  const current = await readRecord(db, key, now);
  if (current?.status === "pending") return `**${label}** is already queued. Check **/track list** for the result.`;
  if (current?.id === id) return current.result;
  throw new UserFacingError("The tracking queue is full. Check /track list before submitting again.");
}

export async function nextTrackAdd(db, now) {
  const row = await db.prepare(`SELECT record_key,payload FROM bot_records
    WHERE record_key GLOB ?1 AND expires_at=0 AND json_extract(payload,'$.retryAt')<=?2
    ORDER BY json_extract(payload,'$.createdAt'),length(json_extract(payload,'$.id')),json_extract(payload,'$.id'),record_key LIMIT 1`)
    .bind(KEYS, now).first();
  return row ? { key: row.record_key, job: JSON.parse(row.payload) } : null;
}

export async function updateTrackAdd(db, { key, job }, owner, update, now) {
  const result = await db.prepare(`UPDATE bot_records SET payload=?1,expires_at=?2
    WHERE record_key=?3 AND expires_at=0 AND json_extract(payload,'$.id')=?4
      AND EXISTS(SELECT 1 FROM monitor_state WHERE state_key=?5 AND lease_owner=?6 AND lease_until>?7)`)
    .bind(JSON.stringify({ ...job, ...update, updatedAt: now }), update.status === "pending" ? 0 : now + RESULT_TTL, key, job.id, MONITOR_STATE_KEY, owner, now).run();
  if (result.meta?.changes !== 1) throw new Error("Tracking queue item changed before it could be updated");
}

export async function trackQueueLines(db, now = Date.now()) {
  const [{ results: pending }, { results: finished }] = await Promise.all([
    db.prepare(`SELECT payload,COUNT(*) OVER() AS total FROM bot_records WHERE record_key GLOB ?1 AND expires_at=0
      ORDER BY json_extract(payload,'$.createdAt'),record_key LIMIT 2`).bind(KEYS).all(),
    db.prepare(`SELECT payload FROM bot_records WHERE record_key GLOB ?1 AND expires_at>?2
      ORDER BY json_extract(payload,'$.updatedAt') DESC,record_key LIMIT 2`).bind(KEYS, now).all(),
  ]);
  if (!pending.length && !finished.length) return "";
  const lines = [`Add queue: ${pending[0]?.total ?? 0} pending.`];
  for (const { payload } of pending) {
    const job = JSON.parse(payload);
    const reason = job.result ? ` · ${job.result.slice(0, 95)}` : "";
    const retry = job.retryAt > now ? ` · retries <t:${Math.ceil(job.retryAt / 1000)}:R>` : "";
    lines.push(`• ${escapeProfileText(job.riotId).slice(0, 85)} — queued${reason}${retry}`);
  }
  for (const { payload } of finished) {
    const job = JSON.parse(payload);
    lines.push(`• ${escapeProfileText(job.riotId).slice(0, 85)} — ${job.status === "succeeded" ? job.result.slice(0, 95) : `not added: ${job.result.slice(0, 95)}`}`);
  }
  return lines.join("\n");
}
