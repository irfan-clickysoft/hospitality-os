import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.js';
import { loadConfig } from './config.js';
import { trustProxy } from './proxy.js';

const config = loadConfig();
const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ trustProxy: trustProxy() }));   // whose X-Forwarded-For to believe
if (config.role === 'worker') {
  // a worker serves nobody: only the addresses that say whether it is well
  const open = new Set(['/healthz', '/readyz', '/metrics']);
  app.getHttpAdapter().getInstance().addHook('onRequest', async (req, reply) => { if (!open.has(req.url.split('?')[0]!)) return reply.code(404).send({ code: 'NOT_FOUND', detail: 'This server runs background jobs only' }); });
}
app.enableShutdownHooks();
await app.listen(config.port, '0.0.0.0');
