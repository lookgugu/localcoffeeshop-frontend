// @vitest-environment node
/**
 * Unit Tests: scripts/town-pages.cjs
 *
 * Covers address parsing, chain detection, town selection (threshold, big
 * cities, batch size), the rendered page (facts, escaping, JSON-LD, related
 * links), page titles and the build wiring (state pages link to town pages, sitemap lists them).
 */

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const towns = require('../../scripts/town-pages.cjs');
const prerender = require('../../scripts/prerender-states.cjs');
const { sitemapUrls } = require('../../scripts/generate-sitemap.cjs');
const { chainOf, parseTown, townSlug, groupByTown, selectTowns, renderTownPage, renderTownIndex } = towns;

const enums = prerender.loadEnums();
const SITE = 'https://localcoffeeshop.co';
const deps = {
  enums,
  escapeHtml: prerender.escapeHtml,
  renderHead: prerender.renderHead,
  priceRangeSymbol: prerender.priceRangeSymbol,
  stateSlug: prerender.stateSlug,
  renderShopActionsHtml: () => '',
  coverageNoticeHtml: prerender.COVERAGE_NOTICE_HTML,
  siteUrl: SITE,
};

const shop = (name, town, st, zip, priceLevel = '') => ({
  displayName: { text: name },
  formattedAddress: `1 Main St, ${town}, ${st} ${zip}, USA`,
  priceLevel,
  state: st,
});
const many = (n, town, st, zip, prefix = 'Cafe') =>
  Array.from({ length: n }, (_, i) => shop(`${prefix} ${i + 1}`, town, st, zip, i % 2 ? 'PRICE_LEVEL_MODERATE' : 'PRICE_LEVEL_INEXPENSIVE'));
const jsonLdOf = (html) =>
  JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);

describe('parseTown', () => {
  it('reads town, state and ZIP from a formatted address', () => {
    expect(parseTown('1800 Prospect Ave, Helena, MT 59601, USA')).toEqual({ town: 'Helena', state: 'MT', zip: '59601' });
    expect(parseTown("418 E Lakeside Ave, Coeur d'Alene, ID 83814-2645, USA")).toEqual({ town: "Coeur d'Alene", state: 'ID', zip: '83814' });
  });
  it('returns null when there is no town before the state', () => {
    expect(parseTown('MT 59601, USA')).toBeNull();
    expect(parseTown('')).toBeNull();
    expect(parseTown('1 Main St, 123, MT 59601, USA')).toBeNull();
  });
});

describe('chainOf', () => {
  it('matches the large regional chains', () => {
    expect(chainOf('CCs Coffee House')).toBe("CC's Coffee House");
    expect(chainOf('Foxtail Coffee Co.- Buckhead')).toBe('Foxtail Coffee');
    expect(chainOf('Maple Street Biscuit Company')).toBe('Maple Street Biscuit');
    expect(chainOf('Clutch Coffee Bar')).toBe('Clutch Coffee Bar');
    expect(chainOf('Port City Java')).toBe('Port City Java');
    expect(chainOf('Wake Up Call - North Division')).toBe('Wake Up Call');
    expect(chainOf('Kaladi Brothers Coffee')).toBeNull(); // local multi-location: kept
  });

  it('matches chains as whole words, ignoring case and apostrophes', () => {
    expect(chainOf('Starbucks Reserve')).toBe('Starbucks');
    expect(chainOf("DUNKIN'")).toBe('Dunkin');
    expect(chainOf('Peets Coffee')).toBe("Peet's Coffee");
    expect(chainOf('Scooters Coffee')).toBe("Scooter's Coffee");
  });
  it('leaves independents alone, including names that contain a chain word inside another word', () => {
    expect(chainOf('Heine Brothers Coffee')).toBeNull();
    expect(chainOf('Wawaka Coffee')).toBeNull();
    expect(chainOf('Velodrome Coffee')).toBeNull();
  });
});

describe('townSlug', () => {
  it('is lowercase, hyphenated and ends with the state', () => {
    expect(townSlug('St. Louis', 'MO')).toBe('st-louis-mo');
    expect(townSlug("Coeur d'Alene", 'ID')).toBe('coeur-d-alene-id');
    expect(townSlug('Española', 'NM')).toBe('espanola-nm');
  });
});

