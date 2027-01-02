import assert from 'node:assert/strict';
import { hostname } from 'node:os';
import { test } from 'node:test';
import { macName } from './mac-name.ts';

test('the Mac is called what its owner called it', async () => {
  assert.equal(await macName(async () => 'Mona’s Mac mini\n'), 'Mona’s Mac mini');
});

test('its host name stands in when macOS gives no name', async () => {
  assert.equal(await macName(async () => null), hostname());
  assert.equal(await macName(async () => '\n'), hostname());
});
