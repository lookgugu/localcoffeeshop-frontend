/**
 * Shop pages: one static page per independent coffee shop, at
 * /pages/shops/{name}-{id}.html.
 *
 * Why: Search Console shows Google ranking our deep state pages (Illinois
 * page 4, New York page 8, ...) at positions 2–11 for what look like
 * shop-name searches, with no clicks: the result says "Coffee Shops in
 * Illinois, Page 4 of 6", not the shop the searcher typed. A page per shop
 * puts the shop's name, town and address in the title and snippet.
 *
 * Which shops get a page: the independent shops (chains left out, see
 * town-pages.cjs) in the towns that have a town page. That is about 1,800
 * pages, linked from their town page and their state page, not all
 * ~34,000 shops at once: publishing that many thin pages at once on a small
 * site reads as spam. The set grows with the town batches (issue #66).
 *
 * What makes each page more than a name and an address: the shop's ZIP and
 * town, its price level where we have one, directions, and the other
 * independent shops in the same town (same ZIP first), each linked to its
 * own page, plus links up to the town and state pages.
 *
 * Built from the shops prerender-states.cjs already fetched: no extra API
 * calls. Output goes to public/pages/shops/ (generated, not committed).
 */
const fs = require('fs');
const path = require('path');
const NEARBY_SHOPS = 8;
const TITLE_MAX = 60;

