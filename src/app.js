import Fastify from 'fastify';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUI from '@fastify/swagger-ui';
import { openStore } from './store.js';
import { registerEvaluation, requireUser } from './actors.js';
import { registerOrders } from './orders.js';
import { registerPayments } from './payments.js';
import { registerRiders } from './riders.js';
import { startDispatcher } from './dispatch.js';
import { createOrderTools } from './order-tools.js';
import { registerTracking } from './tracking.js';
import { registerSupport } from './support.js';

export async function buildApp(env = process.env) {
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32 || !env.WEBHOOK_SECRET ||
      env.JWT_SECRET === env.WEBHOOK_SECRET) {
    throw new Error('Set a JWT_SECRET of at least 32 characters and a separate WEBHOOK_SECRET.');
  }

  const app = Fastify({
    bodyLimit: 65536,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } }
  });
  const path = env.DATABASE_PATH || 'tomato.sqlite';
  const db = openStore(path);
  app.decorate('db', db);
  let worker;
  app.addHook('onClose', async () => {
    if (worker) {
      const stopped = once(worker, 'exit');
      worker.postMessage('stop');
      await stopped;
    }
    db.close();
  });
  app.addHook('onListen', async () => {
    // In-memory databases are private to a connection.
    if (path === ':memory:') {
      app.server.once('close', startDispatcher(db));
      return;
    }
    worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: path });
  });

  // Keep validation and application errors in the same envelope.
  app.setErrorHandler((error, request, reply) => {
    const status = error.statusCode || 500;
    if (status >= 500) {
      console.error(error);
      return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Internal server error.' } });
    }
    const code = error.validation ? 'VALIDATION' : error.code || 'INVALID_REQUEST';
    reply.code(status).send({ error: { code, message: error.message } });
  });
  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found.' } });
  });

  await app.register(jwt, { secret: env.JWT_SECRET, verify: { algorithms: ['HS256'] } });
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live', version: '0.3.0' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } }
    }
  });
  await app.register(swaggerUI, { routePrefix: '/docs' });

  if (env.ENABLE_EVAL === 'true') registerEvaluation(app);
  const authenticate = requireUser(app);
  const tools = createOrderTools(db);
  registerTracking(app, authenticate, tools);
  registerSupport(app, authenticate, tools);
  registerOrders(app, authenticate);
  registerRiders(app, authenticate);
  registerPayments(app, env.WEBHOOK_SECRET);
  return app;
}
