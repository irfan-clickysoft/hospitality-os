import type { FastifyReply } from 'fastify';

/**
 * What a guest's phone installs from a guest page: "Install app" in Chrome, "Add to Home Screen" on an iPhone. Guest pages are on the
 * staff app's own site, and the staff app's manifest opens the staff sign-in. These manifests open the guest's own page instead,
 * under the hotel's name. Each has an id of its own, so a guest's icon is never taken for the staff app, or one booking's for another's.
 * Hash addresses (the app's routes) are kept in start_url. A manifest id ignores the part after '#', so ids are plain paths.
 */
export interface GuestInstall { id: string; startUrl: string; name: string; shortName: string; description: string }

export function guestManifest(g: GuestInstall) {
  return {
    id: g.id, name: g.name, short_name: g.shortName, description: g.description,
    start_url: g.startUrl, scope: '/', display: 'standalone', background_color: '#f3f5f8', theme_color: '#ffffff',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ],
  };
}

/** A booking's manifest carries its link, so it is never stored or passed on, like the booking page itself. */
export function sendManifest(reply: FastifyReply, g: GuestInstall) {
  return reply.header('content-type', 'application/manifest+json; charset=utf-8').header('Cache-Control', 'no-store')
    .header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex')
    .send(JSON.stringify(guestManifest(g)));
}
