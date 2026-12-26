# 🐑 Shepherd

Pull-based monitoring for a handful of VPSes, with **no monitoring server to run**. The control plane is a Cloudflare Worker with a D1 database. Each VPS runs a small Go agent that polls the Worker, so your servers need no inbound ports.

**What it does**

- CPU, memory, disk and network charts per VPS
- Docker containers: status, health, logs, restarts and image updates
- Pending OS updates (apt and dnf), with optional remote patching and reboots
- Warnings when a pending update fixes a critical CVE or one that is [known to be exploited](https://www.cisa.gov/known-exploited-vulnerabilities-catalog)
- Alerts through ntfy, a signed webhook or email

The agent only runs a fixed list of job types. The server can't send it arbitrary shell commands.

## What you need

- A Cloudflare account with a domain on it. The free plan is enough for a few VPSes.
- Cloudflare Zero Trust enabled on that account (the free plan works). It provides the dashboard login.
- [Node.js](https://nodejs.org) 22+ and [Go](https://go.dev) (version in [`agent/go.mod`](agent/go.mod)) on the machine you deploy from.
- VPSes running Linux with systemd, on amd64 or arm64.

## Setup

The examples use `shepherd.example.com`. Replace it with your own hostname everywhere.

### 1. Create your config

```bash
git clone <this-repo> shepherd
cd shepherd/server
npm install
cp wrangler.example.jsonc wrangler.jsonc
npx wrangler login
npx wrangler whoami
npx wrangler d1 create shepherd
```

If `d1 create` offers to add the database to your config, decline: the binding is already there. Then edit `wrangler.jsonc`:

| Setting | Value |
|---|---|
| `account_id` | Account ID shown by `whoami` |
| `routes[0].pattern` | Your hostname, e.g. `shepherd.example.com` |
| `database_id` | ID printed by `d1 create` |
| `BASE_URL` | `https://` + your hostname |
| `ACCESS_TEAM_DOMAIN` | Your Zero Trust team domain, `<team>.cloudflareaccess.com` |
| `ACCESS_AUD` | Leave empty for now (step 3) |

`wrangler.jsonc` is gitignored, so your IDs and hostname stay out of the repo. Keep a backup of it.

### 2. Deploy

```bash
npm run migrate:remote
npm run deploy
```

This builds the agent binaries, uploads everything and creates the DNS record for your hostname. The dashboard refuses all access until the next step is done.

### 3. Protect the dashboard with Cloudflare Access

In the Cloudflare dashboard, under Zero Trust → Access, create two self-hosted applications:

1. **Dashboard:** hostname `shepherd.example.com`, no path, with an **Allow** policy for your own email address.
2. **Public paths:** a **Bypass** policy for *Everyone* on these paths of the same hostname:
   - `/api/v1/checkin` and `/api/v1/enroll` (agents authenticate with their own tokens)
   - `/install.sh` and `/releases/*` (public downloads without secrets)

Copy the **Application Audience (AUD) tag** of the *Dashboard* application into `ACCESS_AUD` in `wrangler.jsonc`, then run `npm run deploy` again.

> [!IMPORTANT]
> Never bypass the whole hostname. The Worker also checks the Access login itself, so a mistake locks you out rather than opening the dashboard.

### 4. Add a VPS

Open `https://shepherd.example.com`, sign in, and choose **Add VPS**. It shows a one-line install command with a single-use token. Run that on the VPS, and it appears in the dashboard within about 30 seconds.

Two optional permissions can be ticked there:

| Flag | Allows | Security impact |
|---|---|---|
| `--enable-updates` | Installing OS updates remotely | The agent user becomes root-equivalent and most sandboxing is off |
| `--enable-reboot` | Rebooting remotely | The agent may run `shutdown`; system files stay read-only to it |

Without them the agent runs fully sandboxed. If Docker is installed, the agent joins the `docker` group, which is also root-equivalent. See [Security](docs-shepherd/01-Architecture/Security.md).

### 5. Notifications (optional)

Configure channels on the dashboard's Alerts page. Two of them need a secret:

```bash
npx wrangler secret put SHEPHERD_WEBHOOK_SECRET
npx wrangler secret put SHEPHERD_EMAIL_API_KEY
```

The first signs webhook payloads; the second is the API key for a Resend-compatible email service.

## CVE warnings

Once a day each agent works out which CVEs its pending OS updates would fix. Shepherd alerts on those with a CVSS score of 9.0 or higher, or listed by CISA as exploited. Critical ones can take a few hours to all appear after the first scan.

It only covers apt and dnf packages with a fix available, not Docker images or software installed another way. On Debian and Ubuntu, the names and versions of packages with pending updates are sent to [OSV.dev](https://osv.dev). See [CVE warnings](docs-shepherd/02-Features/CVE-Warnings.md).

## Troubleshooting

- **Agents or the installer get a Cloudflare challenge page:** Bot Fight Mode challenges datacenter IPs, and the free plan can't exempt single paths. Turn it off for the zone.
- **`access_not_configured`:** `ACCESS_AUD` or `ACCESS_TEAM_DOMAIN` is empty. Fill it in and redeploy.
- **An agent stays offline:** run `journalctl -u shepherd-agent -n 30` on the VPS.

## Maintenance

- **Upgrade the server:** pull, then run `npm run migrate:remote` and `npm run deploy` in `server/`.
- **Upgrade an agent:** rerun the installer on the VPS. Its enrollment and permissions are kept.

  ```bash
  curl -fsSL https://shepherd.example.com/install.sh | sudo bash
  ```

- **Remove an agent:** remove it in the dashboard, then run this on the VPS:

  ```bash
  curl -fsSL https://shepherd.example.com/install.sh | sudo bash -s -- --uninstall
  ```

- **Back up the database:** `npm run backup` in `server/`.

## Local development

In `server/`, copy the example `.dev.vars` (gitignored). It skips the Access login locally; never set `DEV_DISABLE_ACCESS` in `wrangler.jsonc`.

```bash
cp .dev.vars.example .dev.vars
npm run migrate:local
npm run dev
```

Run `npm test` for the tests and `npm run check` for type checking (after creating `.dev.vars` and running `npm run types`).

## Documentation

The design docs are in [`docs-shepherd/`](docs-shepherd/00-Overview/Home.md), written as an Obsidian vault. Code changes must keep them in sync; see [`CLAUDE.md`](CLAUDE.md) and the [documentation rules](docs-shepherd/99-Meta/Documentation-Rules.md).
