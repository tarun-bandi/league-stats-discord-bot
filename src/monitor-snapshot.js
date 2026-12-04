// Keep the existing primary row and lease; large snapshots use adjacent rows in
// the same D1 table. A batch publishes the manifest and its pages atomically.
export const MONITOR_STATE_KEY = "league-game-monitor";
const PREFIX = `${MONITOR_STATE_KEY}:snapshot:`;
const PAGE_CHARS = 300_000; // At most 900 KB of UTF-8, under D1's 2 MB row limit.
const MAX_PAGES = 40;       // Entire read stays below D1's 50 MB result limit.
const storedPages = new WeakMap();
const pageKey = (index) => `${PREFIX}${String(index).padStart(2, "0")}`;

export function cloneMonitorSnapshot(state) {
  const copy = structuredClone(state);
  if (storedPages.has(state)) storedPages.set(copy, storedPages.get(state));
  return copy;
}

function parse(text) {
  if (!text) throw new Error("Cloudflare monitor state is missing");
  try { return JSON.parse(text); }
  catch { throw new Error("Cloudflare monitor state is corrupt"); }
}

export async function readMonitorSnapshot(db) {
  const row = await db.prepare("SELECT state_json FROM monitor_state WHERE state_key = ?1").bind(MONITOR_STATE_KEY).first();
  const initial = parse(row?.state_json);
  if (!initial || !Object.hasOwn(initial, "snapshot_pages_v1")) return initial;

  // Read the manifest again with its pages in a single SQLite snapshot so a
  // concurrent lease holder cannot mix two revisions in a public/read-only view.
  const { results } = await db.prepare("SELECT state_key,state_json FROM monitor_state WHERE state_key=?1 OR state_key GLOB ?2")
    .bind(MONITOR_STATE_KEY, `${PREFIX}*`).all();
  const rows = new Map(results.map(({ state_key, state_json }) => [state_key, state_json]));
  const manifest = parse(rows.get(MONITOR_STATE_KEY));
  if (!manifest || !Object.hasOwn(manifest, "snapshot_pages_v1")) return manifest;
  const count = manifest.snapshot_pages_v1;
  if (!Number.isInteger(count) || count < 2 || count > MAX_PAGES) throw new Error("Invalid monitor snapshot manifest");
  const pages = Array.from({ length: count }, (_, i) => rows.get(pageKey(i)));
  if (pages.some((page) => !page || page.length > PAGE_CHARS)) throw new Error("Monitor snapshot pages are missing or corrupt");
  const state = parse(pages.join(""));
  if (state && typeof state === "object") storedPages.set(state, pages);
  return state;
}

function snapshotPages(json) {
  const pages = [];
  for (let start = 0; start < json.length;) {
    let end = Math.min(start + PAGE_CHARS, json.length);
    const last = json.charCodeAt(end - 1);
    if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
    pages.push(json.slice(start, end));
    start = end;
  }
  if (pages.length > MAX_PAGES) throw new Error("Monitor snapshot exceeds supported storage size");
  return pages;
}

export async function writeMonitorSnapshot(db, owner, state, nowIso, { checkpoint = false } = {}) {
  const json = JSON.stringify(state);
  const previous = storedPages.get(state) ?? [];
  const pages = json.length <= PAGE_CHARS ? [] : snapshotPages(json);
  const payload = pages.length ? JSON.stringify({ snapshot_pages_v1: pages.length }) : json;
  const guard = "SELECT 1 FROM monitor_state WHERE state_key=?3 AND lease_owner=?4 AND lease_until>?5";
  const now = Date.now();
  if (!pages.length && !previous.length) {
    return checkpoint
      ? db.prepare("UPDATE monitor_state SET state_json=?1, updated_at=?2 WHERE state_key=?3 AND lease_owner=?4 AND lease_until>?5").bind(payload, nowIso, MONITOR_STATE_KEY, owner, now).run()
      : db.prepare("UPDATE monitor_state SET state_json = ?1, lease_until = 0, lease_owner = NULL, updated_at = ?2 WHERE state_key = ?3 AND lease_owner = ?4").bind(payload, nowIso, MONITOR_STATE_KEY, owner).run();
  }
  const writes = [];
  for (const [i, value] of pages.entries()) {
    if (previous[i] === value) continue;
    writes.push(db.prepare(`INSERT INTO monitor_state(state_key,state_json,updated_at) SELECT ?6,?1,?2 WHERE EXISTS (${guard})
      ON CONFLICT(state_key) DO UPDATE SET state_json=excluded.state_json,updated_at=excluded.updated_at`)
      .bind(value, nowIso, MONITOR_STATE_KEY, owner, now, pageKey(i)));
  }
  if (previous.length > pages.length) {
    writes.push(db.prepare("DELETE FROM monitor_state WHERE state_key GLOB ?1 AND state_key>=?2 AND EXISTS (" + guard + ")")
      .bind(`${PREFIX}*`, pageKey(pages.length), MONITOR_STATE_KEY, owner, now));
  }
  // The lease stays held until all page changes have succeeded. Statement
  // failures roll back the batch, and an expired lease changes neither pages nor root.
  const release = checkpoint ? "" : ", lease_until=0, lease_owner=NULL";
  writes.push(db.prepare(`UPDATE monitor_state SET state_json=?1, updated_at=?2${release} WHERE state_key=?3 AND lease_owner=?4 AND lease_until>?5`)
    .bind(payload, nowIso, MONITOR_STATE_KEY, owner, now));
  const result = (await db.batch(writes)).at(-1);
  if (result.meta?.changes === 1) storedPages.set(state, pages);
  return result;
}
