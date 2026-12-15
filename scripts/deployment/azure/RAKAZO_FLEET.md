# Rakazo fleet operator CLI

Manage separate Rakazo organizations from one terminal. Each organization is
an existing Docker Compose installation on its own Linux VM. The CLI runs
over OpenSSH and requires Python 3.9+ on the operator machine. There is no
fleet agent to install on a VM and no public Docker API.

For an optional operator dashboard, use the separate [Arcane pilot and IT
operations runbook](arcane/README.md). It does not replace these fleet controls.

## Connect an organization

1. Prepare the VM using the deployment handoff. Load the approved images,
   including the pinned PostgreSQL base, and configure its own domain, volumes,
   credentials, and optional Rost license. The fleet CLI does not provision any
   of those.
2. Create an SSH alias in `~/.ssh/config` with the correct server and operator
   user. Verify its host key independently before adding it to known hosts.
3. Use [organizations.example.json](organizations.example.json) as the
   inventory format at `~/.config/rakazo-fleet/organizations.json`, or pass
   `--inventory /absolute/path/organizations.json` before a command. The
   inventory contains aliases, absolute deployment directories, and exact
   **existing** Compose project names. Do not change an existing project name
   just to match the sample. Keep credentials out of the inventory.

Use `"sudo": true` only if the authorized SSH operator already has
noninteractive Docker access through sudo. Docker permission is privileged
access; don't grant it to organization members just to expose status.
For an older deployment without `images.env`, explicitly set
`"images_env": false`. The CLI reads `compose.yaml` rather than automatically
applying override files. Review the target before enabling lifecycle commands.

## Daily commands

Run these from this directory (or use the full path to the executable):

```sh
./rakazo-fleet list
./rakazo-fleet check organization-a
./rakazo-fleet status --all
./rakazo-fleet status organization-a --json
./rakazo-fleet monitor --all --every 15
./rakazo-fleet stats organization-a
./rakazo-fleet logs organization-a worker --tail 100
./rakazo-fleet domain organization-a --plan
./rakazo-fleet domain organization-a
```

`check` validates Compose configuration; `status` and `monitor` report core
container state and configured Docker health checks. They do not establish
website readiness, backups, or the absence of active Rost jobs. `stats` is
a CPU/RAM snapshot of the Compose services, not bot computers or disk quotas.
Logs are shown only on request and aren't stored by the CLI. They can still
contain sensitive application data. `status` returns 1 if any selected
organization needs attention or cannot be reached.

Set an optional `domain` and `web_port` per organization. `domain --plan` prints
the intended Caddy route; `domain` checks local DNS and HTTPS without
credentials. Neither command writes DNS records, reloads Caddy, or proves
that a proxy serves the correct organization's database.

Set `ssh_user` and an absolute `identity_file` to use a key without adding
another SSH alias. The inventory stores a key path, not key contents.

## Lifecycle

Enable `"allow_changes": true` **only** for the intended organization. Each
write command names and confirms one target; there is no fleet-wide write.

```sh
./rakazo-fleet create organization-a --confirm organization-a
./rakazo-fleet start organization-a --confirm organization-a
./rakazo-fleet stop organization-a --confirm organization-a --maintenance-window
./rakazo-fleet delete organization-a --confirm organization-a --maintenance-window
```

Create prepares missing core containers without replacing existing ones or
pulling images. Start starts the existing containers. For stop/delete, first
block new requests, drain running work, and stop the bot computers through
Rakazo. Use a dedicated VM. The CLI checks for running, paused, restarting or
pending bot containers (including legacy names) immediately before acting.
That check is not an admission lock; the operator must keep new work blocked.

Delete removes only stopped core containers. It does not unregister the
organization, delete the VM, remove volumes, touch bot containers, or erase
workspaces, checkpoints, licenses or secret files. Any data left in a core
container's writable layer is not a backup. After a timeout, check status
before retrying. There is no automatic retry.

## Next Functions

| Priority | Function | What it should guarantee |
| --- | --- | --- |
| 1 | `backup`, `restore-check` | Capture PostgreSQL and workspace data as a matched set, encrypt per organization, and prove restore on an isolated VM. |
| 1 | `drain`, `resume` | Gate new turns, schedules, and solver launches; inspect owned work and fail closed when work state is unknown. |
| 1 | `upgrade plan`, `upgrade apply`, `rollback` | Pin image digests, show migration and active-job checks, update one organization, and verify it before continuing. Rollback must be compatible with the database or use a tested restore. |
| 2 | `health`, `usage`, `alerts` | Check HTTP readiness, durable queue age, bot/solver CPU and RAM, data-disk headroom, and backup age. Send metrics and status, not raw client logs. |
| 2 | `audit` | Record operator, organization, action, release, time, and outcome without logging secrets or client documents. |
| 3 | `onboard`, `offboard` | Guide setup, credential rotation, retention and export. Keep permanent client-data deletion out of normal container operations. |

Don't automate upgrades or restarts until the drain and restore checks exist.
