import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const css = readFileSync(join(import.meta.dirname, 'style.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

// Safari (WebKit) lays the page out once without a size container's new content, to work out
// its queries. A live update that replaced the jobs' rows and changed the rail at once then
// scrolled a phone's page up to fit that shorter page (style.css, above the narrow-page rules).
test('no size container: a live update does not scroll the page in Safari', () => {
  assert.doesNotMatch(css, /container(-type)?\s*:[^;}]*\b(inline-)?size\b/);
  assert.doesNotMatch(css, /@container\b/);
});
