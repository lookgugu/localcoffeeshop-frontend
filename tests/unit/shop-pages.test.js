// @vitest-environment node
/**
 * Unit Tests: scripts/shop-pages.cjs
 *
 * Covers slugs, titles, street parsing, which shops get a page, the nearby
 * list, the rendered page (escaping, JSON-LD, links) and the build wiring
 * (state and town pages link to shop pages, the sitemap lists them).
 */

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const shops = require('../../scripts/shop-pages.cjs');
const towns = require('../../scripts/town-pages.cjs');
const prerender = require('../../scripts/prerender-states.cjs');
const { sitemapUrls } = require('../../scripts/generate-sitemap.cjs');
const { shopSlug, shopTitle, streetOf, selectShops, nearbyShops, renderShopPage } = shops;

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

let nextId = 1;
const shop = (name, town, st, zip, extra = {}) => ({
  id: nextId++,
  displayName: { text: name },
  formattedAddress: `${nextId} Main St, ${town}, ${st} ${zip}, USA`,
  priceLevel: '',
  state: st,
  ...extra,
});
const townOf = (list) => [...towns.groupByTown([{ code: list[0].state, shops: list }]).values()][0];
const jsonLdOf = (html) =>
  JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);

describe('shopSlug', () => {
  it('is the name, lowercased and hyphenated, plus the id', () => {
    expect(shopSlug({ id: 42, displayName: { text: "Joe's Café & Bakery" } })).toBe('joes-cafe-and-bakery-42');
  });
  it('falls back to "coffee-shop" for a name with no letters or digits', () => {
    expect(shopSlug({ id: 7, displayName: { text: 'محامض' } })).toBe('coffee-shop-7');
  });
  it('caps the name part', () => {
    expect(shopSlug({ id: 1, displayName: { text: 'a'.repeat(200) } }).length).toBeLessThanOrEqual(62);
  });
});

describe('shopTitle', () => {
  it('names the shop, town and state, within 60 characters', () => {
    expect(shopTitle('Barismo', 'Cambridge', 'MA')).toBe('Barismo, Cambridge, MA: Coffee Shop');
    for (const name of ['Allegheny Coffee & Tea Exchange', 'Lancaster County Coffee Roasters Ross Street Roastery', 'x'.repeat(90)]) {
      expect(shopTitle(name, 'Hilton Head Island', 'SC').length).toBeLessThanOrEqual(60);
    }
  });
  it('drops the suffix, then the town, before cutting the name', () => {
    expect(shopTitle('Roasted Coffee Company Downtown', "Coeur d'Alene", 'ID')).toBe("Roasted Coffee Company Downtown, Coeur d'Alene, ID");
    expect(shopTitle('A Rather Long Coffee House Name Goes Here', 'Hilton Head Island', 'SC')).toBe('A Rather Long Coffee House Name Goes Here, SC');
  });
});

describe('streetOf', () => {
  it('keeps everything before the town', () => {
    expect(streetOf('Central Square, 757 Massachusetts Ave, Cambridge, MA 02139, USA')).toBe('Central Square, 757 Massachusetts Ave');
    expect(streetOf('12 Main St, Yakima, WA 98901')).toBe('12 Main St');
    expect(streetOf('Yakima, WA 98901, USA')).toBe('');
    expect(streetOf('')).toBe('');
  });
});

describe('selectShops', () => {
  it('takes the independent shops of the selected towns, skipping chains and shops without an id', () => {
    const list = [
      shop('Cafe One', 'Helena', 'MT', '59601'),
      shop('Starbucks', 'Helena', 'MT', '59601'),
      shop('No Id', 'Helena', 'MT', '59601', { id: undefined }),
    ];
    const picked = selectShops([townOf(list)]).map((e) => e.shop.displayName.text);
    expect(picked).toEqual(['Cafe One']);
  });
});

describe('nearbyShops', () => {
  it('lists other shops in the town, same ZIP first, then A–Z, up to the limit', () => {
    const list = [
      shop('Me', 'Helena', 'MT', '59601'),
      shop('Zed', 'Helena', 'MT', '59601'),
      shop('Alpha', 'Helena', 'MT', '59602'),
      shop('Beta', 'Helena', 'MT', '59601'),
    ];
    const t = townOf(list);
    const me = selectShops([t]).find((e) => e.shop.displayName.text === 'Me');
    expect(nearbyShops(me).map((o) => o.shop.displayName.text)).toEqual(['Beta', 'Zed', 'Alpha']);
    expect(nearbyShops(me, 1)).toHaveLength(1);
  });
});

