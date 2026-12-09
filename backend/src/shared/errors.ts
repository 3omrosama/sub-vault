export interface ErrorDetail {
  field?: string;
  reason: string;
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: ErrorDetail[];
  public readonly isOperational: boolean;

  constructor(options: {
    statusCode: number;
    code: string;
    message: string;
    details?: ErrorDetail[];
    isOperational?: boolean;
  }) {
    super(options.message);
    this.name = 'AppError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.details = options.details;
    this.isOperational = options.isOperational ?? true;
    Error.captureStackTrace?.(this, this.constructor);
  }
}

export function badRequest(code: string, message: string, details?: ErrorDetail[]): AppError {
  return new AppError({ statusCode: 400, code, message, details });
}

export function unauthorized(message = 'Authentication required.'): AppError {
  return new AppError({ statusCode: 401, code: 'UNAUTHORIZED', message });
}

export function forbidden(message = 'Insufficient workspace permissions.'): AppError {
  return new AppError({ statusCode: 403, code: 'FORBIDDEN', message });
}

export function notFound(code = 'NOT_FOUND', message = 'Resource not found.'): AppError {
  return new AppError({ statusCode: 404, code, message });
}

export function conflict(code: string, message: string, details?: ErrorDetail[]): AppError {
  return new AppError({ statusCode: 409, code, message, details });
}
