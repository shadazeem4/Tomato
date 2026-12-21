import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUI from '@fastify/swagger-ui';
import { openStore } from './store.js';
import { registerEvaluation, requireUser } from './actors.js';
import { registerOrders } from './orders.js';
import { registerPayments } from './payments.js';

export async function buildApp(env = process.env) {
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 32 || !env.WEBHOOK_SECRET ||
      env.JWT_SECRET === env.WEBHOOK_SECRET) {
    throw new Error('Set a JWT_SECRET of at least 32 characters and a separate WEBHOOK_SECRET.');
  }

  const app = Fastify({
    bodyLimit: 65536,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } }
  });
  const db = openStore(env.DATABASE_PATH || 'tomato.sqlite');
  app.decorate('db', db);
  app.addHook('onClose', async () => db.close());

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
      info: { title: 'Tomato Live', version: '0.1.0' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } }
    }
  });
  await app.register(swaggerUI, { routePrefix: '/docs' });

  if (env.ENABLE_EVAL === 'true') registerEvaluation(app);
  registerOrders(app, requireUser(app));
  registerPayments(app, env.WEBHOOK_SECRET);
  return app;
}
