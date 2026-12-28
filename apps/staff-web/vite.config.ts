import { defineConfig } from 'vitest/config';
import type { Connect, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

/** The booking page lives at real addresses, /book/<business>/<branch> and /book/<business>: the dev and preview servers answer them with book.html (in production the API does, with what a shared link shows written in). */
const BOOK_PAGE = /^\/book\/[^/.]+(\/[^/.]+)?\/?(\?.*)?$/;           // and /book/stop-offers, where the link in a booking email leads
const bookPage: Connect.NextHandleFunction = (req, _res, next) => { if (req.url && BOOK_PAGE.test(req.url)) req.url = '/book.html'; next(); };
const bookPages = (): Plugin => ({
  name: 'book-pages',
  configureServer: (s) => { s.middlewares.use(bookPage); },
  configurePreviewServer: (s) => { s.middlewares.use(bookPage); },
});

// In development the app and the API share one origin through this proxy, so the session cookie, CSRF token and Origin check behave exactly as in production.
export default defineConfig({
  plugins: [react(), bookPages()],
  server: { proxy: { '/v1': { target: process.env.API_URL ?? 'http://localhost:3000', changeOrigin: false }, '/.well-known/oauth': { target: process.env.API_URL ?? 'http://localhost:3000', changeOrigin: false } } },
  // two pages: the staff app (with the guest's own booking page) and the public booking page, each with only its own code
  build: { rollupOptions: { input: { main: fileURLToPath(new URL('index.html', import.meta.url)), book: fileURLToPath(new URL('book.html', import.meta.url)) } } },
  test: { environment: 'node', include: ['src/**/*.test.ts', 'src/**/*.test.tsx'] },
});
