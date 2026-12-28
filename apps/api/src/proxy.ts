import { trustProxyFrom, type TrustProxy } from './config.js';

/**
 * Whose X-Forwarded-For the server believes: only the web server in front (deploy/Caddyfile), which sends the one address it worked out for the
 * visitor. Per-visitor limits hang on it, so a visitor reaching the server any other way must not choose their own. TRUST_PROXY: Fastify's
 * trustProxy as a list of addresses, ranges, or the names loopback, linklocal and uniquelocal (the private networks, where the web server's
 * container is). See docs/hosting.md, "Each visitor's own address".
 */
export const trustProxy = (): TrustProxy => trustProxyFrom(process.env.TRUST_PROXY);   // unset: the private networks (config.ts, PRIVATE_PROXIES)
