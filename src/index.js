// @ts-check
/**
 * Worker 入口
 *
 * fetch handler 委托给 Hono 应用（src/app.js）。
 * scheduled handler 触发定时任务执行。
 *
 */

import app from './app.js';
import { ensureMigrations } from './data/migrate.js';
import { checkExpiringSubscriptions } from './services/scheduler.js';

export default {
  /**
   * During a controlled migration, no HTTP request may reach the application.
   * One request runs the guarded migration; all requests receive only 503.
   * @param {Request} request
   * @param {{ SUBSCRIPTIONS_KV: KVNamespace, MIGRATION_MAINTENANCE?: string }} env
   * @param {ExecutionContext} ctx
   */
  async fetch(request, env, ctx) {
    if (env.MIGRATION_MAINTENANCE === '1') {
      try {
        await ensureMigrations(env);
      } catch {
        console.error('[index] Maintenance migration stopped');
      }
      return new Response('Maintenance in progress', {
        status: 503,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' }
      });
    }
    return app.fetch(request, env, ctx);
  },

  /**
   * 每小时由 Cron 触发一次。
   *
   * @param {ScheduledEvent} event
   * @param {{ SUBSCRIPTIONS_KV: KVNamespace, MIGRATION_MAINTENANCE?: string }} env
   * @param {ExecutionContext} ctx
   */
  async scheduled(event, env, ctx) {
    void ctx;
    if (env.MIGRATION_MAINTENANCE === '1') return;
    try {
      const migration = await ensureMigrations(env);
      if (migration.reason === 'locked_elsewhere') return;
    } catch {
      console.error('[index] Migration stopped; scheduled work skipped');
      return;
    }
    console.log(
      '[Workers] 定时任务触发',
      'cron:',
      event?.cron || '(unknown)',
      'UTC:',
      new Date().toISOString()
    );
    await checkExpiringSubscriptions(env);
  }
};
