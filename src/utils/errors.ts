export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const Errors = {
  badRequest: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(400, code, message, details),
  unauthorized: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(401, code, message, details),
  forbidden: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(403, code, message, details),
  notFound: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(404, code, message, details),
  conflict: (code: string, message: string, details?: Record<string, unknown>) =>
    new AppError(409, code, message, details),
  tooManyRequests: (message: string, details?: Record<string, unknown>) =>
    new AppError(429, 'RATE_LIMITED', message, details),
  internal: (message = 'Internal server error') =>
    new AppError(500, 'INTERNAL_ERROR', message),
};

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    request_id: string;
  };
}

export function formatErrorEnvelope(
  code: string,
  message: string,
  requestId: string,
  details?: Record<string, unknown>
): ErrorEnvelope {
  return {
    error: {
      code,
      message,
      ...(details && Object.keys(details).length > 0 ? { details } : {}),
      request_id: requestId,
    },
  };
}
