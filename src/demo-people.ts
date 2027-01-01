// The people of the demo's made-up jobs, with what GitHub would say of each: one with a picture,
// one without, and a bot. The pictures are drawn for this, 80 pixels square.

import type { PeopleSource, Person, Photo } from './people.ts';

const MONA = [
  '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',
  'luwAAAAASUVORK5CYII=',
].join('');

const BOT = [
  'iVBORw0KGgoAAAANSUhEUgAAAFAAAABQCAIAAAABc2X6AAADCUlEQVR4nOyZzWsTQRTAX9KQpJKYapNUWxVilIaCUtSD',
  'CKEiiiiCeBFbEER6EnvzUPwLeqgXI/QSFREvovSgULQixkIPfiBUqClaLUYam2T7YUPtNsnGUXsoOaQ7b3dmy2R+5DAz',
  'ZGbfj52debPraOsdh1rCDjWGFBYdKSw6Ulh0pLDoOIAvHRFP91H/nqCLlL9k1PirXCKZB47YeKaWx9q8sYs7Khp77v94',
  'Ob4IvOA6pbs7GnU2soPrlN79bybraWSHXKVZ8jWj6mxkB1fheELR2cgOrsJkNb5yL7W2hVR5LtHAfx+u2HU5b8IgFy3x',
  'kcKiI4VFp+aETTge7t9Zf+5QQzjoDAddDZvqwGzml0qTGXVyRh18vzCW+g3GMCTsdNiuHg9cijbWcZkoJQ3ujiix55mi',
  'Bmjwwq3bXDe6WkIBroc7QjK9fP3h9MRP5JEDf2tOt/v42xIi293k0oAFKdy+q/5ydCtYBLk0mV+AAil89oDPbreBRZBL',
  'Xzi8BVAgT0uRZjdYSgj7YggpbMnTa0oASGGv2+KMxe9BbvgytRQdJq94covF/qHM6Oe/r2+O7PVcOxX0ex2MetGia8ST',
  '+zb3nAiQQmw4++zjr3X/3/d0Zmhs9W9PPiwUS+X+zhZGvWhj0zWlyYihgJP8/g+9LiMT+SpVc3vRxqbrDpPhKgrVyata',
  'laq5vWhjk6u06EhhM/C47FWq5vaihcmg0VZPlaq5vWhhknj0nmly1NnWphDsetHCRJhkSH3nm4ESXC9adE3pb9mVisLG',
  'gTY2XcIkayPDkR8pwAaDNjZdU5rkqHrSVEugjU3uw/rI5UtgKegAkMLJ6WWwFHQAWOG01cJpvsKP384VimWwiCVVe/Rm',
  'DlAghb8rhVsvLNuibg5nU7MFQIFfpe+8Vj5Z8SSTp/fB6CxgwQtrZegamIonlJKBj5dUkAvdTiidA1OagYfJpA/iB33h',
  'JhfbD+KZlcF388Y/iJtweCBBGI+DGzLTEh0pLDpSWHSksOhIYdGRwqIjhUVHCouOFBadmhP+AwAA///0UaJtAAAABklE',
  'QVQDAIX2NDhOhGlsAAAAAElFTkSuQmCC',
].join('');

const PEOPLE = new Map<string, { name: string | null; photo: Photo | null }>([
  ['mona', { name: 'Mona Lisa', photo: png(MONA) }],
  ['hubot', { name: 'Hubot', photo: null }],
  // An App's profile has no name of its own.
  ['dependabot[bot]', { name: null, photo: png(BOT) }],
]);

/** In place of GitHub's answers: known from the start, and nothing is asked. */
export const DEMO_PEOPLE: PeopleSource = {
  look: (login) => {
    const one = PEOPLE.get(login);
    const person: Person | null = one ? { name: one.name, photo: one.photo !== null } : null;
    return { person, asking: null };
  },
  photo: (login) => PEOPLE.get(login)?.photo ?? null,
};

/** With `atob`, which a browser has too. */
function png(base64: string): Photo {
  return { type: 'image/png', bytes: Uint8Array.from(atob(base64), (one) => one.charCodeAt(0)) };
}
