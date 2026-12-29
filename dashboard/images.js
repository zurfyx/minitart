// Images, at the top of Settings: a tile for each kind's image, and a dialog that says how a
// job asks for it, how it is updated and what is in it (D11). A button updates the image there
// is (D38); another is chosen with a command. Every text of an image is untrusted and written
// as text.

import { h } from './charts.js';

const day = (at) =>
  new Date(at).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

/** A command or a line of a workflow, and a button that copies it. */
function code(text) {
  const copy = h(
    'button',
    {
      type: 'button',
      class: 'quiet',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(text);
          copy.textContent = 'Copied';
        } catch {
          // Only a page over HTTPS, or on the Mac itself, may write to the clipboard.
          getSelection()?.selectAllChildren(line);
          copy.textContent = 'Selected';
        }
        setTimeout(() => (copy.textContent = 'Copy'), 1500);
      },
    },
    'Copy',
  );
  const line = h('code', {}, text);
  return h('div', { class: 'command' }, line, copy);
}

/** What a first build starts from, when nothing says otherwise (UPSTREAM in src/image.ts). */
const FIRST = {
  macos: ' It has the newest Xcode, and downloads about 70 GB.',
  linux: ' It is Ubuntu, and downloads about 3 GB.',
};

const part = (title, ...children) => h('section', {}, h('h3', {}, title), ...children);
const say = (text) => h('p', {}, text);
const next = (steps) =>
  h(
    'details',
    {},
    h('summary', {}, 'What happens next'),
    h('ol', {}, ...steps.map((step) => h('li', {}, step))),
  );

/** The tiles: one for each image, and one that says how to use another. */
export function imageTiles(images, { status, size, open }) {
  return [
    ...images.map((image) =>
      h(
        'button',
        {
          type: 'button',
          class: 'image-tile',
          'data-image': image.label,
          'aria-haspopup': 'dialog',
          onclick: () => open(image.label),
        },
        h(
          'span',
          { class: 'top' },
          h('span', { class: `swatch ${image.pool}`, 'aria-hidden': 'true' }),
          h('b', {}, image.title),
          h('span', { class: 'num' }, size(image) ?? ''),
        ),
        h('code', {}, image.label),
        image.has.length ? h('span', { class: 'has' }, image.has.join(', ')) : null,
        image.status
          ? status(...image.status)
          : h('span', { class: 'has' }, image.builtAt ? `Built ${day(image.builtAt)}` : ''),
      ),
    ),
    h(
      'button',
      {
        type: 'button',
        class: 'image-tile other',
        'data-image': 'other',
        'aria-haspopup': 'dialog',
        onclick: () => open('other'),
      },
      h('b', {}, '+ Use another image'),
      h('span', { class: 'has' }, 'Another Xcode, or your own'),
    ),
  ];
}

/**
 * What the dialog says of one image. `free` and `size` are written out, or null. `choice` is
 * the caller's to keep while the dialog is open: what was picked in it. `ask` begins its
 * update, or stops it.
 */
export function imageParts(image, { size, download, free, choice, ask }) {
  const mac = image.pool === 'macos';
  const steps = [
    image.missing || image.newer
      ? 'minitart downloads the image it starts from.'
      : image.own
        ? 'minitart starts from your image as you left it.'
        : image.fixed
          ? 'minitart starts from the version it is pinned to.'
          : 'minitart downloads a newer version, if there is one.',
    mac
      ? 'It builds yours in a VM of its own. macOS runs two at most, so one macOS job runs meanwhile.'
      : 'It builds yours in a VM of its own, while jobs keep running.',
    'It checks that a job can start from the new image, then puts it in place of the old one. If anything fails, nothing changes.',
    'The next job starts from it. Workflows stay as they are.',
  ];
  const parts = [
    part(
      'Use it in a workflow',
      say('Put its label on a job. Every job with this label starts from this image.'),
      code(`jobs:\n  test:\n    runs-on: ${image.label}`),
    ),
    part(
      image.missing ? 'Build it' : image.newer ? 'Update it' : 'Rebuild it',
      ...(image.update?.text
        ? progress(image, ask)
        : [
            say(
              image.missing
                ? `Only ${mac ? 'macOS' : 'Linux'} jobs need it.${image.from === null ? FIRST[image.pool] : ''}`
                : image.newer
                  ? 'There is a newer version of the image it starts from.'
                  : 'Building it again brings the latest packages.',
            ),
            image.update?.failed
              ? h('p', { class: 'failed' }, `The last try failed: ${image.update.failed}`)
              : null,
            h(
              'div',
              { class: 'act' },
              h(
                'button',
                {
                  type: 'button',
                  class: image.missing || image.newer ? 'primary' : null,
                  onclick: () => ask(true),
                },
                image.missing ? 'Build now' : image.newer ? 'Update now' : 'Rebuild now',
              ),
              download
                ? h('span', {}, `${download} to download${free ? `, ${free} free` : ''}`)
                : null,
            ),
            h('p', { class: 'or' }, 'Or on this Mac, run:'),
            code(image.command),
          ]),
      next(steps),
    ),
  ];
  if (image.xcode && !image.missing)
    parts.push(part('Choose the Xcode version', xcode(image, choice)));
  if (!image.missing) {
    parts.push(
      part(
        'What is in it',
        flow(image, mac, size),
        h(
          'dl',
          {},
          ...[
            ['Tools', image.tools],
            ['Starts from', image.from ?? 'Not recorded'],
            ['Built', image.builtAt ? day(image.builtAt) : 'Not recorded'],
          ].flatMap(([term, text]) => [h('dt', {}, term), h('dd', {}, text)]),
        ),
      ),
    );
  }
  return parts;
}

