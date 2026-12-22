import {
  ArgumentsHost,
  CallHandler,
  Catch,
  ExceptionFilter,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, map } from 'rxjs';
import { ZodError, ZodTypeAny, z } from 'zod';
import { maskPii, uuid } from './util';

export class AppError extends HttpException {
  constructor(status: number, message: string, public errors: any[] = [], public code?: string) {
    super({ message, errors, code }, status);
  }
}
export const badRequest = (message: string, errors: any[] = []) => new AppError(400, message, errors, 'bad_request');
export const unauthorized = (message = 'Authentication required') => new AppError(401, message, [], 'unauthorized');
export const forbidden = (message = 'You do not have permission to perform this action') => new AppError(403, message, [], 'forbidden');
export const notFound = (what = 'Record') => new AppError(404, `${what} not found`, [], 'not_found');
export const conflict = (message: string, errors: any[] = []) => new AppError(409, message, errors, 'conflict');
export const unprocessable = (message: string, errors: any[] = []) => new AppError(422, message, errors, 'validation_failed');

/** Validate input server-side with zod. Client-side validation is for usability only. */
export function parse<S extends ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) throw zodToError(r.error);
  return r.data;
}
export function zodToError(e: ZodError) {
  return unprocessable(
    'Validation failed',
    e.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
  );
}

/** Adds request_id to each request and response header. */
export function requestIdMiddleware(req: any, res: any, next: () => void) {
  const incoming = req.headers['x-request-id'];
  req.requestId = typeof incoming === 'string' && /^[\w-]{8,64}$/.test(incoming) ? incoming : uuid();
  res.setHeader('X-Request-Id', req.requestId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}

/** Consistent JSON envelope: { success, data, message, errors, request_id } */
@Injectable()
export class EnvelopeInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<any> {
    const req = ctx.switchToHttp().getRequest();
    const res = ctx.switchToHttp().getResponse();
    return next.handle().pipe(
      map((data) => {
        if (res.locals?.raw) return data; // file downloads / CSV
        return { success: true, data: data ?? null, message: null, errors: [], request_id: req.requestId };
      }),
    );
  }
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: any, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse();
    const req = ctx.getRequest();
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'Internal server error';
    let errors: any[] = [];
    let code: string | undefined = 'internal_error';
    if (exception instanceof ZodError) {
      const e = zodToError(exception);
      status = 422;
      message = e.message;
      errors = e.errors;
      code = 'validation_failed';
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body: any = exception.getResponse();
      message = typeof body === 'string' ? body : body?.message ?? exception.message;
      if (Array.isArray(message)) {
        errors = (message as any[]).map((m) => ({ message: m }));
        message = 'Validation failed';
      }
      errors = body?.errors ?? errors;
      code = body?.code ?? (status === 404 ? 'not_found' : undefined);
    } else if (exception?.code === '23505') {
      status = 409;
      message = 'A record with the same unique value already exists';
      code = 'unique_violation';
    } else if (exception?.code === '23503') {
      status = 422;
      message = 'Referenced record does not exist';
      code = 'foreign_key_violation';
    } else if (exception?.code === '22P02' || exception?.code === '22007' || exception?.code === '22008') {
      // Malformed uuid / date in a path or query parameter: the client's input, not a server fault
      status = 400;
      message = 'Invalid identifier or date format';
      code = 'invalid_input';
    }
    if (status >= 500) {
      // Structured log; personal data masked
      console.error(
        JSON.stringify({
          level: 'error',
          request_id: req?.requestId,
          path: req?.url,
          error: maskPii(String(exception?.stack ?? exception)),
        }),
      );
    }
    res.status(status).json({ success: false, data: null, message, errors, code, request_id: req?.requestId });
  }
}

export interface Page<T> {
  items: T[];
  page: number;
  page_size: number;
  total: number;
}
export function pageParams(q: any, maxSize = 200) {
  const page = Math.max(1, parseInt(q?.page ?? '1', 10) || 1);
  const pageSize = Math.min(maxSize, Math.max(1, parseInt(q?.page_size ?? '25', 10) || 25));
  return { page, pageSize, offset: (page - 1) * pageSize };
}
