// The card over a name (D39): who a job ran for, by their GitHub profile, and what they ran on
// this Mac. It opens when the pointer rests on a name or the keyboard comes to it, never on
// touch, where a tap opens the profile as it does everywhere. What it says came from GitHub,
// so it reaches the page as text, and the picture as pixels drawn from bytes minitart checked.

import { h } from './charts.js';
import { ago, duration } from './view.js';

/** A login, as minitart knows one (src/people.ts). */
export const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}(?:\[bot\])?$/;

/** Long enough that crossing a list opens none. */
const OPEN_MS = 350;
/** Long enough to cross from the name to its card. */
const CLOSE_MS = 200;
/** From the name to its card, and from the card to the window's edge. */
const GAP = 6;
const EDGE = 12;
/** The card's own padding and border: its text stands in line with the name. */
const INSET = 15;

/** Where a card goes: under its name, above it when there is no room, never off the window. */
export function place(name, card, view) {
  const under = name.bottom + GAP;
  const above = name.top - GAP - card.height;
  const lowest = view.height - EDGE - card.height;
  return {
    left: Math.max(EDGE, Math.min(name.left - INSET, view.width - EDGE - card.width)),
    top: under <= lowest ? under : above >= EDGE ? above : Math.max(EDGE, lowest),
  };
}

/** What a card says of `/api/people/{login}`'s answer. */
export function cardLines({ login, name, jobs, ms, days, lastAt, now }) {
  const bot = login.endsWith('[bot]');
  const same = name === null || name.toLowerCase() === login.toLowerCase();
  const count = `${jobs.toLocaleString()} ${jobs === 1 ? 'job' : 'jobs'}`;
  return {
    bot,
    title: name ?? login,
    under: bot ? 'GitHub App' : same ? null : login,
    facts: [
      [`Last ${days} days`, jobs === 0 ? 'No job' : `${count} · ${duration(ms)}`],
      ['Last job', ago(now - lastAt)],
    ],
    link: bot ? 'See its jobs' : 'See their jobs',
  };
}

/** The name at a place on the page, if there is one. */
const nameAt = (target) =>
  /** @type {HTMLAnchorElement | null} */ (target?.closest?.('a.author') ?? null);

/** The name at the pointer, if it is this login's. */
const loginAt = ({ x, y }, login) => {
  const name = nameAt(document.elementFromPoint(x, y));
  return name?.textContent === login ? name : null;
};

