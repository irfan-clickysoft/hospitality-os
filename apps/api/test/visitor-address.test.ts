import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { visitorAddress } from '../src/booking-page/visitor.js';
import { trustProxy } from '../src/proxy.js';

// The booking page, step 8 (docs/booking-page.md): the booking page's limits count each visitor by their own address. The server believes the
// address the web server in front gives only when it comes from a private network, where the web server is; and an IPv6 visitor is one /64.
describe("each visitor's own address", () => {
  const server = async () => {
    const f = Fastify({ trustProxy: trustProxy() });
    f.get('/ip', async (req) => ({ ip: req.ip }));
    await f.ready(); return f;
  };
  const ipOf = async (f: Awaited<ReturnType<typeof server>>, from: string, forwarded?: string) =>
    (await f.inject({ method: 'GET', url: '/ip', remoteAddress: from, headers: forwarded ? { 'x-forwarded-for': forwarded } : {} })).json().ip as string;

  it('is believed from the web server on a private network, and never from a visitor who writes it themselves', async () => {
    const f = await server();
    expect(await ipOf(f, '172.18.0.4', '198.51.100.7')).toBe('198.51.100.7');               // the web server's container passes it on
    expect(await ipOf(f, '127.0.0.1', '198.51.100.7')).toBe('198.51.100.7');                // or a proxy on the same machine
    expect(await ipOf(f, '203.0.113.9', '198.51.100.7')).toBe('203.0.113.9');               // someone reaching the server directly cannot choose it
    expect(await ipOf(f, '172.18.0.4', '1.1.1.1, 198.51.100.7')).toBe('198.51.100.7');      // what a visitor wrote in front is not taken for theirs
    expect(await ipOf(f, '172.18.0.4')).toBe('172.18.0.4');
    await f.close();
  });

  it('counts an IPv6 visitor by their /64, and an IPv4 address written as IPv6 as the IPv4 address', () => {
    expect(visitorAddress('203.0.113.5')).toBe('203.0.113.5');
    expect(visitorAddress('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(visitorAddress('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(visitorAddress('2001:DB8:1:2::9')).toBe('2001:db8:1:2::/64');                    // the same home, another address
    expect(visitorAddress('2001:db8:0001:0003::9')).toBe('2001:db8:1:3::/64');              // a neighbour
    expect(visitorAddress('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(visitorAddress('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(visitorAddress('64:ff9b::192.0.2.33')).toBe('64:ff9b:0:0::/64');
    expect(visitorAddress(undefined)).toBe('-');
  });
});
