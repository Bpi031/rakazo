# Model-free roster actions

For an eligible Roster Bot in owner review mode, approving, rejecting and running
are card actions, not prompts. The model can recommend minutes when preparing
the review. An explicit time request takes priority for the new review. For
reruns, the card can reuse a saved preference. Otherwise it uses the proposed
limit, previous limit, measured runtime with 25% headroom, or 10 minutes when
there is no history. Suggestions are bounded by the configured maximum; they
are not permission to run. A new or changed policy still needs approval.

The API records approval and queues the owned run in one transaction. The
worker uses a completion watch and independently validates the candidate.
Only verified scripts may render drafts, and each saved file needs separate
readback evidence. A failure is not a request for another solve or AI turn.
Ask the assistant separately for diagnosis or new export logic.

## Installation gate

Use the existing qualified host registration or provision the same read-only
installation on the Linux API and worker. The app does not provide a general
shell runner. Do not mount a partial installation: invalid assets fail startup.
With no qualified host the review remains available without automatic launch.

- Directory: `/opt/rakazo/roster-hosts`. Use root-owned directories and files,
  not writable by group, others or agent processes. No symlinks.
- `manifest.json`: strict `rakazo/installed-roster-hosts/v1` object with
  `runnerSha256` and a nonempty `hosts` array. Each entry specifies
  `owner` (spaceId, userId, botId), computerId, launcherSha256, engineSha256,
  admission (enabled or drain), and draftProfiles. See
  [installation schema](../../../packages/adapters/src/policy/installed-roster-hosts.ts).
- Each [ordinary_native profile](../../../packages/adapters/src/policy/roster-native-draft.ts)
  pins one reviewDigest, verifierSha256, and independent decoders. Include
  verified renderers for all draft kinds for automatic file generation.
  Changing the policy requires a matching profile, not reuse of a previous digest.
- `execute-owned`: separately qualified executable for the isolated computer.
  Read one JSON object from stdin (schema `rakazo/owned-execution/v1`,
  computerId, operationId, command). Enforce ownership, operation identity
  and the installed execution boundary. Return only the expected JSON receipt
  on stdout (at most 8192 bytes) and exit zero on success. Never substitute
  a bot shell or a workspace script for this runner.

Drain pending launches before upgrading the API and worker together. A change
to the review helper can invalidate a prior review. Recheck the exact inputs
and obtain fresh approval when required. Verify a synthetic run, duplicate
watch delivery and a failed validation before enabling a tenant.
