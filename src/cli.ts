/**
 * minitart's command line: every command, its argument and its flags, in one place. `minitart
 * --help` (`usage`), the options `main.ts` parses (`parseOptions`) and the command reference,
 * docs/commands.md (`scripts/cli-reference.mjs`), are made from it, and
 * `scripts/cli.test.mjs` holds `main.ts` and every command the docs show to it. A new command or
 * flag is added here, then handled in `main.ts`.
 */

/** A flag: `--name`, with a value or without one. */
export interface Flag {
  name: string;
  /** Written for the value, such as `<n>`; a flag without one is a switch. */
  value?: string;
  about: string;
  /** The value when the flag is not given, as `--help` says it. */
  default?: string;
}

/** A command: the words that name it, the argument it takes, the flags it reads. */
export interface Command {
  words: string[];
  /** Written for its argument, such as `<kind>`. */
  argument?: string;
  /** The argument's values, when they are a fixed few. */
  values?: string[];
  about: string;
  /** Names from FLAGS. */
  flags: string[];
}

export const FLAGS: Flag[] = [
  { name: 'port', value: '<n>', about: "the dashboard's port", default: '4141' },
  {
    name: 'unsafe-shared-network',
    about: 'let VMs reach your LAN (for trying minitart out only)',
  },
  { name: 'demo', about: 'made-up jobs and VMs, to look at the dashboard' },
  { name: 'foreground', about: 'run in this window until you stop it, and set nothing up' },
  { name: 'fix', about: "put right what is wrong, asking for the Mac's password when needed" },
  { name: 'now', about: 'do not wait for running jobs; they fail and can be re-run' },
  { name: 'from', value: '<image>', about: 'the image to start from; later builds keep it' },
];

export const COMMANDS: Command[] = [
  {
    words: ['start'],
    about: 'set this Mac up if it is not, and keep minitart running',
    flags: ['port', 'foreground', 'unsafe-shared-network', 'demo'],
  },
  { words: ['doctor'], about: 'check this Mac, and say what is wrong', flags: ['fix'] },
  {
    words: ['upgrade'],
    about: 'a new minitart: jobs finish, the software changes, it restarts',
    flags: ['now'],
  },
  { words: ['drain'], about: 'start no new jobs; the running ones finish', flags: [] },
  { words: ['resume'], about: 'start new jobs again, after drain', flags: [] },
  {
    words: ['image', 'build'],
    argument: '<kind>',
    values: ['linux', 'macos'],
    about: 'build the image job VMs are cloned from: linux or macos',
    flags: ['from'],
  },
  {
    words: ['selftest'],
    about: 'boot a VM and check what it can reach',
    flags: [],
  },
  {
    words: ['service', 'install'],
    about: 'start minitart at login, with these flags',
    flags: ['port', 'unsafe-shared-network'],
  },
  { words: ['service', 'uninstall'], about: 'stop starting minitart at login', flags: [] },
];

/** The flags every command takes, and that take no command. */
export const GLOBAL_FLAGS: Flag[] = [
  { name: 'version', about: "print minitart's version" },
  { name: 'help', about: 'print this' },
];

/** A flag as it is typed: `--port <n>`. */
export function spelled(one: Flag): string {
  return `--${[one.name, one.value].filter(Boolean).join(' ')}`;
}

/** What a flag does, with its default: the words `--help` and docs/commands.md both show. */
export function described(one: Flag): string {
  return one.default ? `${one.about} (default ${one.default})` : one.about;
}

/** A flag by name; a name that is not one is a mistake in COMMANDS. */
export function flag(name: string): Flag {
  const found = [...FLAGS, ...GLOBAL_FLAGS].find((one) => one.name === name);
  if (!found) throw new Error(`No flag --${name} in src/cli.ts`);
  return found;
}

/** What `--help` prints, ending with the site's address. */
export function usage(site: string): string {
  const width = 34;
  const line = (left: string, right: string) =>
    right ? `${left.padEnd(width - 1)} ${right}`.trimEnd() : left;
  const lines = ['minitart: GitHub Actions runners on your own Mac, every job in a fresh VM', ''];
  for (const command of COMMANDS) {
    const name = ['minitart', ...command.words, command.argument].filter(Boolean).join(' ');
    lines.push(line(`  ${name}`, command.about));
    for (const name of command.flags) {
      lines.push(line(`      ${spelled(flag(name))}`, described(flag(name))));
    }
  }
  for (const one of GLOBAL_FLAGS) lines.push(line(`  minitart --${one.name}`, one.about));
  return `${lines.join('\n')}\n\n${site}`;
}

/** The options for `parseArgs`: every flag, each read as a string or a switch. */
export function parseOptions(defaults: Record<string, string> = {}) {
  const options: Record<
    string,
    { type: 'string' | 'boolean'; short?: string; default?: string | boolean }
  > = {};
  for (const one of [...FLAGS, ...GLOBAL_FLAGS]) {
    options[one.name] = one.value
      ? {
          type: 'string',
          ...((defaults[one.name] ?? one.default) !== undefined && {
            default: defaults[one.name] ?? one.default,
          }),
        }
      : { type: 'boolean', default: false };
  }
  options['help'] = { type: 'boolean', short: 'h', default: false };
  return options;
}
