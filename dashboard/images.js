// Images, at the top of Settings: a tile for each kind's image, and a dialog that says how a
// job asks for it, how it is updated and what is in it (D11). It changes nothing itself: the
// commands are the owner's to run. Every text of an image is untrusted and written as text.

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
 * the caller's to keep while the dialog is open: what was picked in it.
 */
export function imageParts(image, { size, download, free, choice }) {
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
      ? 'It builds yours in a VM of its own. macOS runs two macOS VMs at most, so leave one free.'
      : 'It builds yours in a VM of its own, while jobs keep running.',
    'The new image replaces the old one only once it is ready. If the build fails, nothing changes.',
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
      say(
        image.missing
          ? `Only ${mac ? 'macOS' : 'Linux'} jobs need it. On this Mac, run:`
          : image.newer
            ? 'There is a newer version of the image it starts from. On this Mac, run:'
            : 'Building it again brings the latest packages. On this Mac, run:',
      ),
      code(image.command),
      download
        ? h('p', { class: 'aside' }, `${download} to download${free ? `, ${free} free` : ''}`)
        : null,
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
