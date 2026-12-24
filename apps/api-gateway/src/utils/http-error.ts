/**
 * Gusto API Gateway — An answer to give the user, thrown from anywhere
 *
 * Useful inside a transaction: throwing also rolls the transaction back. The
 * global error handler turns it into `{ success: false, message }`.
 */
export class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}
