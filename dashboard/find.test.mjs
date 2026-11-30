import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findRepos, findViews, marked, VIEW_INFO } from './find.js';

test('every view is offered before anything is typed, and found by its name or its words', () => {
  assert.equal(findViews('').length, VIEW_INFO.length);
  assert.deepEqual(
    findViews('  SET ').map((one) => one.view),
    ['settings'],
  );
  // By name first, then by what it holds.
  assert.deepEqual(
    findViews('us').map((one) => one.view),
    ['usage'],
  );
  assert.deepEqual(
    findViews('rate limit').map((one) => one.view),
    ['github'],
  );
  assert.deepEqual(findViews('nothing like it'), []);
});

test('repos are found once each whatever their case, those that begin with it first', () => {
  const names = ['octo/app', 'Octo/App', 'octo/api', 'octo/rapid', 'acme/api-docs'];
  assert.deepEqual(findRepos(names, ''), [], 'none before anything is typed');
  assert.deepEqual(findRepos(names, 'ap'), ['acme/api-docs', 'octo/api', 'octo/app', 'octo/rapid']);
  assert.deepEqual(findRepos(names, 'APP'), ['octo/app']);
  assert.equal(findRepos(names, 'o', 2).length, 2);
});

test('the part of a name that matches is marked, whatever its case', () => {
  assert.deepEqual(marked('octo/API', 'api'), [
    { text: 'octo/', hit: false },
    { text: 'API', hit: true },
  ]);
  assert.deepEqual(marked('test', 'x'), [{ text: 'test', hit: false }]);
  assert.deepEqual(marked('test', ''), [{ text: 'test', hit: false }]);
  // Where lower case changes the length, nothing is marked rather than the wrong letters.
  assert.deepEqual(marked('İİ deploy', 'deploy'), [{ text: 'İİ deploy', hit: false }]);
});
