import { Controller, Delete, Get, Inject, Logger, Options, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { OwnOriginCheck, Public } from '../authz/decorators.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { runWithTenant } from '../tenancy/tenant-context.js';
import { CatalogService, normalisePhone } from './catalog.service.js';
import { ConnectionsService } from './connections.service.js';
import { buildServer } from './tools.js';

const MAX_BODY = 64 * 1024;
/** The address agents are told to connect to; also what OAuth tokens are bound to. */
/** Browser pages allowed to call the server (Vapi's dashboard test panel), from MCP_ALLOWED_ORIGINS; server-to-server calls send no Origin and need none. */
const allowedOrigins = () => (process.env.MCP_ALLOWED_ORIGINS ?? '').split(',').map((x) => x.trim().replace(/\/$/, '')).filter(Boolean);
const CORS_HEADERS = { 'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS', 'Access-Control-Allow-Headers': 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate', 'Access-Control-Max-Age': '600', Vary: 'Origin' };
const corsFor = (origin: string | undefined): Record<string, string> => (origin && allowedOrigins().includes(origin) ? { 'Access-Control-Allow-Origin': origin, ...CORS_HEADERS } : {});
export const mcpUrl = () => `${(process.env.PUBLIC_BASE_URL ?? 'https://stay360.sunsetbb.com').replace(/\/$/, '')}/v1/mcp`;

/**
 * The MCP server for outside apps (the voice agent). Stateless: every POST stands alone, so it runs on any number of servers.
 * Off unless MCP_ENABLED=1. Every request needs a key or token; the answer is limited to that connection's branches and scopes.
 */
@Controller('v1/mcp')
export class McpController {
  private readonly log = new Logger('Mcp');
  private readonly limiter = new RateLimiter();
  constructor(@Inject(CatalogService) private readonly catalog: CatalogService, @Inject(ConnectionsService) private readonly connections: ConnectionsService) {}

  @Public() @OwnOriginCheck() @Post()
  async handle(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    if (process.env.MCP_ENABLED !== '1') return reply.code(404).send({ code: 'NOT_FOUND', message: 'Not found' });
    // a browser page on another site must not be able to drive this server (DNS rebinding); server-to-server callers send no Origin
    const origin = req.headers.origin;
    if (origin && !allowedOrigins().includes(origin)) return reply.code(403).send({ code: 'ORIGIN_NOT_ALLOWED', message: 'This origin may not call the server' });
    reply.headers(corsFor(origin));
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) return reply.code(413).send({ code: 'TOO_LARGE', message: 'Request too large' });
    const ip = req.ip ?? 'unknown';
    const auth = req.headers.authorization;
    const bearer = typeof auth === 'string' && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : undefined;
    if (!bearer && !this.limiter.allow(`mcp-anon:${ip}`, 30, 60_000)) return reply.code(429).send({ code: 'RATE_LIMITED', message: 'Too many requests' });
    const reach = bearer ? await this.connections.resolve(bearer) : null;
    if (!reach) {
      if (!this.limiter.allow(`mcp-bad:${ip}`, 30, 60_000)) return reply.code(429).send({ code: 'RATE_LIMITED', message: 'Too many requests' });
      return reply.code(401).header('WWW-Authenticate', `Bearer realm="stay360", resource_metadata="${mcpUrl().replace('/v1/mcp', '/.well-known/oauth-protected-resource/v1/mcp')}"`)
        .send({ code: 'UNAUTHENTICATED', message: 'A valid key or token is required' });
    }
    if (!this.limiter.allow(`mcp:${reach.connectionId}`, 120, 60_000)) return reply.code(429).header('Retry-After', '30').send({ code: 'RATE_LIMITED', message: 'Too many requests for this connection' });
    reply.hijack();
    for (const [k, v] of Object.entries(corsFor(origin))) reply.raw.setHeader(k, v);
    await runWithTenant({ tenantId: reach.tenantId, requestId: req.id, ip }, async () => {
      // the caller's number, when the voice platform passes it (Vapi: X-Customer-Number on tool calls); used only when the guest gives none
      const cid = req.headers['x-customer-number'];
      const server = buildServer(reach, this.catalog, this.connections, { callerNumber: typeof cid === 'string' && cid.length <= 25 ? normalisePhone(cid) : null });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      reply.raw.on('close', () => { void transport.close(); void server.close(); });
      try { await server.connect(transport); await transport.handleRequest(req.raw, reply.raw, req.body); }
      catch (e) {
        this.log.error(`MCP request failed: ${(e as Error).message}`);
        if (!reply.raw.headersSent) { reply.raw.statusCode = 500; reply.raw.setHeader('content-type', 'application/json'); reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null })); }
      }
    });
  }

  /** The browser's check before a cross-site call: answered only for the allowed pages. */
  @Public() @Options()
  preflight(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    if (process.env.MCP_ENABLED !== '1') return reply.code(404).send();
    const h = corsFor(req.headers.origin);
    return Object.keys(h).length ? reply.code(204).headers(h).send() : reply.code(403).send({ code: 'ORIGIN_NOT_ALLOWED', message: 'This origin may not call the server' });
  }

  /** Stateless: there is no session stream to open or close. */
  @Public() @Get()
  get(@Res() reply: FastifyReply) { return reply.code(405).header('Allow', 'POST').send({ code: 'METHOD_NOT_ALLOWED', message: 'Use POST' }); }
  @Public() @Delete()
  del(@Res() reply: FastifyReply) { return reply.code(405).header('Allow', 'POST').send({ code: 'METHOD_NOT_ALLOWED', message: 'Use POST' }); }
}
