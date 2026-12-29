// OpenInbox Worker entry points: the API (fetch), inbound mail from Email Routing (email), and
// background jobs (scheduled).
import type { Env } from './env';
import { app } from './app';
import { handleEmail } from './services/inbound';
import { handleScheduled } from './cron';
import { logError } from './lib/log';
import { ensureMigrated } from './db/migrate';

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname === '/.well-known/jmap' || url.pathname === '/.well-known/jmap/') {
      if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') {
        return new Response(
          JSON.stringify({ type: 'about:blank', status: 405, detail: 'Method not allowed.' }),
          {
            status: 405,
            headers: {
              'Content-Type': 'application/problem+json',
              Allow: 'GET, HEAD, OPTIONS',
            },
          },
        );
      }
      url.pathname = '/api/jmap/session';
      return app.fetch(new Request(url.toString(), request), env, ctx);
    }
    return app.fetch(request, env, ctx);
  },

  async email(message, env, ctx) {
    try {
      await ensureMigrated(env.DB);
      await handleEmail(message, env, ctx);
    } catch (e) {
      // Rethrowing makes Email Routing answer with a temporary failure, so the sending server
      // retries later instead of the message being lost.
      logError('inbound.failed', e, { to: message.to, size: message.rawSize });
      throw e;
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(ensureMigrated(env.DB).then(() => handleScheduled(controller, env)));
  },
} satisfies ExportedHandler<Env>;
