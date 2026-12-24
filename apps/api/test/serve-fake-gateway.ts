// For the browser tests of online deposits (apps/staff-web/e2e/onlinedeposit.mjs and depositrule.mjs), and for showing the screens without PayFast: the real API, with a made-up payment company in PayFast's place.
// It lives with the tests on purpose: nothing in the product can switch it on.
//   cd apps/api && PUBLIC_BASE_URL=http://localhost:3001 npx tsx --env-file=../../.env test/serve-fake-gateway.ts
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from '../src/app.module.js';
import { loadConfig } from '../src/config.js';
import { PAYMENT_PROVIDERS, type PaymentProviders } from '../src/online-payments/provider.js';
import { OnlinePaymentScheduler } from '../src/online-payments/scheduler.js';
import { FakeGateway } from './fake-gateway.js';

if (process.env.NODE_ENV === 'production') throw new Error('This server takes pretend payments: never for a real business');
const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ trustProxy: true }));
app.get<PaymentProviders>(PAYMENT_PROVIDERS).PAYFAST = new FakeGateway();
// a browser test does not wait five minutes for the background job
app.getHttpAdapter().getInstance().post('/v1/test/online-payments-round', async () => app.get(OnlinePaymentScheduler).round());
// PayFast's sandbox cannot be asked what became of a payment ("no"), and any company can fail to answer ("down"): the screens for both
app.getHttpAdapter().getInstance().post<{ Params: { can: string } }>('/v1/test/online-payments-can-ask/:can', async (req) => { const g = app.get<PaymentProviders>(PAYMENT_PROVIDERS).PAYFAST; if (req.params.can === 'no') g.fetchStatus = undefined; else delete g.fetchStatus; Object.assign(g, { down: req.params.can === 'down' }); return { ok: true }; });
// PayFast takes no payment without an email address and a phone number: "email", "phone", "email,phone", or "none"
app.getHttpAdapter().getInstance().post<{ Params: { what: string } }>('/v1/test/online-payments-needs/:what', async (req) => { Object.assign(app.get<PaymentProviders>(PAYMENT_PROVIDERS).PAYFAST, { needs: req.params.what === 'none' ? undefined : req.params.what.split(',') }); return { ok: true }; });
app.enableShutdownHooks();
await app.listen(loadConfig().port, '0.0.0.0');
