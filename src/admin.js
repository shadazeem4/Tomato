import { randomUUID } from 'node:crypto';
import { buildApp } from './app.js';

// Only an operator with database and signing-key access can mint admin tokens.
const app = await buildApp();
try {
  const sub = randomUUID();
  const token = app.jwt.sign({ sub, role: 'admin' }, { expiresIn: '1h' });
  app.db.prepare("INSERT INTO actors(id, role) VALUES (?, 'admin')").run(sub);
  console.log(token);
} finally {
  await app.close();
}
