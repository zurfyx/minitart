import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const css = readFileSync(join(import.meta.dirname, 'style.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

/** The declarations of the first rule for `selector` after `from` in the styles. */
function rule(selector, from = 0) {
  const at = css.indexOf(`\n${selector} {`, from);
  assert.notEqual(at, -1, `no rule for ${selector}`);
  return css.slice(at, css.indexOf('}', at));
}

const px = (text, pattern) => {
  const found = pattern.exec(text);
  assert.ok(found, `${pattern} not in ${text}`);
  return Number(found[1]);
};

// Safari works out a size container's queries from a layout without its newly inserted
// content. A live update that replaced the jobs' rows and changed the rail at once then
// scrolled a phone's page up to fit that shorter page (style.css, above the narrow rules).
test('no size container: a live update does not scroll the page in Safari', () => {
  assert.doesNotMatch(css, /container(-type)?\s*:[^;{}]*\b(inline-)?size\b/);
  assert.doesNotMatch(css, /@container\b/);
});

// The narrow rules are the page's content width, said as the window's: the rail and the
// page's padding beside it on a wide window, the phone's padding under the menu's breakpoint.
test('the narrow rules start where the page’s content is 860px and 660px wide', () => {
  const rail = px(rule('body'), /grid-template-columns:\s*(\d+)px/);
  const padding = px(rule('.page'), /padding:\s*\d+(?:px)? (\d+)px/);
  const phoneAt = css.indexOf('\n@media (max-width: ');
  const phone = px(css.slice(phoneAt), /@media \(max-width: (\d+)px\)/);
  const phonePadding = px(rule('  .page', phoneAt), /padding:\s*\d+(?:px)? (\d+)px/);

  const beside = (content) => content + rail + 2 * padding;
  const onPhone = (content) => content + 2 * phonePadding;
  // Below the menu's breakpoint a phone's page is always under 860px.
  assert.ok(onPhone(860) > phone);
  assert.match(css, new RegExp(`\\n@media \\(width <= ${beside(860)}px\\) \\{`));
  assert.match(
    css,
    new RegExp(
      `\\n@media \\(width <= ${onPhone(660)}px\\), \\(${phone}px < width <= ${beside(660)}px\\) \\{`,
    ),
  );
});

// A flex item is never narrower than its text unless told so, and then the name ran out of the
// rail, cut mid-letter, with no ellipsis.
test('a long name of the Mac ends in an ellipsis inside the rail', () => {
  assert.match(rule('.brand > span'), /min-width:\s*0;/);
  assert.match(rule('.brand small'), /text-overflow:\s*ellipsis;/);
});
