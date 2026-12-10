# Rakazo release pipeline

Build once, qualify once, promote by digest. The pipeline never builds Rost from
source and never auto-deploys on a push, tag, or successful release build.

## Package and build

1. Supply the reviewed Linux x86-64 `.tar.gz` and its SHA-256 from the package
   producer through an independent channel. The current supported layout is the
   root-level Rost tool and `skills/rost` bundle with
   `rost/private-development-release/v1` provenance. A composition-preview
   archive is a different format and uses the legacy builder, not this pipeline.
2. Decide whether private redistribution of the package and any embedded
   components is authorized. Do not put the package, private output, policies,
   API keys, or license files in Git, Actions artifacts, or shared build caches.
   Bundles marked as unavailable for GitHub upload cannot be published to GHCR.
3. Use Python 3.12+, OpenSSL 3, Git, and an isolated Linux AMD64 Docker/BuildKit
   builder with no fleet access. Check out a reviewed commit of this repository.
   Provide a separate local Rost tooling checkout with the package's recorded
   source commit. Only `rost-io` and the office skills are exported from that
   commit. A missing commit stops the build; the checkout's working files are not used.
   Keep any Docker registry credentials and signing keys on that builder only.

```sh
python3 -B scripts/deployment/azure/release_build.py \
  --rakazo /build/rakazo --rakazo-commit "$REVIEWED_RAKAZO_SHA" --rost-tooling /build/rost \
  --package /inbox/rost-linux-amd64.tar.gz --sha256 "$SUPPLIER_SHA256" \
  --docker-context isolated-builder --out /results/verified-run
```

This builds the reviewed Rakazo app (web, API and worker), supervisor, gateway,
member and manager images. The member image keeps office tools and no solver.
The manager adds the supplied package without modifying it or adding a solver
license or selecting a fallback. The build verifies released executable hashes,
the installed skill, check and CNL, one bounded synthetic `rost solve` and its
independent validation, office readback, Codex protocol lifecycle, checkpoint
and CLI adapter regressions (including Claude Code), and gateway health/denial.
The smoke uses loopback or no network; it never calls an LLM or sends client
data. A missing solver capability or a licensing error stops the build. A base
smoke does not qualify an extension profile or any client policy. The optional
server-side Claude Code executable, when enabled on a site, is installed and
pinned by that site's operator; the pipeline tests its Rakazo adapter offline.

To publish, run an authorized build with `--registry registry.example/private/rakazo`
`--signing-key /private/release-ed25519.pem --authorize-private-publish` and a
new result directory. Use an already authenticated, access-controlled private
registry with retention for both the current and previous manifests. The tool
checks the registry digest against the tested local image and writes a signed
`release.json` (plus `release.json.sig`) only after all images are qualified.
No secret or client configuration goes in the manifest.
The [Arcane pilot report](arcane/README.md) reads the signed release evidence
separately. It cannot publish, promote, roll back or access the builder.

The GitHub workflow runs offline regressions and real Docker/Compose tests
using synthetic artifacts on hosted Linux runners. The manual release job runs
only from `main` and needs the protected `rakazo-release-build` environment and
a dedicated, trusted `rakazo-release-builder` runner. Set environment variables
`ROST_RELEASE_INBOX`, `ROST_RELEASE_RESULTS`, `ROST_RELEASE_DOCKER_CONTEXT`,
`ROST_RELEASE_TOOLING_CHECKOUT`,
and, only for authorized publication, `ROST_RELEASE_REGISTRY` and
`ROST_RELEASE_SIGNING_KEY_PATH`. Place the input in the private inbox out of
band. Limit the runner group to the reviewed workflow on protected `main` and
require release approval. A runner label is not access control. If those
controls are unavailable, keep the runner unregistered and invoke the same
build CLI locally. Do not register a live deployment host as a runner or grant
this runner production credentials. Nothing in the workflow transfers a real
package or a release manifest to GitHub artifact storage.

## Target enrollment and promotion

Rehearse first in a disposable stack. Keep the target configuration and release
public key under operator control. Install the release CLI and its Python helper
modules together on the target. The config schema is:

```json
{
  "id": "staging", "project": "example-staging",
  "socket": "/run/user/1234/docker.sock", "directory": "/srv/example-staging",
  "compose_files": ["/srv/example-staging/compose.yaml", "/srv/example-staging/local.yaml"],
  "env_files": ["/srv/example-staging/.env", "/srv/example-staging/images.env"],
  "state": "/srv/example-staging/release-state",
  "public_key": "/srv/example-staging/release-ed25519.pub.pem",
  "registry": "registry.example/private/rakazo",
  "guard_hook": "/srv/example-staging/bin/release-guard",
  "health_hook": "/srv/example-staging/bin/release-health"
}
```

- Give each organization its own exact Docker socket, Compose project and state
  directory (`0700`, owned by the rollout user). Keep all existing overlays and
  their order. Once enrolled, all operator-managed Compose commands for that
  project must include `release-state/pins.json` as the last overlay when it exists.
  Do not run an independent auto-updater on these services. The initial active
  image pins must already match a qualified signed release. A legacy installation
  without such a baseline needs a separate operator-approved enrollment; do not
  claim an existing unqualified image was tested or try to adopt its mutable tag.
- Install local, trusted hooks. `release-guard <target> <scope> <release-id>` must
  fail closed. For `web` it must affirm compatibility with the running API;
  for `control` it must verify admission is already fenced and durable, and
  owned jobs/turns and queued work are drained. Hold that fence throughout apply
  or rollback; the CLI does not acquire or release admission on the site's
  behalf. Missing, running, or unknown state blocks control promotion. Do not
  install an exit-success placeholder on any real target.
- `release-health <target> <scope> <rakazo-commit>` must wait for the selected
  services, verify the expected version, and smoke stable ingress and sign-in;
  for `control`, also check API readiness, gateway and worker/queue health. Both
  hooks are target-specific and require an operator before first rollout. Image
  rollback cannot undo database migrations. Only backward-compatible migrations
  with tested rollback are allowed through this procedure. Do not use it for
  volumes, credentials, routing, database changes or bot runtime replacement.

```sh
scripts/deployment/azure/rakazo-fleet release plan --target /private/target.json \
  --scope web --current /releases/current/release.json --next /releases/next/release.json
scripts/deployment/azure/rakazo-fleet release apply --target /private/target.json \
  --scope web --current /releases/current/release.json --next /releases/next/release.json \
  --confirm "$REVIEWED_PLAN_CONFIRMATION"
```

Use a new plan with the release arguments reversed for `rollback`. For an
unverified interruption, leave admission fenced, keep `pending.json`, and
reconcile Compose pins and live containers with the signed manifests locally.
Remove the marker only after independently verifying the matching version and
health. Failed health checks roll back selected services automatically when the
guard still verifies; the receipt is saved locally. Nothing restarts, replaces,
or changes the identity of an existing agent computer. Promote a new manager or
member runtime only through a separate new-bot test and maintenance decision.
