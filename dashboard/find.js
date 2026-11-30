// What the dashboard's search (⌘K) finds before it asks the server: the views, and the repos
// minitart knows. The jobs are searched by the server, in the whole history (/api/jobs?q=).
// Pure functions: app.js draws what they return.

/** The views, and a few words on each, which are searched as well as the name. */
export const VIEW_INFO = [
  { view: 'now', name: 'Now', about: 'what needs you, the VMs and the Mac right now' },
  { view: 'jobs', name: 'Jobs', about: 'every job kept, by repo, result and time' },
  { view: 'history', name: 'History', about: 'the charts, as far back as they are kept' },
  { view: 'usage', name: 'Usage', about: 'minutes run, and list prices' },
  { view: 'github', name: 'GitHub', about: 'the App, the repos, the rate limit' },
  { view: 'health', name: 'Health', about: 'checks, storage and activity' },
  { view: 'settings', name: 'Settings', about: 'VMs, polling, what is kept' },
];

/** The search as typed, as it is compared: no spaces at the ends, any case. */
export function normal(query) {
  return query.trim().toLowerCase();
}

/** The views whose name or words hold the query, those whose name does first; all if none. */
export function findViews(query) {
  const q = normal(query);
  if (!q) return VIEW_INFO;
  const byName = VIEW_INFO.filter((one) => one.name.toLowerCase().includes(q));
  const byWords = VIEW_INFO.filter(
    (one) => !byName.includes(one) && one.about.toLowerCase().includes(q),
  );
  return [...byName, ...byWords];
}

/**
 * The repos whose name holds the query, once each whatever their case, those whose short
 * name begins with it first. None for an empty query: the views are what is offered then.
 */
export function findRepos(names, query, most = 5) {
  const q = normal(query);
  if (!q) return [];
  const spelled = new Map();
  for (const name of names)
    spelled.set(name.toLowerCase(), spelled.get(name.toLowerCase()) ?? name);
  const found = [...spelled.values()].filter((name) => name.toLowerCase().includes(q));
  const starts = (name) => (name.toLowerCase().split('/').pop() ?? '').startsWith(q);
  return found
    .sort((a, b) => Number(starts(b)) - Number(starts(a)) || a.localeCompare(b))
    .slice(0, most);
}

/** `text` in parts, the part that matches the query marked: `[{ text, hit }]`. */
export function marked(text, query) {
  const q = normal(query);
  // Where lower case changes a text's length (İ), a place in one is not a place in the other.
  const lower = text.toLowerCase();
  const at = q && lower.length === text.length ? lower.indexOf(q) : -1;
  if (at < 0) return [{ text, hit: false }];
  return [
    { text: text.slice(0, at), hit: false },
    { text: text.slice(at, at + q.length), hit: true },
    { text: text.slice(at + q.length), hit: false },
  ].filter((part) => part.text);
}