describe('renderShopPage', () => {
  const list = [
    shop('Bean <There> & Back', 'Great Falls', 'MT', '59401', { priceLevel: 'PRICE_LEVEL_MODERATE' }),
    shop('Other Cafe', 'Great Falls', 'MT', '59401'),
  ];
  const t = townOf(list);
  const entry = selectShops([t])[0];
  const html = renderShopPage(deps, entry, () => '/pages/states/montana-2.html');

  it('escapes the shop name and puts it in the title and H1', () => {
    expect(html).toContain('<h1>Bean &lt;There&gt; &amp; Back</h1>');
    expect(html).toContain('<title>Bean &lt;There&gt; &amp; Back, Great Falls, MT: Coffee Shop</title>');
    expect(html).not.toContain('<There>');
  });

  it('links up to the town and state, and across to the other shops', () => {
    expect(html).toContain('href="/pages/towns/great-falls-mt.html"');
    expect(html).toContain('<a href="/pages/states/montana.html">Montana</a>');
    expect(html).toContain('href="/pages/states/montana-2.html">All coffee shops in Montana');
    expect(html).toContain(`href="/pages/shops/other-cafe-${list[1].id}.html">Other Cafe</a>`);
  });

  it('describes the shop with its address and price level', () => {
    const description = html.match(/<meta name="description" content="([^"]*)"/)[1]
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    expect(description).toContain('independent coffee shop at');
    expect(description).toContain('Great Falls, MT 59401');
    expect(description).toContain('Price level: moderate.');
    expect(description.length).toBeLessThanOrEqual(160);
  });

  it('emits CafeOrCoffeeShop JSON-LD with a postal address and breadcrumbs', () => {
    const graph = jsonLdOf(html)['@graph'];
    const cafe = graph.find((n) => n['@type'] === 'CafeOrCoffeeShop');
    expect(cafe.name).toBe('Bean <There> & Back');
    expect(cafe.address).toMatchObject({ addressLocality: 'Great Falls', addressRegion: 'MT', postalCode: '59401', addressCountry: 'US' });
    expect(cafe.priceRange).toBe('$$');
    const crumbs = graph.find((n) => n['@type'] === 'BreadcrumbList').itemListElement.map((i) => i.name);
    expect(crumbs).toEqual(['Home', 'Montana', 'Great Falls, MT', 'Bean <There> & Back']);
    expect(html).not.toMatch(/<script type="application\/ld\+json">[^]*<There>[^]*<\/script>/);
  });
});

describe('build wiring', () => {
  it('writes shop pages, links them from the town and state pages and lists them in the sitemap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shops-'));
    try {
      const mt = Array.from({ length: 9 }, (_, i) => shop(`Cafe ${i + 1}`, 'Great Falls', 'MT', '59401'));
      const fetchImpl = async (url) => {
        const code = new URL(url).pathname.split('/').pop();
        return Response.json({ success: true, data: code === 'MT' ? mt : [], metadata: { pagination: { hasNext: false } } });
      };
      const quiet = { log: () => {}, warn: () => {} };
      await prerender.main({
        env: { API_BASE_URL: 'https://api.example.test/api/v1' },
        fetchImpl, outDir: join(dir, 'states'), townsOutDir: join(dir, 'towns'), log: quiet,
      });
      const files = readdirSync(join(dir, 'shops'));
      expect(files).toHaveLength(9);
      const first = `/pages/shops/${shopSlug(mt[0])}.html`;
      expect(readFileSync(join(dir, 'towns', 'great-falls-mt.html'), 'utf8')).toContain(`<a href="${first}">Cafe 1</a>`);
      expect(readFileSync(join(dir, 'states', 'montana.html'), 'utf8')).toContain(`<a href="${first}">Cafe 1</a>`);
      const locs = sitemapUrls({ statesDir: join(dir, 'states') }).map((u) => u.loc);
      expect(locs).toContain(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
