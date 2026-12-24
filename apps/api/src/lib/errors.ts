import { HTTPException } from "hono/http-exception";

/** An error the screens can recognise and translate by its code. */
export class CodedError extends HTTPException {
  constructor(status: 400 | 401 | 402 | 403 | 404 | 409 | 422 | 423 | 503, readonly code: string, message: string) {
    super(status, { message });
  }
}
