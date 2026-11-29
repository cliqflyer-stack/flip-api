/** A failure with a stable code and a message that is safe to show to an admin. */
export class ExtractionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly options: { retryable?: boolean; status?: number } = {},
  ) {
    super(message);
    this.name = 'ExtractionError';
  }

  get retryable(): boolean {
    return this.options.retryable ?? false;
  }
}