/** URL slug for a shop: name plus its API id, which keeps it unique. */
function shopSlug(shop) {
    const name = String(shop.displayName?.text || 'coffee-shop')
        .toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .replace(/[’'`]/g, '')
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
        .slice(0, 60).replace(/-+$/, '');
    return `${name || 'coffee-shop'}-${shop.id}`;
}

const shopPath = (shop) => `/pages/shops/${shopSlug(shop)}.html`;

/**
 * The shops that get a page: every independent shop in a selected town,
 * each with its town. Shops without an id can't have a stable URL and are
 * skipped.
 */
function selectShops(selectedTowns) {
    const out = [];
    const seen = new Set();
    for (const t of selectedTowns) {
        for (const { shop, zip } of t.independents) {
            if (shop.id === undefined || shop.id === null || seen.has(shop.id)) continue;
            seen.add(shop.id);
            out.push({ shop, zip, town: t });
        }
    }
    return out;
}

/**
 * Title, at most TITLE_MAX characters: "{Name}, {Town} {ST}: Coffee Shop",
 * dropping the suffix and then the town as needed. A very long name is cut.
 */
function shopTitle(name, town, state) {
    const frames = [
        `${name}, ${town}, ${state}: Coffee Shop`,
        `${name}, ${town}, ${state}`,
        `${name}, ${state}`,
    ];
    const fit = frames.find((f) => f.length <= TITLE_MAX);
    return fit || `${name.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}

/** The street part of an address: "12 Main St, Yakima, WA 98901, USA" -> "12 Main St". */
function streetOf(formattedAddress) {
    const parts = String(formattedAddress || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (parts[parts.length - 1] === 'USA') parts.pop();
    return parts.slice(0, -2).join(', '); // drop "Town" and "ST 12345"
}

/** Other independent shops in the town, same ZIP first, then A–Z. */
function nearbyShops(entry, limit = NEARBY_SHOPS) {
    const nameOf = (s) => s.displayName?.text || '';
    return entry.town.independents
        .filter((o) => o.shop !== entry.shop && o.shop.id !== undefined && o.shop.id !== null)
        .sort((a, b) => (b.zip === entry.zip) - (a.zip === entry.zip) || nameOf(a.shop).localeCompare(nameOf(b.shop)))
        .slice(0, limit);
}

function shopDescription({ name, street, town, state, zip, priceLabel, others }) {
    const where = street ? `${street}, ${town}, ${state} ${zip}` : `${town}, ${state} ${zip}`;
    const parts = [`${name} is an independent coffee shop at ${where}.`];
    if (priceLabel) parts.push(`Price level: ${priceLabel.toLowerCase()}.`);
    if (others > 0) parts.push(`Directions, plus ${others} other local cafe${others === 1 ? '' : 's'} in ${town}.`);
    else parts.push('Directions and details.');
    const text = parts.join(' ');
    return text.length > 160 ? `${text.slice(0, text.lastIndexOf(' ', 157))}…` : text;
}

function buildShopJsonLd({ shop, name, place, pageUrl, townUrl, stateUrl, stateName, siteUrl, priceRange, street }) {
    const business = {
        '@type': 'CafeOrCoffeeShop',
        '@id': `${pageUrl}#shop`,
        name,
        url: pageUrl,
        address: {
            '@type': 'PostalAddress',
            ...(street ? { streetAddress: street } : {}),
            addressLocality: place.town,
            addressRegion: place.state,
            postalCode: place.zip,
            addressCountry: 'US',
        },
    };
    if (priceRange) business.priceRange = priceRange;
    const graph = [
        {
            '@type': 'BreadcrumbList',
            itemListElement: [
                { '@type': 'ListItem', position: 1, name: 'Home', item: `${siteUrl}/` },
                { '@type': 'ListItem', position: 2, name: stateName, item: stateUrl },
                { '@type': 'ListItem', position: 3, name: `${place.town}, ${place.state}`, item: townUrl },
                { '@type': 'ListItem', position: 4, name, item: pageUrl },
            ],
        },
        {
            '@type': 'WebPage',
            '@id': pageUrl,
            url: pageUrl,
            name: `${name}, ${place.town}, ${place.state}`,
            isPartOf: { '@type': 'WebSite', name: 'Local Coffee Shops', url: `${siteUrl}/` },
            about: { '@id': `${pageUrl}#shop` },
        },
        business,
    ];
    return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
}

/**
 * Render one shop page.
 * @param deps the town-page deps: { enums, escapeHtml, renderHead, priceRangeSymbol,
 *             renderShopActionsHtml, coverageNoticeHtml, stateSlug, siteUrl }
 * @param entry { shop, zip, town } from selectShops
 * @param statePageFor (shop) -> site path of the state page that lists it
 */
function renderShopPage(deps, entry, statePageFor) {
    const { enums, escapeHtml: e, renderHead, coverageNoticeHtml, siteUrl } = deps;
    const { shop, town: t } = entry;
    const name = (shop.displayName?.text || 'Coffee shop').trim();
    const place = { town: t.town, state: t.state, zip: entry.zip };
    const stateName = enums.stateName(t.state);
    const pagePath = shopPath(shop);
    const pageUrl = `${siteUrl}${pagePath}`;
    const townPath = `/pages/towns/${t.slug}.html`;
    const statePath = statePageFor(shop); // the state page that lists this shop
    const stateHome = `/pages/states/${deps.stateSlug(enums, t.state)}.html`;
    const street = streetOf(shop.formattedAddress);
    const p = shop.priceLevel ? enums.Price.fromKey(shop.priceLevel) : null;
    const priceInfo = p && p.numeric > 0 ? p : null;
    const nearby = nearbyShops(entry);
    const others = t.independents.length - 1;

    const actionsHtml = deps.renderShopActionsHtml(shop, e);
    const price = priceInfo
        ? `\n            <p>Price level: <span class="price-level ${e(priceInfo.cssClass)}">${e(priceInfo.label.toLowerCase())}</span></p>`
        : '';
    const nearbyList = nearby.length
        ? `
        <h2>More independent coffee shops in ${e(t.town)}</h2>
        <ul class="coffee-list">
${nearby.map((o) => `            <li class="coffee-item">
                <h3><a href="${e(shopPath(o.shop))}">${e(o.shop.displayName?.text || 'Coffee shop')}</a></h3>
                <p>${e(o.shop.formattedAddress || '')}</p>
            </li>`).join('\n')}
        </ul>`
        : '';
    const seeAll = others > nearby.length
        ? `<a href="${e(townPath)}">All ${others + 1} independent coffee shops in ${e(t.town)}</a>`
        : `<a href="${e(townPath)}">Independent coffee shops in ${e(t.town)}</a>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
${renderHead({
        title: shopTitle(name, t.town, t.state),
        description: shopDescription({ name, street, ...place, priceLabel: priceInfo && priceInfo.label, others }),
        canonical: pageUrl,
        noindex: false,
    })}
    <script type="application/ld+json">${buildShopJsonLd({
        shop, name, place, pageUrl, siteUrl, stateName, street,
        townUrl: `${siteUrl}${townPath}`, stateUrl: `${siteUrl}${stateHome}`,
        priceRange: deps.priceRangeSymbol(enums.Price, shop.priceLevel),
    })}</script>
</head>
<body>
    <div class="container">
        <nav class="breadcrumbs" aria-label="Breadcrumb"><a href="/">Home</a> › <a href="${e(stateHome)}">${e(stateName)}</a> › <a href="${e(townPath)}">${e(t.town)}</a> › ${e(name)}</nav>
        <h1>${e(name)}</h1>
        <div class="shop-details">
            <p>Independent coffee shop in ${e(t.town)}, ${e(stateName)}, ZIP code ${e(entry.zip)}.</p>
            <p>Address: ${e(shop.formattedAddress || '')}</p>${price}${actionsHtml ? `\n            ${actionsHtml}` : ''}
        </div>
        ${coverageNoticeHtml}${nearbyList}
        <p>${seeAll} · <a href="${e(statePath)}">All coffee shops in ${e(stateName)}</a></p>
    </div>
</body>
</html>
`;
}

/**
 * Write the shop pages into outDir (replacing what was there).
 * Returns a Map of shop id -> site path, so list pages can link to them.
 */
function writeShopPages(deps, selectedTowns, outDir, statePageFor) {
    const entries = selectShops(selectedTowns);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    const paths = new Map();
    for (const entry of entries) {
        fs.writeFileSync(path.join(outDir, `${shopSlug(entry.shop)}.html`), renderShopPage(deps, entry, statePageFor));
        paths.set(entry.shop.id, shopPath(entry.shop));
    }
    return paths;
}

/** Shop-page paths for the selected towns, without writing anything. */
function shopPathsFor(selectedTowns) {
    return new Map(selectShops(selectedTowns).map(({ shop }) => [shop.id, shopPath(shop)]));
}

module.exports = {
    NEARBY_SHOPS,
    shopSlug,
    shopPath,
    selectShops,
    shopTitle,
    streetOf,
    nearbyShops,
    shopDescription,
    renderShopPage,
    writeShopPages,
    shopPathsFor,
};
