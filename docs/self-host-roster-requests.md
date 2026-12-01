# Roster request intake

Roster requests are a manager-only workspace feature. Doctors do not join the
Rakazo workspace or receive bot access. The manager adds a roster of stable
doctor codes, names and permitted work addresses, and sets a monthly cutoff in
Hong Kong time. Previous name-only submissions are retained as unverified
history; they cannot be approved or exported through this flow.

## Resend

Configure the following on the API service only after the organization approves
outbound use of its work addresses through Resend:

```dotenv
CALL_REQUEST_RESEND_FROM=roster@notify.example.org
CALL_REQUEST_RESEND_API_KEY=
```

Set both values or leave both unset. Use an address on a [verified Resend
domain](https://resend.com/docs/add-a-domain) and a
domain-restricted sending-only key. Disable click and open tracking on the
sending domain because links contain private enrollment tokens. Do not use the
provider's test sender for a staff batch. Configure a public HTTPS
`WEB_ORIGIN`; plain HTTP is usable only for a loopback preview. Delivery uses
outbound HTTPS, not port 25, a hospital mailbox, or a Microsoft account. Email
contains the link and deadline only; request content stays in Rakazo.

The manager previews eligible doctors and confirms the batch. There are up to
100 separate messages per batch, with no shared To or Cc list. Check the
[provider's daily quota](https://resend.com/pricing) before sending another
batch. A Resend acceptance is not an inbox delivery confirmation. A failed or
uncertain send can be retried from its original batch before both the cutoff and
the idempotency deadline; retries preserve the same recipients and messages.

## Doctor Access

An invitation lasts up to seven days. Monthly submission links last up to 30
days. Both stop at the configured cutoff. A new doctor creates a portal-only
username and password using the private link; opening it never consumes it.
The same browser remembers the doctor using a revocable HttpOnly session for
30 days. There is no device fingerprint. A different browser needs the
username and password. Managers can deactivate an account to revoke sessions
and old links without erasing requests. Automatic password recovery is not
part of this feature.

Doctors can read only their own requests and withdraw pending ones before the
cutoff. They can add several rows and submit them together. If any row is
invalid or a batch exceeds the five-active-request limit, no rows are saved.
Each row can include a plain-text comment of up to 500 characters. Only the
submitting doctor and authorized managers can read it. Comments are not sent
to Resend, the bot integration or the Rost export.
Leave ranges must be within one roster month. The manager reviews and
decides on each submission, sees overlapping conflicts, and copies only
approved rows. Approval here is approval of an input request; it does not set
Rost's constraint hardness or start a solve.

Declining a request records the decision and attempts a generic notification
email to the doctor's registered address. It links to the signed-in portal and
does not include the request date, category or comment. If not confirmed,
the manager can use **Retry email** within 23 hours of the first attempt.
Retries keep the same provider key and message. A recorded decline does not
depend on email success, and a later approval cancels any outstanding retry.

The manager's monthly calendar shows request types and names on each date, including
each day of a leave range. Doctors see colors for their own requests and anonymous
daily totals of pending and approved on-call requests. Other doctors' names,
request details and identities are not included in those totals.
Pending requests have a colored ring with a center dot. Doctors can hover or
focus a date for a preview, or select it to keep their own list visible. Managers
can read comments and approve or decline pending requests in the selected day's
list. Declining from the calendar uses the same doctor email notification and
retry controls as the submission list.
The calendar arrows let managers browse months and let doctors switch between
their open, invited months.

## Connect A Manager Bot

In **Roster requests > Bot integration**, create a workspace bearer key. In
Rakazo **Integrations > Add > OpenAPI**, use the displayed spec URL and select
**Bearer token**. Grant it to the manager bot in the intended workspace only.
Store the key in the integration settings, not in chat; it can be revoked or
rotated from the manager page. The issuer must still be a manager when a tool
is called. The bot's model provider must already be authorized to see that
workspace's request data before enabling review tools.

Example requests:

- "Prepare new-doctor invitation emails for December 2026."
- "Prepare the January 2027 monthly links for all eligible doctors."
- "Review December 2026 submissions and show me conflicting requests."
- "Read the approved December 2026 requests."

The bot returns a link to the manager's recipient review, not the private doctor
links. The manager opens it and confirms the send in Rakazo. The same controls
work from the manager page without a bot. The integration never edits requests
or approvals and cannot send arbitrary email.
