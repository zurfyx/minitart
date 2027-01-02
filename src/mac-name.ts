// What the dashboard calls this Mac.

import { execFile } from 'node:child_process';
import { hostname } from 'node:os';

/**
 * The name its owner gave this Mac, as System Settings shows it: "Mona’s Mac mini". The host name
 * is not that: macOS can take it from the network, with the router's domain on the end. It is
 * only for when macOS does not answer.
 */
export async function macName(ask: () => Promise<string | null> = computerName): Promise<string> {
  return (await ask())?.trim() || hostname();
}

function computerName(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('scutil', ['--get', 'ComputerName'], { timeout: 5000 }, (error, stdout) =>
      resolve(error ? null : stdout),
    );
  });
}
