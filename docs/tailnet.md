# The dashboard from another device

The dashboard listens on `127.0.0.1` only. To open it from your phone or laptop, let
Tailscale Serve forward a name on your tailnet to it over HTTPS. Every half a minute,
minitart reads `tailscale serve status` and answers to the names forwarded to the dashboard
(`http://127.0.0.1:4141`, or the port it runs on) as a whole. It answers to no other
forward: not plain HTTP, not bare TCP, not a path under a name (`--set-path`), not a name
published through Funnel. There is nothing to set in minitart, but its service looks for
the `tailscale` command in `/opt/homebrew/bin` or `/usr/local/bin` only, where Tailscale's
command-line install puts it.

**Everyone your tailnet lets reach that name can do everything you can do at the Mac.**
What that covers, and who decides it, is in [Security](security.md#the-dashboard).

Both ways below need HTTPS certificates turned on for your tailnet
([HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates)). The commands use the
dashboard's port, `4141`. If minitart runs with `--port`, use that number instead, and run
`doctor` with the same port in `MINITART_PORT`.

## A name of its own: a Tailscale Service

A Tailscale Service gives the dashboard its own name, `https://minitart.<tailnet>.ts.net`.
It needs three things in your tailnet (**Owner**), each set up as Tailscale's documentation
shows:

1. A Service named `minitart`, with port `tcp:443`
   ([define a Service](https://tailscale.com/docs/features/tailscale-services#step-1-define-a-tailscale-service)).
2. A tag on the Mac: a Service is hosted by a tagged device
   ([tags](https://tailscale.com/docs/features/tags)). A tagged device belongs to its tag,
   not to you, so rules written for your own devices, such as SSH, stop covering the Mac.
3. A grant in the policy file that lets people reach it, because wildcard rules do not cover
   a Service ([grants](https://tailscale.com/docs/features/access-control/grants)). On a
   shared tailnet, name the users instead of `*`:

   ```json
   { "src": ["*"], "dst": ["svc:minitart"], "ip": ["*"] }
   ```

Then on the Mac:

```bash
tailscale serve --service=svc:minitart --https=443 http://127.0.0.1:4141
```

and approve the Mac as the Service's host
([approve a host](https://tailscale.com/docs/features/tailscale-services#step-3-approve-a-service-host)).

## A port on the Mac's own name

Without a Service, a port on the Mac's tailnet name works too, with no Service or tag to
set up. If your policy file has rules of its own, one of them must let your devices reach
the Mac on that port ([grants](https://tailscale.com/docs/features/access-control/grants)):

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:4141
```

## Check it

`minitart doctor` shows `ok  Tailnet: The dashboard is at https://…`, and that address
opens from another device on your tailnet. The first request can take a few seconds while
Tailscale gets the certificate.

No `Tailnet` line at all means minitart saw no forward to the dashboard: check that the
`tailscale` command is where the service looks for it, and that the forward is one of the
two above.

## What not to do

- **No plain HTTP.** Use `--https`, as above: minitart does not answer to a plain-HTTP name.
- **No Funnel.** `tailscale funnel` publishes the dashboard to the internet. minitart then
  refuses that name altogether, from your own devices too
  ([Funnel](https://tailscale.com/docs/features/tailscale-funnel)).
- **No bare TCP.** Forward with `--https` to `http://127.0.0.1:4141`, not with `--tcp` or
  `--tls-terminated-tcp`.
- **No reset.** If `doctor` shows a `FIX  Tailnet` line, run the command it shows, which
  changes that one forward. `tailscale funnel reset` is not it: it removes every forward on
  the Mac.