describe('selectTowns', () => {
  it('keeps published towns below the cutoff, and fills the rest by count', () => {
    const towns = groupByTown([
      { code: 'WA', shops: many(9, 'Spokane', 'WA', '99201') },
      { code: 'OR', shops: [...many(20, 'Bend', 'OR', '97701'), ...many(15, 'Eugene', 'OR', '97401', 'Bar')] },
      { code: 'ID', shops: many(7, 'Boise', 'ID', '83702') },
    ]);
    const pick = (published) => selectTowns(towns, { limit: 2, published: new Set(published) })
      .map((t) => t.slug);
    expect(pick([])).toEqual(['bend-or', 'eugene-or']);
    expect(pick(['spokane-wa'])).toEqual(['bend-or', 'spokane-wa']);
    // A published town under MIN_INDEPENDENT still loses its page
    expect(pick(['boise-id'])).toEqual(['bend-or', 'eugene-or']);
    // Published towns are never dropped to honor the limit
    expect(pick(['spokane-wa', 'eugene-or', 'bend-or'])).toEqual(['bend-or', 'eugene-or', 'spokane-wa']);
  });

  it('pins every batch-1 town listed in data/published-towns.json', () => {
    const { slugs } = JSON.parse(readFileSync(join(__dirname, '../../data/published-towns.json'), 'utf8'));
    expect(slugs).toHaveLength(50);
    expect(slugs).toContain('spokane-wa');
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  const results = [
    { code: 'MT', shops: [...many(9, 'Great Falls', 'MT', '59401'), shop('Starbucks', 'Great Falls', 'MT', '59401'), ...many(7, 'Helena', 'MT', '59601')] },
    { code: 'MA', shops: many(40, 'Boston', 'MA', '02110') },
    { code: 'NY', shops: [...many(12, 'Ithaca', 'NY', '14850'), ...many(3, 'ithaca', 'NY', '14853', 'Bar')] },
  ];

  it('keeps towns with enough independents, leaves out chains and big cities', () => {
    const picked = selectTowns(groupByTown(results));
    expect(picked.map((t) => `${t.town}|${t.state}`)).toEqual(['Ithaca|NY', 'Great Falls|MT']);
    const gf = picked.find((t) => t.town === 'Great Falls');
    expect(gf.independents).toHaveLength(9);
    expect([...gf.chains]).toEqual([['Starbucks', 1]]);
  });

  it('merges spellings of the same town and shows the most common one', () => {
    const ithaca = selectTowns(groupByTown(results)).find((t) => t.state === 'NY');
    expect(ithaca.town).toBe('Ithaca');
    expect(ithaca.independents).toHaveLength(15);
  });

  it('ignores shops whose address names another state', () => {
    const picked = selectTowns(groupByTown([{ code: 'MT', shops: many(10, 'Ithaca', 'NY', '14850') }]));
    expect(picked).toEqual([]);
  });

  it('treats spelling and case variants as one town, including for the big-city check', () => {
    const picked = selectTowns(groupByTown([
      { code: 'MO', shops: [...many(5, 'St. Louis', 'MO', '63101'), ...many(4, 'St Louis', 'MO', '63102', 'Bar')] },
      { code: 'MA', shops: many(9, 'BOSTON', 'MA', '02110') },
    ]));
    expect(picked.map((t) => t.slug)).toEqual(['st-louis-mo']);
    expect(picked[0].independents).toHaveLength(9);
    expect(picked[0].town).toBe('St. Louis');
  });

  it('caps the batch', () => {
    expect(selectTowns(groupByTown(results), { limit: 1 })).toHaveLength(1);
  });
});

describe('renderTownPage', () => {
  const [gf] = selectTowns(groupByTown([{
    code: 'MT',
    shops: [
      ...many(8, 'Great Falls', 'MT', '59401'),
      shop('<b>Bold</b> & Co', 'Great Falls', 'MT', '59405', 'PRICE_LEVEL_EXPENSIVE'),
      shop('Starbucks', 'Great Falls', 'MT', '59401'),
      shop('Starbucks', 'Great Falls', 'MT', '59405'),
    ],
  }]));
  const html = renderTownPage(deps, gf, [{ slug: 'helena-mt', town: 'Helena', independents: [1, 2] }]);

  it('answers first with the town’s own facts', () => {
    const answer = html.match(/<p class="town-answer">([^<]*)<\/p>/)[1];
    expect(answer).toContain('Our directory lists 9 independent coffee shops in Great Falls, Montana, across 2 ZIP codes (59401 has the most, with 8).');
    expect(answer).toContain('9 have a price level on record: 4 inexpensive ($), 4 moderate ($$) and 1 expensive ($$$).');
    expect(answer).toContain("2 chain locations in Great Falls (Starbucks 2) aren&#39;t on this page.");
  });

  it('groups shops by ZIP and escapes names', () => {
    expect(html).toContain('<h2>ZIP code 59401 (8)</h2>');
    expect(html).toContain('<h2>ZIP code 59405 (1)</h2>');
    expect(html).toContain('&lt;b&gt;Bold&lt;/b&gt; &amp; Co');
    expect(html).not.toContain('<b>Bold</b>');
    expect(html).not.toMatch(/<h3>Starbucks<\/h3>/);
  });

  it('links up to the state, across to related towns and back to the hub', () => {
    expect(html).toContain('<link rel="canonical" href="https://localcoffeeshop.co/pages/towns/great-falls-mt.html">');
    expect(html).toContain('href="/pages/states/montana.html"');
    expect(html).toContain('<a href="/pages/towns/helena-mt.html">Helena</a> (2)');
    expect(html).toContain('href="/pages/towns/"');
  });

  it('carries breadcrumb and item-list JSON-LD for the independents only', () => {
    const graph = jsonLdOf(html)['@graph'];
    const crumbs = graph.find((g) => g['@type'] === 'BreadcrumbList').itemListElement;
    expect(crumbs.map((c) => c.name)).toEqual(['Home', 'Montana', 'Great Falls, MT']);
    const list = graph.find((g) => g['@type'] === 'CollectionPage').mainEntity;
    expect(list.numberOfItems).toBe(9);
    expect(list.itemListElement.every((i) => i.item.name !== 'Starbucks')).toBe(true);
  });

  it('says so when there are no chains or prices on record', () => {
    const [t] = selectTowns(groupByTown([{ code: 'MT', shops: Array.from({ length: 8 }, (_, i) => shop(`C${i}`, 'Helena', 'MT', '59601')) }]));
    const answer = renderTownPage(deps, t).match(/<p class="town-answer">([^<]*)<\/p>/)[1];
    expect(answer).toContain('all in ZIP code 59601.');
    expect(answer).toContain('Most have no price level on record yet.');
    expect(answer).toContain('No chain locations are listed for Helena.');
  });
});

describe('renderTownIndex', () => {
  it('lists every town page, grouped by state', () => {
    const picked = selectTowns(groupByTown([
      { code: 'MT', shops: many(9, 'Great Falls', 'MT', '59401') },
      { code: 'NY', shops: many(12, 'Ithaca', 'NY', '14850') },
    ]));
    const html = renderTownIndex(deps, picked);
    expect(html).toContain('<h2>Montana</h2>');
    expect(html).toContain('<a href="/pages/towns/ithaca-ny.html">Ithaca</a> (12)');
    expect(JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]).numberOfItems).toBe(2);
  });
});

