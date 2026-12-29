import { isIPv4, isIPv6 } from 'node:net';

/**
 * The address the booking page's limits count a visitor by (docs/booking-page.md, step 8). An IPv4 address as it is. An IPv6 address by its first
 * 64 bits: a home or a phone is given a whole /64, and could otherwise take a fresh address for every try. An IPv4 address written as IPv6
 * (::ffff:1.2.3.4) is that IPv4 address. Where the address comes from is set where the server starts (TRUST_PROXY) and in deploy/Caddyfile.
 */
export function visitorAddress(ip: string | undefined): string {
  if (!ip) return '-';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (isIPv4(ip) || !isIPv6(ip.split('%')[0]!)) return ip;
  const bare = ip.split('%')[0]!.toLowerCase();
  const [l, r] = bare.includes('::') ? bare.split('::') as [string, string] : [bare, null];
  const left = l ? l.split(':') : [];
  const right = r ? r.split(':') : [];
  const size = (parts: string[]) => parts.length + (parts.at(-1)?.includes('.') ? 1 : 0);   // an IPv4 ending fills two groups
  const groups = r === null ? left : [...left, ...Array<string>(Math.max(0, 8 - size(left) - size(right))).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':')}::/64`;
}
