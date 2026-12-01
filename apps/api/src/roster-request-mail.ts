export interface RosterMailMessage {
  from: string;
  to: string[];
  subject: string;
  text: string;
}

export interface RosterRequestMail {
  sender: string;
  send(batchId: string, messages: RosterMailMessage[]): Promise<void>;
}

export function rosterRequestMail(
  env: { key?: string; sender?: string },
  fetcher: typeof fetch = fetch,
): RosterRequestMail | undefined {
  const { key, sender } = env;
  if (!key && !sender) return undefined;
  if (!key || !sender || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u.test(sender))
    throw new Error("Configure both CALL_REQUEST_RESEND_API_KEY and CALL_REQUEST_RESEND_FROM");
  return {
    sender,
    async send(batchId, messages) {
      try {
        const response = await fetcher("https://api.resend.com/emails/batch", {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
            "idempotency-key": `rakazo/roster-requests/${batchId}`,
            "x-batch-validation": "strict",
          },
          body: JSON.stringify(messages),
        });
        if (!response.ok) {
          await response.body?.cancel();
        } else {
          const result = (await response.json()) as { data?: { id?: string }[] };
          if (result.data?.length === messages.length && result.data.every(({ id }) => id)) return;
        }
      } catch {
        // Provider error bodies may contain addresses or links. Do not expose them.
      }
      throw new Error("The email provider did not confirm the batch");
    },
  };
}
