/** Throw this from anywhere; the error handler turns it into a clean JSON response. */
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (code = 'BAD_REQUEST', msg, details) => new AppError(400, code, msg, details);
export const unauthorized = (msg = 'Sign in required') => new AppError(401, 'UNAUTHENTICATED', msg);
export const forbidden = (msg = 'You do not have permission to do this') => new AppError(403, 'FORBIDDEN', msg);
export const notFound = (msg = 'Not found') => new AppError(404, 'NOT_FOUND', msg);
export const conflict = (code = 'CONFLICT', msg, details) => new AppError(409, code, msg, details);
