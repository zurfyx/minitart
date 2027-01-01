import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOGIN as ASKED_ABOUT } from '../src/people.ts';
import { cardLines, LOGIN, place } from './people.js';

const view = { width: 1200, height: 800 };
const card = { width: 260, height: 160 };
const name = (left, top) => ({ left, top, right: left + 40, bottom: top + 16 });

test('a card goes under its name, its text in line with it', () => {
  assert.deepEqual(place(name(500, 300), card, view), { left: 485, top: 322 });
});

test('with no room under its name it goes above', () => {
  assert.deepEqual(place(name(500, 700), card, view), { left: 485, top: 700 - 6 - 160 });
});

test('it never leaves the window, however small that is', () => {
  assert.equal(place(name(1190, 300), card, view).left, 1200 - 260 - 12);
  assert.equal(place(name(2, 300), card, view).left, 12);
  const low = place(name(20, 90), card, { width: 240, height: 180 });
  assert.deepEqual(low, { left: 12, top: 12 });
});

test('the card says who it is, by what GitHub knows', () => {
  const ran = { jobs: 1, ms: 60_000, lastAt: 1000, now: 121_000, days: 7 };
  const words = (login, name) => {
    const { title, under, link } = cardLines({ login, name, ...ran });
    return [title, under, link];
  };
  assert.deepEqual(words('mona', 'Mona Lisa'), ['Mona Lisa', 'mona', 'See their jobs']);
  assert.deepEqual(words('mona', null), ['mona', null, 'See their jobs']);
  // The same word twice says nothing more.
  assert.deepEqual(words('Hubot', 'hubot'), ['hubot', null, 'See their jobs']);
  assert.deepEqual(words('octo[bot]', null), ['octo[bot]', 'GitHub App', 'See its jobs']);
});

test('the card says what they ran', () => {
  const facts = (more) =>
    cardLines({ login: 'mona', name: null, days: 7, now: 7_200_000, lastAt: 0, ...more }).facts;
  assert.deepEqual(facts({ jobs: 188, ms: 43_080_000 }), [
    ['Last 7 days', '188 jobs · 11h 58m'],
    ['Last job', '2 h ago'],
  ]);
  assert.deepEqual(facts({ jobs: 1, ms: 61_000 })[0], ['Last 7 days', '1 job · 1m 01s']);
  assert.deepEqual(facts({ jobs: 0, ms: 0 })[0], ['Last 7 days', 'No job']);
  assert.equal(facts({ jobs: 1234, ms: 0 })[0][1].startsWith((1234).toLocaleString()), true);
});

test('the page links the same logins as minitart asks GitHub about', () => {
  assert.equal(String(LOGIN), String(ASKED_ABOUT));
});