/** Watches the page for names. `jobsOf` is the address of someone's jobs. */
export function watchPeople(jobsOf) {
  /**
   * The card open: whose it is, the name it is over, whether the keyboard opened it, and how far
   * the place it was opened at is from that name, which a live update can draw somewhere else.
   */
  let open = null;
  /** The name a card is about to open over, or is being asked for. */
  let coming = null;
  let openTimer = 0;
  let closeTimer = 0;
  /** Where the pointer last came over something. */
  let pointer = { x: -1, y: -1 };
  /** Set while the focus goes back to a name from its card, which must not open it again. */
  let returning = false;

  function cancel() {
    clearTimeout(openTimer);
    coming = null;
  }

  function close() {
    cancel();
    clearTimeout(closeTimer);
    if (!open) return;
    // First of all: a card that had the focus loses it as it goes, and that closes it too.
    const { name, card } = open;
    open = null;
    redrawn.disconnect();
    name.removeAttribute('aria-describedby');
    card.remove();
  }

  function closeSoon() {
    cancel();
    clearTimeout(closeTimer);
    closeTimer = setTimeout(close, CLOSE_MS);
  }

  /** Puts the card by its name, or leaves it where it is while that is nowhere on the page. */
  function move() {
    if (!open) return;
    if (open.name.isConnected) {
      const at = open.name.getBoundingClientRect();
      const { x, y } = open.off;
      open.at = { left: at.left + x, top: at.top + y, bottom: at.bottom + y };
    }
    // Scrolled out of sight: its card does not stay behind.
    if (open.at.bottom < 0 || open.at.top > innerHeight) return close();
    const { left, top } = place(open.at, open.card.getBoundingClientRect(), {
      width: document.documentElement.clientWidth,
      height: innerHeight,
    });
    open.card.style.left = `${left}px`;
    open.card.style.top = `${top}px`;
  }

  /** `name` is the same login, drawn again: the card is its card from now on. */
  function take(name, off = { x: 0, y: 0 }) {
    open.name.removeAttribute('aria-describedby');
    name.setAttribute('aria-describedby', open.card.id);
    Object.assign(open, { name, off });
    move();
  }

  /** The name of the card's login nearest to where its own was, and how far that is. */
  function nearest() {
    let best = null;
    for (const name of document.querySelectorAll('a.author')) {
      if (name.textContent !== open.login || name.getClientRects().length === 0) continue;
      const at = name.getBoundingClientRect();
      const off = { x: open.at.left - at.left, y: open.at.top - at.top };
      const far = Math.hypot(off.x, off.y);
      if (best === null || far < best.far) best = { name, off, far };
    }
    return best;
  }

  // A live update draws the lists again, names and all. The card goes on under the same name when
  // the pointer is on it. In use itself, it stays where it is, and belongs to the nearest of its
  // names, for the focus to go back to. Otherwise it closes.
  const redrawn = new MutationObserver(() => {
    if (!open || open.name.isConnected) return;
    const under = open.byKeyboard ? null : loginAt(pointer, open.login);
    if (under) return take(under);
    if (!open.card.matches(':hover') && !open.card.contains(document.activeElement)) return close();
    const other = nearest();
    if (other) take(other.name, other.off);
  });

  async function show(name, byKeyboard) {
    const wanted = { name, login: name.textContent, byKeyboard };
    coming = wanted;
    const person = await ask(wanted.login);
    // Gone elsewhere meanwhile, or minitart knows nothing of them: no card.
    if (coming !== wanted || person === null) return;
    const over = wanted.name.isConnected ? wanted.name : loginAt(pointer, wanted.login);
    close();
    if (over === null) return;
    const card = draw(person);
    document.body.append(card);
    over.setAttribute('aria-describedby', card.id);
    open = { login: wanted.login, name: over, card, byKeyboard, off: { x: 0, y: 0 }, at: null };
    redrawn.observe(document.body, { childList: true, subtree: true });
    move();
    if (!person.asking) return;
    // GitHub is being asked who they are: that is filled in when it has answered.
    const known = await ask(wanted.login, true);
    if (known === null || open?.card !== card) return;
    card.querySelector('.person-who').replaceWith(who(known));
    move();
  }

  function draw(person) {
    const { facts, link } = cardLines(person);
    return h(
      'div',
      { class: 'person', id: 'person-card' },
      who(person),
      h('dl', {}, ...facts.flatMap(([what, value]) => [h('dt', {}, what), h('dd', {}, value)])),
      h('a', { href: jobsOf(person.login), onclick: close }, link),
    );
  }

  document.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    pointer = { x: event.clientX, y: event.clientY };
    const target = /** @type {Element} */ (event.target);
    const name = nameAt(target);
    const again = open !== null && name?.textContent === open.login && !open.name.isConnected;
    // Back on the card or its name: another that was on its way is not wanted any more.
    if (open && (open.card.contains(target) || open.name === name || again)) {
      cancel();
      clearTimeout(closeTimer);
      if (again) take(name);
      return;
    }
    if (name === null) {
      if (open ? !open.byKeyboard : coming) closeSoon();
      return;
    }
    clearTimeout(closeTimer);
    if (coming?.name === name) return;
    // The same name, drawn again while its card was on its way: it is still on its way.
    if (coming?.login === name.textContent && !coming.name.isConnected) {
      coming.name = name;
      return;
    }
    cancel();
    const wanted = { name, login: name.textContent, byKeyboard: false };
    coming = wanted;
    openTimer = setTimeout(() => {
      // Drawn again while the pointer rested: the one there now.
      const now = wanted.name.isConnected ? wanted.name : loginAt(pointer, wanted.login);
      if (coming === wanted && now) void show(now, false);
    }, OPEN_MS);
  });
  document.documentElement.addEventListener('pointerleave', () => {
    if (open ? !open.byKeyboard : coming) closeSoon();
  });
  // A click opens the profile, or something else: either way the card has said its piece.
  document.addEventListener('pointerdown', (event) => {
    if (!open?.card.contains(/** @type {Node} */ (event.target))) close();
  });

  document.addEventListener('focusin', (event) => {
    const target = /** @type {Element} */ (event.target);
    if (open?.card.contains(target)) return;
    const name = nameAt(target);
    if (name?.matches(':focus-visible') && !returning) {
      if (open?.name !== name) void show(name, true);
    } else if (open?.byKeyboard && !returning) close();
  });
  document.addEventListener('focusout', (event) => {
    const to = /** @type {Node | null} */ (event.relatedTarget);
    if (coming?.byKeyboard) coming = null;
    if (open?.byKeyboard && !(to && open.card.contains(to)) && to !== open.name) close();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') return leave();
    if (event.key !== 'Tab' || !open) return;
    // The card is at the end of the page, and its link comes after its name all the same.
    const link = open.card.querySelector('a');
    if (document.activeElement === open.name && !event.shiftKey) {
      event.preventDefault();
      link.focus();
    } else if (document.activeElement === link) {
      // Back to the name; without Shift, the key then goes on from there.
      if (event.shiftKey) event.preventDefault();
      back();
    }
  });

  /** Gives the focus back to the name, when the card has it. */
  function back() {
    returning = true;
    open?.name.focus({ preventScroll: true });
    returning = false;
  }

  function leave() {
    if (open?.card.contains(document.activeElement)) back();
    close();
  }

  addEventListener('scroll', move, { capture: true, passive: true });
  addEventListener('resize', move);
  addEventListener('hashchange', close);
}

/** What minitart knows of a login; with `wait`, once GitHub has answered. Null for nothing. */
async function ask(login, wait = false) {
  try {
    const response = await fetch(
      `/api/people/${encodeURIComponent(login)}${wait ? '?wait=1' : ''}`,
    );
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/** Their picture, their name and, under it, their login. */
function who(person) {
  const { bot, title, under } = cardLines(person);
  const size = 80;
  const picture = h('canvas', { class: 'person-photo', width: size, height: size });
  const first = h('span', { class: 'person-photo' }, [...title][0].toUpperCase());
  const root = h(
    'div',
    { class: `person-who${bot ? ' bot' : ''}` },
    h('span', { 'aria-hidden': 'true' }, first),
    h('span', {}, h('strong', {}, title), under === null ? null : h('small', {}, under)),
  );
  // Fetched and drawn rather than an <img>: the demo on the site answers what is fetched (D28).
  const paint = async () => {
    const response = await fetch(`/api/people/${encodeURIComponent(person.login)}/photo`);
    if (!response.ok) return;
    const image = await createImageBitmap(await response.blob());
    picture.getContext('2d').drawImage(image, 0, 0, size, size);
    first.replaceWith(picture);
  };
  // Without it, the letter stays.
  if (person.photo) paint().catch(() => {});
  return root;
}
