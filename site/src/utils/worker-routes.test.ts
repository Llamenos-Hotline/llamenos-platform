// @suite: repo
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { documentedApiPaths, findUnmounted, isMounted, mountedApi } from './worker-routes';

/**
 * A guide that names a worker path the worker does not mount sends an operator
 * to configure a callback URL that answers 404 (#3398: `/api/telephony/status`,
 * `/telephony/incoming` with no `/api`, and a `webrtc-incoming` route that never
 * existed, in every locale). The mounted set is read from the worker's own route
 * registrations (`apps/worker/app.ts` and the routers it mounts), never listed here.
 */
const REPO = join(import.meta.dir, '..', '..', '..');
const WORKER = join(REPO, 'apps', 'worker');
const CONTENT = join(import.meta.dir, '..', 'content');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const mounted = mountedApi(WORKER);

describe('the mounted set is read from the worker, not listed here', () => {
  test('telephony webhooks and the authenticated webrtc router are both mounted', () => {
    for (const route of ['/api/telephony/incoming', '/api/telephony/call-status', '/api/telephony/user-answer']) {
      expect(mounted.routes).toContain(route);
    }
    for (const route of ['/api/telephony/sip-token', '/api/telephony/sip-status']) {
      expect(mounted.routes).toContain(route);
    }
  });

  test('routes that do not exist are not mounted', () => {
    const absent = ['/api/telephony/status', '/api/telephony/webrtc-incoming', '/telephony/incoming'];
    // The provider-WebRTC token routes were removed (#3441).
    for (const route of [...absent, '/api/telephony/webrtc-token', '/api/telephony/webrtc-status']) {
      expect(mounted.routes).not.toContain(route);
    }
  });
});

describe('site content names only mounted worker paths', () => {
  const docs = walk(CONTENT)
    .filter((f) => /\.(md|mdx)$/.test(f))
    .map((f) => ({ file: relative(REPO, f), text: readFileSync(f, 'utf8') }));

  test('collects the paths (not vacuous)', () => {
    const named = docs.flatMap((d) => documentedApiPaths(d.file, d.text));
    expect(docs.length).toBeGreaterThan(100);
    expect(named.length).toBeGreaterThan(1000);
  });

  test('every /api path a guide names is mounted', () => {
    const bad = findUnmounted(docs, mounted);
    expect(bad.map((p) => `${p.file}:${p.line} ${p.path}`)).toEqual([]);
  });

  test('no path is doubled to /api/api/', () => {
    const doubled = docs.flatMap((d) => documentedApiPaths(d.file, d.text)).filter((p) => p.path.startsWith('/api/api'));
    expect(doubled.map((p) => `${p.file}:${p.line}`)).toEqual([]);
  });
});

describe('the guard fails on an unmounted path (fixture)', () => {
  const fixture = [
    { file: 'fixture/ok.md', text: 'POST `https://example.org/api/telephony/call-status`\nBase: https://example.org/api/telephony' },
    {
      file: 'fixture/bad.md',
      text: [
        'Status callback: `https://example.org/api/telephony/status` (POST)',
        'ok line',
        'Voice URL: `https://example.org/api/telephony/webrtc-incoming`',
        'Doubled: `https://example.org/api/api/telephony/incoming`',
        'Missing prefix: `https://example.org/telephony/incoming` and `/telephony/status`',
      ].join('\n'),
    },
  ];

  test('hub data lives only under /api/hubs/:hubId — the pre-hub-scoping paths are not mounted', () => {
    for (const route of ['/api/shifts', '/api/notes', '/api/calls/active', '/api/conversations', '/api/reports', '/api/bans', '/api/uploads/init', '/api/files/:id/content', '/api/audit']) {
      expect(isMounted(route, mounted)).toBe(false);
      expect(isMounted(route.replace('/api/', '/api/hubs/:hubId/'), mounted)).toBe(true);
    }
  });

  test('names file:line for every unmounted path and only those', () => {
    const bad = findUnmounted(fixture, mounted).map((p) => `${p.file}:${p.line} ${p.path}`);
    expect(bad).toEqual([
      'fixture/bad.md:1 /api/telephony/status',
      'fixture/bad.md:3 /api/telephony/webrtc-incoming',
      'fixture/bad.md:4 /api/api/telephony/incoming',
      'fixture/bad.md:5 /telephony/incoming',
    ]);
  });

  test('a placeholder segment stands for a path parameter; a literal must match', () => {
    expect(isMounted('/api/hubs/:hubId/shifts/', mounted)).toBe(true);
    expect(isMounted('/api/hubs/{id}/shifts/fallback', mounted)).toBe(true);
    expect(isMounted('/api/telephony/call-status/extra', mounted)).toBe(false);
    expect(isMounted('/api/telephony/call', mounted)).toBe(false);
  });
});
