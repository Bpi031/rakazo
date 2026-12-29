export class CallRequestError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409 | 429,
    message: string,
    public readonly retryAfterSeconds?: number,
    public readonly code?: string,
  ) {
    super(message);
  }
}
