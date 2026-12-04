import { UserFacingError } from "./errors.js";

export const ROSTER_BATCH_SIZE = 10;
export const ROSTER_ACTIONS = ["next", "prevpage", "nextpage"];

export function numberedPage(items, pageSize, page = 1) {
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  if (!Number.isInteger(page) || page < 1 || page > pages) throw new UserFacingError(`Choose a page from 1 to ${pages}.`);
  return { items: items.slice((page - 1) * pageSize, page * pageSize), pages };
}

export function nextRosterBatch(roster, completed, attempted) {
  const missing = roster.filter((id) => !completed.has(id));
  const order = new Map(attempted.map((id, index) => [id, index]));
  return missing.sort((a, b) => (order.get(a) ?? -1) - (order.get(b) ?? -1)).slice(0, ROSTER_BATCH_SIZE);
}

export function paginateFields(fields, requestedPage = 0) {
  const pages = [[]];
  let length = 0;
  for (const field of fields) {
    const size = field.name.length + field.value.length;
    if (length + size > 5000 || pages.at(-1).length >= 25) {
      pages.push([]);
      length = 0;
    }
    pages.at(-1).push(field);
    length += size;
  }
  const page = Math.max(0, Math.min(pages.length - 1, Number.isInteger(requestedPage) ? requestedPage : 0));
  return { fields: pages[page], page, pages: pages.length };
}

export function rosterControls(prefix, view, page, pages, pending) {
  const button = (label, action, disabled = false) =>
    ({ type: 2, style: action === "next" ? 1 : 2, label, custom_id: `${prefix}:${view.id}:${action}`, disabled });
  const components = [];
  if (pages > 1) components.push(button("Previous page", "prevpage", !page), button("Next page", "nextpage", page >= pages - 1));
  if (pending) {
    const attempted = new Set(view.attempted ?? view.roster);
    components.push(button(view.roster.some((id) => !attempted.has(id)) ? "Load more accounts" : "Retry missing accounts", "next"));
  }
  return components.length ? [{ type: 1, components }] : [];
}
