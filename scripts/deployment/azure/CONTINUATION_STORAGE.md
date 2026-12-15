# Gateway continuations

Codex receives the existing signed inline record for most small replies. Above
64 KiB of serialized replay data, or when a Gemini tool batch contains a
thought signature, it receives a v2 reference instead. The gateway
commits the original replay data before sending any tool events. On replay it
checks the signature, current space/user/bot/model and exact upstream route,
record digest, and item ID before forwarding the original assistant message.
The reference itself grants no authority and contains no assistant content.
Gemini gets the original signatures on the original calls, with parallel
results returned in call order rather than tool completion order. This
translation applies only to the configured Gemini Chat Completions route.

Managed Responses requests replay history from the local session. The gateway
rejects provider-managed conversation, prompt, and stored-item references,
silent history truncation, and inline updates to model settings or tools.
An encrypted Responses compaction item from an upstream reply is forwarded
unchanged. This does not enable automatic compaction, add a separate compaction
endpoint, or translate Responses history to Gemini Chat or Anthropic Messages.

The database lives at `/state/continuations.sqlite3` (mode 0600) in the gateway's
private deployment volume. Treat it and its backups as confidential chat data.
Keep each deployment's volume separate. Back up the database with SQLite's
backup API or while the gateway is stopped. Back it up alongside the chat
history and checkpoints that reference it, and retain the gateway signing key
under the existing secret-management policy. Do not copy keys into backups
published outside that boundary.

References survive gateway restarts and same-scope chat and checkpoint restores.
The gateway does not evict records by age because it does not own checkpoint
lifecycle information. A full store rejects new private continuations rather than
deleting old ones. The limits are 4 MiB per record, 8 MiB for restored history,
128 MiB of stored payload per space/bot, and 512 MiB per gateway. Monitor disk
usage separately; those limits exclude SQLite and filesystem overhead. Old
inline records remain readable without the database.

Preserve the state volume and signing key when changing the gateway image.
After the new image has issued references, recover with a v2-compatible image.
Older images cannot resume histories containing v2 references. A missing record
or database is an explicit failure, not permission to discard history, retry a
model call, switch providers, or rerun a roster. Failure diagnostics report
reason codes and byte counts without recording the contents.

Guarded Responses uses a separate private-reference prefix and a pinned
session model revision. A legacy reader cannot resume that revision. This
includes text-only guarded sessions: the inference ledger records the admitted
revision in the same transaction as its reservation, before dispatch. The
record describes admission only, not a successful model turn or tool effect.
Keep the ledger and continuation store together with the chat/checkpoint
backup; rotating a receipt or reopening an old image does not erase them.

On a private, consistent SQLite ledger backup, the read-only inventory is:

```sh
python3 deploy-tools/configure_models.py --review-rollback-ledger /private/backup/inference.sqlite3
```

- `guarded_reader_required`: do not replace a guarded-capable reader with the
  legacy-only image. Stop offering new guarded sessions and retain their exact
  route while existing histories remain dependent on it.
- `history_unknown`: this backup predates the inventory. Do not infer that
  rollback is safe.
- `no_guarded_admission_recorded`: the ledger has no such marker. This is not
  authorization; independently reconcile pinned chats/checkpoints, the target
  image's reader formats, in-flight work, and a tested consistent restore.

The inventory prints only a revision count and classification. It does not
inspect messages, tools, workbooks, or a live service and cannot start a
rollback. A restore must recover the recorded route, not send old history to
the current default model.
