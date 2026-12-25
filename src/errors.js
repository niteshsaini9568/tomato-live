// Every error leaves the API as: { "error": { "code", "message", "details"? } }
export class AppError extends Error {
  constructor(statusCode, code, message, details) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function errorHandler(err, req, reply) {
  if (err.validation) {
    return reply.code(400).send({
      error: { code: 'VALIDATION_ERROR', message: err.message, details: err.validation },
    });
  }
  const status = err.statusCode && err.statusCode < 600 ? err.statusCode : 500;
  if (status >= 500) req.log.error(err);
  reply.code(status).send({
    error: {
      code: err instanceof AppError ? err.code : status === 429 ? 'RATE_LIMITED' : status >= 500 ? 'INTERNAL' : err.code || 'BAD_REQUEST',
      message: status >= 500 ? 'Internal server error' : err.message,
      ...(err.details ? { details: err.details } : {}),
    },
  });
}
