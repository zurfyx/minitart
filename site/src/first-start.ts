// What the landing page says about installing minitart and the first `minitart start`: the one
// copy of it, so that a change to what the command does is a change to this file.

/** The two lines that install minitart and set the Mac up. */
export const INSTALL = ['brew install zurfyx/tap/minitart', 'minitart start'];

/** The one line that installs the menu bar app, and minitart with it. */
export const INSTALL_APP = ['brew install zurfyx/tap/minitart zurfyx/tap/minitart-app'];

export const FIRST_START = {
  lead: 'The second line sets the Mac up the first time you run it.',
  steps: [
    {
      title: 'It asks once',
      text: 'It lists what it will change, then installs Tart and Softnet and protects the network. It keeps the Mac awake for its jobs.',
    },
    {
      title: 'It builds the Linux image',
      text: 'A 3 GB download the first time. The macOS image is a separate, larger one.',
    },
    {
      title: 'It opens the dashboard',
      text: 'Connect GitHub there, and choose your repos.',
    },
  ],
};
