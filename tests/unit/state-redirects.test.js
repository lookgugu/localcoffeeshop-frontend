// @vitest-environment node
/**
 * Unit Tests: 301s for removed state pages (.do/app-spec.yaml) and the
 * prerender's check that none of them hides a page that exists again.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { readStateRedirects, checkStateRedirects } = require('../../scripts/state-redirects.cjs');
const { loadEnums, stateSlug, main } = require('../../scripts/prerender-states.cjs');

const spec = readFileSync(new URL('../../.do/app-spec.yaml', import.meta.url), 'utf8');
const redirects = readStateRedirects(spec);

describe('state page redirects in the app spec', () => {
  it('reads every state page rule', () => {
    expect(redirects.length).toBeGreaterThan(0);
    expect(redirects).toHaveLength(spec.match(/prefix: \/pages\/states\//g).length);
    expect(redirects).toContainEqual({ from: '/pages/states/kansas-3.html', to: '/pages/states/kansas-2.html', code: 301 });
    expect(redirects).toContainEqual({ from: '/pages/states/washington-d-c-2.html', to: '/pages/states/washington-d-c.html', code: 301 });
  });

  it('sends each removed page to an earlier page of the same state, in one hop', () => {
    const enums = loadEnums();
    const slugs = new Set(enums.allStateCodes().map((code) => stateSlug(enums, code)));
    const parse = (path) => {
      const [, slug, n] = path.match(/^\/pages\/states\/([a-z-]+?)(?:-(\d+))?\.html$/);
      return { slug, n: Number(n || 1) };
    };
    const sources = redirects.map((r) => r.from);
    expect(new Set(sources).size).toBe(sources.length);
    for (const { from, to, code } of redirects) {
      expect(code, from).toBe(301);
      expect(slugs.has(parse(from).slug), from).toBe(true);
      expect(parse(to).slug, from).toBe(parse(from).slug);
      expect(parse(to).n, from).toBeLessThan(parse(from).n);
      expect(sources, from).not.toContain(to);
    }
  });

  it('keeps the rules ahead of the site rule, which matches everything', () => {
    const siteRule = spec.search(/prefix: \/\n\s+component:/);
    expect(siteRule).toBeGreaterThan(0);
    expect(spec.lastIndexOf('prefix: /pages/states/')).toBeLessThan(siteRule);
  });
});

describe('checkStateRedirects', () => {
  const rule = { from: '/pages/states/kansas-3.html', to: '/pages/states/kansas-2.html', code: 301 };

  it('accepts a removed source and a live target', () => {
    expect(checkStateRedirects([rule], [rule.to])).toEqual({ hidden: [], dangling: [] });
  });

  it('finds a source that exists again and a target that is gone', () => {
    expect(checkStateRedirects([rule], [rule.from, rule.to]).hidden).toEqual([rule]);
    expect(checkStateRedirects([rule], ['/pages/states/kansas.html']).dangling).toEqual([rule]);
  });
});

describe('prerender with redirects', () => {
  const API = 'https://api.example.test/api/v1';
  const rule = { from: '/pages/states/kansas-3.html', to: '/pages/states/kansas-2.html', code: 301 };
  let dir;
  let outDir;
  let log;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'state-redirects-'));
    outDir = join(dir, 'states');
    log = { log: vi.fn(), warn: vi.fn() };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** API with `count` Kansas shops and nothing in any other state. */
  const kansas = (count) => async (url) => {
    const u = new URL(url);
    const page = Number(u.searchParams.get('page'));
    const limit = Number(u.searchParams.get('limit'));
    const all = u.pathname.endsWith('/KS')
      ? Array.from({ length: count }, (_, i) => ({ id: i + 1, displayName: { text: `Shop ${i}` }, formattedAddress: `${i} Main St, Lawrence, KS 66046, USA` }))
      : [];
    return Response.json({
      success: true,
      data: all.slice((page - 1) * limit, page * limit),
      metadata: { pagination: { hasNext: page * limit < all.length } },
    });
  };
  const build = (count, env = {}) =>
    main({ env: { API_BASE_URL: API, ...env }, fetchImpl: kansas(count), outDir, log, redirects: [rule] });

  it('builds when the last page is the redirect target', async () => {
    await build(500, { NODE_ENV: 'production' });
    expect(existsSync(join(outDir, 'kansas-2.html'))).toBe(true);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('fails a deploy build, before writing, when a redirected page exists again', async () => {
    await expect(build(501, { NODE_ENV: 'production' })).rejects.toThrow(/kansas-3\.html/);
    expect(existsSync(outDir)).toBe(false);
  });

  it('only warns in a local build', async () => {
    await build(501);
    expect(existsSync(join(outDir, 'kansas-3.html'))).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('kansas-3.html'));
  });

  it('warns when the redirect target is gone', async () => {
    await build(250, { NODE_ENV: 'production' });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('kansas-3.html -> /pages/states/kansas-2.html'));
  });
});
