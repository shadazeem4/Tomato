import { buildApp } from './app.js';

const app = await buildApp();
const address = await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT || 3000) });
console.log('Tomato Live listening at', address);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => app.close());
}
