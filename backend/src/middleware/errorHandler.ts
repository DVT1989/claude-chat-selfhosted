import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'Validation error',
      details: err.issues.map((e) => ({ path: e.path.map(String).join('.'), message: e.message })),
    });
    return;
  }

  if (err instanceof AppError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }

  // body-parser: malformed JSON or too large body carries its own 4xx status.
  const st = (err as { status?: number; statusCode?: number; type?: string } | null);
  if (st && typeof st.type === 'string' && st.type.startsWith('entity.') && (st.status ?? st.statusCode)) {
    res.status(st.status ?? st.statusCode ?? 400).json({ error: st.type === 'entity.too.large' ? 'Body too large' : 'Invalid JSON body' });
    return;
  }

  // Postgres: malformed uuid in a path or body ("invalid input syntax for type uuid") is a client error, not a crash.
  if ((err as { code?: string } | null)?.code === '22P02' && /uuid/i.test(String((err as Error).message))) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  console.error('Unhandled error:', err);
  // the error collector (never throws); 4xx and validation errors were answered above and are not collected
  const path = String(_req.originalUrl ?? _req.url ?? '').split('?')[0].replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, ':id');
  const connector = /^\/(icloud|gmail|outlook|m365|google|whatsapp|telegram|telegram-bots|messenger|devicelogin|ninjaone)\b/.test(path);
  void import('../services/appErrors').then((m) => m.reportError(connector ? 'connector' : 'backend', err,
    { where: `${_req.method} ${path}`, method: _req.method, path }, { userId: _req.user?.userId })).catch(() => undefined);
  res.status(500).json({ error: 'Internal server error' });
}