/** An update that runs: where it is, and a button that stops it. */
function progress({ update }, ask) {
  const known = update.percent !== null;
  return [
    h('p', { id: 'image-doing' }, update.text),
    h(
      'div',
      {
        class: known ? 'progress' : 'progress unknown',
        role: 'progressbar',
        'aria-labelledby': 'image-doing',
        ...(known
          ? { 'aria-valuenow': update.percent, 'aria-valuemin': 0, 'aria-valuemax': 100 }
          : {}),
      },
      h('span', { style: known ? `width: ${update.percent}%` : null }),
    ),
    h(
      'div',
      { class: 'act' },
      h('button', { type: 'button', onclick: () => ask(false) }, 'Stop'),
      h('span', {}, 'Jobs keep running. You can close this.'),
    ),
  ];
}

/** Where the image comes from, what minitart adds, and what comes out. */
function flow(image, mac, size) {
  const box = (term, name, detail) =>
    h('div', {}, h('small', {}, term), h('b', {}, name), detail ?? '');
  const arrow = () => h('span', { 'aria-hidden': 'true' }, '→');
  const base = image.own
    ? 'Your own image'
    : image.from?.startsWith('ghcr.io/cirruslabs/')
      ? 'Cirrus Labs'
      : 'An image';
  return h(
    'div',
    { class: 'flow' },
    box('Starts from', base, image.title),
    arrow(),
    box('minitart adds', mac ? 'Network settings' : 'Docker, build tools', 'gh, GitHub’s runner'),
    arrow(),
    box('Your image', image.label, size),
  );
}

/** The newest Xcode, or one that stays: what each does, and its command. */
function xcode({ xcode: { image, version, stays } }, choice) {
  const root = h('div');
  const draw = (stay) => {
    const option = (value, text) =>
      h(
        'button',
        { type: 'button', 'aria-pressed': String(stay === value), onclick: () => pick(value) },
        text,
      );
    root.replaceChildren(
      h(
        'div',
        { class: 'choice', role: 'group', 'aria-label': 'Xcode version' },
        option(false, 'Newest'),
        option(true, version ? `Stay on ${version}` : 'Stay on one'),
      ),
      say(
        !stay
          ? 'Every rebuild gets the newest Xcode there is an image for.'
          : version
            ? `Every rebuild keeps Xcode ${version}.`
            : 'Every rebuild keeps the version you name in place of VERSION, such as 27.2.',
      ),
      code(
        `minitart image build macos --from ${image}:${stay ? (version ?? 'VERSION') : 'latest'}`,
      ),
    );
  };
  const pick = (value) => {
    choice.stays = value;
    draw(value);
    root.querySelector('[aria-pressed="true"]')?.focus();
  };
  draw(choice.stays ?? stays);
  return root;
}

const CIRRUS = 'ghcr.io/cirruslabs/macos-tahoe-xcode';

/** What the dialog says of using an image other than the two there are. */
export function otherParts() {
  return [
    part(
      'Another Xcode',
      say('Any version Cirrus Labs has an image for, by its number:'),
      code(`minitart image build macos --from ${CIRRUS}:27.1`),
    ),
    part(
      'Your own',
      say('Copy an image, open it, install what you need and shut it down. Then build from it:'),
      code(
        `tart clone ${CIRRUS}:latest my-macos\ntart run my-macos\nminitart image build macos --from my-macos`,
      ),
      next([
        'minitart builds the new image in a VM of its own.',
        'It replaces your macOS image once it is ready.',
        'Workflows keep the label minitart-macos, and later rebuilds keep your choice.',
      ]),
    ),
  ];
}
