# D21: A VM reaches the Mac itself for DNS only, by a firewall rule the setup installs

Status: `DECIDED`

## Decision

The setup installs a rule in macOS's firewall, pf (`firewall/install.sh`, run once with
`sudo`): on a VM's network interface, the Mac accepts DNS, and drops everything else
addressed to it, unicast, broadcast and multicast.

- The rules live in their own anchor, `com.apple/251.minitart`, loaded from
  `/etc/pf.anchors/minitart` by a LaunchDaemon at every boot. `/etc/pf.conf` is not touched:
  macOS's own file already evaluates every anchor under `com.apple/`.
- **minitart starts no VM until the rule is installed**, the same as without Softnet: the
  jobs wait on GitHub and the dashboard says which step is missing. `minitart doctor`
  requires it, and `minitart selftest` proves it from inside a VM.
- `firewall/uninstall.sh` removes it.

## Why

Softnet keeps a VM off the home network and the tailnet
([D04](D04-the-internet-and-nothing-private.md)), and lets it reach one address of the Mac:
the gateway of the VM's own network, where macOS answers its DNS. Anything else the Mac
serves to every network answers there too. Measured on the Mac this was built on, from
inside a VM on Softnet: Kerberos (88), AirPlay Receiver (5000 and 7000) and Handoff's
`rapportd` were open. SSH and Screen Sharing were not, only because the owner already had a
pf rule keeping those to the tailnet.

Turning services off one by one is a list someone has to keep, of things macOS turns on by
itself. A rule that says what a VM may reach on the Mac, and drops the rest, needs no list:
the same reasoning as D04, and the owner's standing preference.

DNS alone, because DHCP never reaches the Mac. Since 0.24 Softnet answers a VM's DHCP in its
own process (its README says it delivers the lease through its own DHCP server, and on the
Mac, with Softnet 0.26, macOS's DHCP server was not running and a VM's lease never expired).
minitart requires 0.24.1 or later.

The first version of the rules, v1, also let DHCP through, on UDP ports 53 and 67 to the
gateway and to 255.255.255.255. **It counts as closed, as the current v2 does**: beside a
Softnet of 0.24.1 or later nothing asks the Mac for DHCP, and macOS does not run its DHCP
server for those VMs, so in practice v1 opens nothing that v2 closes. Refusing it would stop
every job until someone typed a password, and after a plain `brew upgrade` minitart restarts
by itself ([D36](D36-replaced-while-it-runs.md)), with nobody there. So `doctor` and Health
show a note that a newer rule is out, which is not something to fix, and `doctor --fix`
installs it.

Rules that are missing, cannot be read, name no version or one below 1, or are not loaded at
boot start no VM, and nor does v1 beside a Softnet known to be older. A newer version's
rules count: a newer minitart wrote them.

pf, because it is already on every Mac and it is what the owner's own rule uses. Its own
anchor under `com.apple/`, because that needs no edit to a system file that macOS updates
replace.

## Consequences

- A third `sudo` step in the setup, after Softnet's and the one that stops sleep.
- Softnet gives every VM a network of its own, a `/29` it picks, and macOS names the
  interfaces as they come (`bridge100`, `bridge101`, …), giving a new VM the lowest number
  that is free. Checked again on Softnet 0.26: one VM, one interface, and a VM started after
  another stopped took the freed number. The rules name the first thirty-two, and follow
  each network's address by naming the interface, `(bridgeN)`, not a range. **That is where
  the limit on Linux VMs comes from**: minitart runs at most twenty-eight VMs at once (two
  macOS, twenty-six Linux), leaving four interfaces for the VMs it does not count: an image
  being built of each kind, the one `selftest` boots, and one of the owner's own. A VM that
  could not be deleted keeps its place in the count until it is gone, and while the VMs
  cannot be listed none is started. A test holds the limit and the rules to the same number.
  Linux VMs have no other limit; memory decides the rest.
- The rules apply to every VM on those interfaces, not only minitart's: a VM of the owner's
  own also stops reaching the Mac's services at its gateway. What the Mac itself starts
  toward a VM (`ssh` into one, say) still works, and so do DNS and the internet.
- **DHCP is closed to VMs that are not minitart's too.** On Softnet it works, as Softnet
  answers it. On macOS's shared network (Tart's default, other VM apps, Internet Sharing)
  the Mac answers it, and v2 does not let the question in: a VM there, the owner's own or
  one started with `--unsafe-shared-network`, is expected to get no address on `bridge100`
  to `bridge131`, and so is a device that shares the Mac's connection. This was read from
  the rules and has not been tested. The owner weighed it, with keeping v1's allowance as
  the alternative, and chose to close it.
- The way back is by hand, with no setting for it: the v1 installer, which
  [setup](../setup.md#a-vm-of-your-own-gets-no-address) gives with how to tell. minitart's
  jobs run behind v1. `doctor --fix` and `minitart upgrade` install v2 over it again.
- Where minitart's own service (`minitart service install`) runs on the shared network,
  `doctor --fix` and the upgrade leave a v1 that counts in place. They do not know of a
  minitart started that way in a terminal, and with no rule that counts they install v2.
- `minitart upgrade` runs `doctor --fix`, so it asks for the password for the newer rule too.
  Declined, or run without a terminal, the rule stays a note and the upgrade goes on. In a
  terminal nobody is at, `sudo` waits until it gives up, and only then does minitart restart.
- A minitart from before v2 knows v1 alone, and starts no VM behind v2. `minitart upgrade`
  restarts it. One that goes on running after a plain `brew upgrade`, or an older one put
  back, stops new jobs once v2 is installed, until the newer one runs.
- The rules cover a VM's own gateway address and nothing else of the Mac's. Keeping a VM
  from the Mac's other addresses, on the LAN and the tailnet, is Softnet's part
  ([D04](D04-the-internet-and-nothing-private.md)); a VM started by hand on Tart's default
  network has only this half. Keeping it from the other VMs, and from the Mac's addresses on
  their networks, is Softnet's part too: those addresses are private, so Softnet drops them.
  macOS also keeps the networks apart: with Softnet's filter off, it forwarded nothing from
  one VM's network to another's, nor let a VM reach the Mac's address on another VM's
  network. `selftest` tries the Mac's addresses on the networks of the VMs running when it
  starts.
- `selftest` passes the gateway only on silence: with the rules loaded, every port but DNS
  times out, and a refusal means they are not.
- `doctor` can see that the two files are in place, not that pf has the rules loaded:
  reading pf's state takes root. `selftest` is what shows they work. It tries TCP, so it does
  not tell v1 from v2.
- A job still reaches the Mac's DNS resolver, and so can look up names the Mac can.
- pf must be enabled; the LaunchDaemon enables it. On a Mac with no other pf rules that
  changes nothing else.
