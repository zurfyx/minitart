// What the landing page says about installing minitart and the first `minitart start`: the one
// copy of it, so that a change to what the command does is a change to this file.

/** The two lines that install minitart and set the Mac up. */
export const INSTALL = ['brew install zurfyx/tap/minitart', 'minitart start'];

/** The one line that installs the menu bar app, and minitart with it. */
export const INSTALL_APP = ['brew install zurfyx/tap/minitart zurfyx/tap/minitart-app'];

export const FIRST_START = {
  lead: 'The second one asks before it changes anything.',
  steps: [
    {
      title: 'Say yes',
      text: 'It lists what it’ll change, and why. Say no and nothing changes. Say yes and it asks for your Mac’s password once.',
    },
    {
      title: 'Wait for Linux',
      text: 'A 3 GB download, the first time. macOS can wait until you want it.',
    },
    {
      title: 'Pick your repos',
      text: 'Connect GitHub in the dashboard, then switch on the ones you want.',
    },
  ],
};