describe('build wiring', () => {
  it('writes town pages, links them from the state page and lists them in the sitemap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'towns-'));
    try {
      const byState = { MT: many(9, 'Great Falls', 'MT', '59401') };
      const fetchImpl = async (url) => {
        const u = new URL(url);
        const all = byState[u.pathname.split('/').pop()] || [];
        return Response.json({ success: true, data: all, metadata: { pagination: { hasNext: false } } });
      };
      const quiet = { log: () => {}, warn: () => {} };
      await prerender.main({
        env: { API_BASE_URL: 'https://api.example.test/api/v1' },
        fetchImpl, outDir: join(dir, 'states'), townsOutDir: join(dir, 'towns'), log: quiet,
      });
      expect(readdirSync(join(dir, 'towns')).sort()).toEqual(['great-falls-mt.html', 'index.html']);
      expect(readFileSync(join(dir, 'states', 'montana.html'), 'utf8'))
        .toContain('<a href="/pages/towns/great-falls-mt.html">Great Falls</a>');
      expect(readFileSync(join(dir, 'states', 'texas.html'), 'utf8')).not.toContain('town-links');
      const locs = sitemapUrls({ statesDir: join(dir, 'states') }).map((u) => u.loc);
      expect(locs).toContain('/pages/towns/');
      expect(locs).toContain('/pages/towns/great-falls-mt.html');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('titleFor', () => {
  const town = (name, slug, n = 30) => ({ town: name, state: 'SC', slug, independents: Array(n).fill({}) });

  it('keeps every frame within 60 characters, with no brand suffix', () => {
    const names = ['Ely', 'Colorado Springs', 'Fort Lauderdale', 'Winston-Salem', 'Hilton Head Island', "Coeur d'Alene"];
    for (const name of names) {
      for (let i = 0; i < 12; i++) {
        const title = towns.titleFor(town(name, `${name}-${i}`, 1234));
        expect(title.length).toBeLessThanOrEqual(60);
        expect(title).not.toMatch(/Local Coffee Shops$/);
        expect(title).toContain(`${name}, SC`);
      }
    }
  });

  it('falls back to the shortest form when a frame would run past 60', () => {
    const long = 'Town With An Unusually Long Name';
    expect(towns.titleFor(town(long, 'x', 5))).toBe(`Coffee Shops in ${long}, SC (5)`);
  });
});
