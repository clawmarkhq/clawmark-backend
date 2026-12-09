/** An error the API turns into a response with this status and message. */
export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
