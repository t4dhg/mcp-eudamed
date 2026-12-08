import { ZodError } from 'zod';
export const devicePortalUrl = 'https://ec.europa.eu/tools/eudamed/#/screen/search-device';
export interface HttpDetails {
  sourceUrl: string;
  retrievedAt: string;
  responseBody: string;
  bodyTruncated: boolean;
  bodyReadFailed: boolean;
}
export class EudamedError extends Error {
  constructor(
    public readonly code:
      | 'CANCELLED'
      | 'DEADLINE'
      | 'HTTP'
      | 'NETWORK'
      | 'TIMEOUT'
      | 'SCHEMA'
      | 'SIZE'
      | 'JSON'
      | 'DATASET'
      | 'DISK',
    message: string,
    public readonly status?: number,
    public readonly retryable = false,
    public readonly details?: HttpDetails,
  ) {
    super(message);
    this.name = 'EudamedError';
  }
}
export function errorMessage(error: unknown): string {
  if (error instanceof EudamedError) return error.message;
  // Validation messages come from this server's own schemas, so they are safe and actionable.
  if (error instanceof ZodError)
    return `Invalid input: ${error.issues
      .map((issue) => `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}`)
      .join('; ')}`;
  return 'Invalid input or unexpected integration error; check parameters and server configuration.';
}
