/**
 * Town pages: "Independent coffee shops in {Town}, {ST}", one static page per
 * town that clears the bar, plus a hub at /pages/towns/.
 *
 * Built from the shops scripts/prerender-states.cjs already fetched, so a
 * build makes no extra API calls. Output goes to public/pages/towns/
 * (generated, not committed).
 *
 * Which towns get a page (see selectTowns):
 *   - at least MIN_INDEPENDENT shops once national chains are left out, so
 *     every page has a real list on it, not one or two rows;
 *   - not one of BIG_CITIES: our listings there are a small fraction of what
 *     exists, and a short list would mislead;
 *   - the top TOWN_BATCH_SIZE of the rest, by independent count. The batch
 *     grows in steps once Search Console shows the earlier pages indexed;
 *     publishing thousands of pages at once on a small site reads as spam;
 *   - towns already published (data/published-towns.json) keep their page
 *     while they clear MIN_INDEPENDENT, even below the batch cutoff.
 *
 * What makes each page its own: the town's independent shops grouped by ZIP
 * code, the price mix of the ones with a price on record, how many chain
 * locations were left out and which, and links to the state's other towns.
 */
const fs = require('fs');
const path = require('path');

const MIN_INDEPENDENT = 8;
const TOWN_BATCH_SIZE = 50;
const RELATED_TOWNS = 5;

/**
 * National and large regional chains. A shop whose name contains one of these
 * (as whole words, ignoring case and apostrophes) is left off town pages.
 * Local multi-location shops are kept: they are local.
 */
const CHAINS = [
    'Starbucks', "Dunkin'", 'Dunkin Donuts', "Peet's Coffee", 'Caribou Coffee', "Scooter's Coffee",
    'Dutch Bros', 'Tim Hortons', 'Biggby', 'Panera', "McDonald's", 'McCafe', 'Krispy Kreme',
    'Coffee Bean & Tea Leaf', "Gloria Jean's", 'Black Rifle Coffee', '7 Brew', 'Human Bean',
    "Ziggi's", "PJ's Coffee", 'Philz', 'La Colombe', 'Blue Bottle', 'Costa Coffee',
    "Tully's", 'Dunn Bros', 'Einstein Bros', "Bruegger's", 'Aroma Joe', 'Black Rock Coffee',
    'Crumbl', 'Cinnabon', 'Wawa', 'Sheetz', 'Tropical Smoothie',
    // Large regional chains (franchised, multi-state, or 20+ locations),
    // found repeating across batch-1 town pages (2026-12-21):
    "CC's Coffee House", 'Foxtail Coffee', 'Maple Street Biscuit', 'Clutch Coffee Bar',
    'Port City Java', 'Wake Up Call',
];

/**
 * The 30 largest US cities by population, as "Town|ST". Left out of the
 * first batches: our listings cover only a fraction of their shops.
 */
const BIG_CITY_NAMES = [
    'New York|NY', 'Brooklyn|NY', 'Los Angeles|CA', 'Chicago|IL', 'Houston|TX', 'Phoenix|AZ',
    'Philadelphia|PA', 'San Antonio|TX', 'San Diego|CA', 'Dallas|TX', 'Jacksonville|FL',
    'Austin|TX', 'Fort Worth|TX', 'San Jose|CA', 'Columbus|OH', 'Charlotte|NC',
    'Indianapolis|IN', 'San Francisco|CA', 'Seattle|WA', 'Denver|CO', 'Oklahoma City|OK',
    'Nashville|TN', 'Washington|DC', 'El Paso|TX', 'Las Vegas|NV', 'Boston|MA', 'Detroit|MI',
    'Portland|OR', 'Louisville|KY', 'Memphis|TN', 'Baltimore|MD',
];

const normalize = (s) => String(s || '').toLowerCase().replace(/[’'`]/g, '').replace(/\s+/g, ' ').trim();
const CHAIN_PATTERNS = CHAINS.map((c) => ({
    name: c,
    re: new RegExp(`(^|[^a-z0-9])${normalize(c).replace(/[.*+?^${}()|[\]\\&]/g, '\\$&')}($|[^a-z0-9])`),
}));

/** The chain a shop name belongs to, or null. */
function chainOf(name) {
    const n = normalize(name);
    const hit = CHAIN_PATTERNS.find((p) => p.re.test(n));
    return hit ? hit.name.replace(/'$/, '') : null;
}

/** "1 Main St, Great Falls, MT 59401, USA" -> { town, state, zip } or null. */
function parseTown(formattedAddress) {
    const m = String(formattedAddress || '').match(/,\s*([^,]+?),\s*([A-Z]{2})\s+(\d{5})(?:-\d{4})?\s*(?:,|$)/);
    if (!m) return null;
    const town = m[1].trim();
    if (!/[A-Za-z]/.test(town) || /\d/.test(town)) return null; // a street, not a town
    return { town, state: m[2], zip: m[3] };
}

/** URL slug: ("St. Louis", "MO") -> "st-louis-mo". */
function townSlug(town, state) {
    return `${town}-${state}`.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** BIG_CITY_NAMES as slugs, so spelling and case variants match too. */
const BIG_CITIES = new Set(BIG_CITY_NAMES.map((c) => townSlug(...c.split('|'))));

/**
 * Group every state's shops by town. Returns a Map of slug ->
 * { town, state, slug, independents: [{ shop, zip }], chains: Map<chain, count> }.
 * The town's display spelling is its most common one.
 */
function groupByTown(results) {
    const towns = new Map();
    for (const { code, shops } of results) {
        for (const shop of shops) {
            const place = parseTown(shop.formattedAddress);
            if (!place || place.state !== code) continue;
            // Keyed by slug: spellings that share a URL ("St. Louis", "ST LOUIS") are one town.
            const key = townSlug(place.town, place.state);
            let t = towns.get(key);
            if (!t) {
                t = { spellings: new Map(), state: place.state, independents: [], chains: new Map() };
                towns.set(key, t);
            }
            t.spellings.set(place.town, (t.spellings.get(place.town) || 0) + 1);
            const chain = chainOf(shop.displayName?.text);
            if (chain) t.chains.set(chain, (t.chains.get(chain) || 0) + 1);
            else t.independents.push({ shop, zip: place.zip });
        }
    }
    for (const t of towns.values()) {
        t.town = [...t.spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
        t.slug = townSlug(t.town, t.state);
        delete t.spellings;
    }
    return towns;
}

/**
 * Towns whose pages are already live (data/published-towns.json). They keep
 * their page while they still clear MIN_INDEPENDENT, even if their count
 * slips below the batch cutoff, so an indexed URL never turns into a 404
 * because the data or the chain list changed.
 */
const PUBLISHED_TOWNS = new Set(
    JSON.parse(fs.readFileSync(path.join(__dirname, '../data/published-towns.json'), 'utf8')).slugs,
);

/**
 * The towns that get a page, most independent shops first: every published
 * town that still qualifies, then the strongest new towns up to `limit`.
 */
function selectTowns(towns, { min = MIN_INDEPENDENT, limit = TOWN_BATCH_SIZE, published = PUBLISHED_TOWNS } = {}) {
    const byCount = (a, b) => b.independents.length - a.independents.length
        || a.state.localeCompare(b.state) || a.town.localeCompare(b.town);
    const eligible = [...towns.values()]
        .filter((t) => t.independents.length >= min && !BIG_CITIES.has(t.slug));
    const kept = eligible.filter((t) => published.has(t.slug));
    const added = eligible
        .filter((t) => !published.has(t.slug))
        .sort(byCount)
        .slice(0, Math.max(0, limit - kept.length));
    return [...kept, ...added].sort(byCount);
}

/** Stable small hash, so a town keeps the same title frame between builds. */
function frameIndex(slug, n) {
    let h = 0;
    for (const ch of slug) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return h % n;
}

/**
 * One of three title frames per town (stable by slug). Google cuts titles at
 * ~60 characters, so there is no brand suffix, and a frame that still runs
 * past 60 (a long town name) falls back to the shortest form.
 */
function titleFor(t) {
    const n = t.independents.length;
    const frames = [
        `${n} Independent Coffee Shops in ${t.town}, ${t.state}`,
        `${n} Local Coffee Shops in ${t.town}, ${t.state} (No Chains)`,
        `Coffee Shops in ${t.town}, ${t.state}: ${n} Independent Cafes`,
    ];
    const frame = frames[frameIndex(t.slug, frames.length)];
    return frame.length <= 60 ? frame : `Coffee Shops in ${t.town}, ${t.state} (${n})`;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function listJoin(parts) {
    if (parts.length <= 1) return parts.join('');
    return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** Facts for one town, used by both the answer block and the meta description. */
function townFacts(t, Price) {
    const zips = new Map();
    for (const { zip } of t.independents) zips.set(zip, (zips.get(zip) || 0) + 1);
    const zipList = [...zips.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

    const priced = { 1: 0, 2: 0, 3: 0 };
    for (const { shop } of t.independents) {
        const p = Price.fromKey(shop.priceLevel);
        if (p && p.numeric > 0) priced[p.numeric]++;
    }
    const pricedCount = priced[1] + priced[2] + priced[3];

    const chainList = [...t.chains.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const chainTotal = chainList.reduce((n, [, c]) => n + c, 0);
    return { zipList, priced, pricedCount, chainList, chainTotal };
}

function answerText(t, stateName, facts) {
    const n = t.independents.length;
    const { zipList, priced, pricedCount, chainList, chainTotal } = facts;
    const parts = [];
    const zipPart = zipList.length > 1
        ? `, across ${zipList.length} ZIP codes (${zipList[0][0]} has the most, with ${zipList[0][1]})`
        : `, all in ZIP code ${zipList[0][0]}`;
    parts.push(`Our directory lists ${plural(n, 'independent coffee shop')} in ${t.town}, ${stateName}${zipPart}.`);
    if (pricedCount >= 3) {
        const mix = [
            priced[1] && `${priced[1]} inexpensive ($)`,
            priced[2] && `${priced[2]} moderate ($$)`,
            priced[3] && `${priced[3]} expensive ($$$)`,
        ].filter(Boolean);
        parts.push(`${pricedCount} have a price level on record: ${listJoin(mix)}.`);
    } else {
        parts.push('Most have no price level on record yet.');
    }
    if (chainTotal > 0) {
        const named = chainList.slice(0, 3).map(([c, k]) => `${c} ${k}`);
        parts.push(`Chains are left out: ${plural(chainTotal, 'chain location')} in ${t.town} (${named.join(', ')}${chainList.length > 3 ? ', and others' : ''}) ${chainTotal === 1 ? "isn't" : "aren't"} on this page.`);
    } else {
        parts.push(`No chain locations are listed for ${t.town}.`);
    }
    return parts.join(' ');
}

function buildTownJsonLd({ t, stateName, pageUrl, statePageUrl, siteUrl, Price, priceRangeSymbol }) {
    const items = t.independents.map(({ shop }, i) => {
        const business = {
            '@type': 'CafeOrCoffeeShop',
            name: shop.displayName?.text || 'Coffee shop',
            address: shop.formattedAddress || undefined,
        };
        const range = priceRangeSymbol(Price, shop.priceLevel);
        if (range) business.priceRange = range;
        return { '@type': 'ListItem', position: i + 1, item: business };
    });
    const name = `Independent coffee shops in ${t.town}, ${t.state}`;
    const graph = [
        {
            '@type': 'BreadcrumbList',
            itemListElement: [
                { '@type': 'ListItem', position: 1, name: 'Home', item: `${siteUrl}/` },
                { '@type': 'ListItem', position: 2, name: stateName, item: statePageUrl },
                { '@type': 'ListItem', position: 3, name: `${t.town}, ${t.state}`, item: pageUrl },
            ],
        },
        {
            '@type': 'CollectionPage',
            '@id': pageUrl,
            url: pageUrl,
            name,
            isPartOf: { '@type': 'WebSite', name: 'Local Coffee Shops', url: `${siteUrl}/` },
            about: {
                '@type': 'City',
                name: t.town,
                containedInPlace: { '@type': 'State', name: stateName },
            },
            mainEntity: { '@type': 'ItemList', name, numberOfItems: items.length, itemListElement: items },
        },
    ];
    return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
}

/**
 * Render one town page.
 * @param deps { enums, escapeHtml, renderHead, priceRangeSymbol, renderShopActionsHtml,
 *               coverageNoticeHtml, stateSlug, siteUrl, shopPaths? }
 *             shopPaths: Map of shop id -> shop page path (shop-pages.cjs); listed
 *             shops with a page link to it
 * @param related other selected towns in the same state, for the cross-links
 */
function renderTownPage(deps, t, related = []) {
    const { enums, escapeHtml, renderHead, coverageNoticeHtml, siteUrl } = deps;
    const { Price, stateName: nameOf } = enums;
    const stateName = nameOf(t.state);
    const pageUrl = `${siteUrl}/pages/towns/${t.slug}.html`;
    const statePageUrl = `${siteUrl}/pages/states/${deps.stateSlug(enums, t.state)}.html`;
    const facts = townFacts(t, Price);
    const answer = answerText(t, stateName, facts);

    const byZip = new Map();
    for (const entry of t.independents) {
        if (!byZip.has(entry.zip)) byZip.set(entry.zip, []);
        byZip.get(entry.zip).push(entry.shop);
    }
    const sections = facts.zipList.map(([zip]) => {
        const shops = byZip.get(zip).slice()
            .sort((a, b) => (a.displayName?.text || '').localeCompare(b.displayName?.text || ''));
        const items = shops.map((shop) => {
            const p = shop.priceLevel ? Price.fromKey(shop.priceLevel) : null;
            const price = p && p.numeric > 0
                ? `\n                <span class="price-level ${escapeHtml(p.cssClass)}" aria-label="Price level: ${escapeHtml(p.label.toLowerCase())}">${escapeHtml(p.label.toLowerCase())}</span>`
                : '';
            const actionsHtml = deps.renderShopActionsHtml(shop, escapeHtml);
            const label = escapeHtml(shop.displayName?.text || 'Unknown');
            const shopPage = deps.shopPaths && deps.shopPaths.get(shop.id);
            return `            <li class="coffee-item">
                <h3>${shopPage ? `<a href="${escapeHtml(shopPage)}">${label}</a>` : label}</h3>
                <p>${escapeHtml(shop.formattedAddress || '')}</p>${price}${actionsHtml ? `\n                ${actionsHtml}` : ''}
            </li>`;
        }).join('\n');
        return `        <h2>ZIP code ${escapeHtml(zip)} (${shops.length})</h2>
        <ul class="coffee-list">
${items}
        </ul>`;
    }).join('\n');

    const relatedLinks = related.length
        ? `
        <h2>More towns in ${escapeHtml(stateName)}</h2>
        <ul class="town-links">
${related.map((r) => `            <li><a href="/pages/towns/${escapeHtml(r.slug)}.html">${escapeHtml(r.town)}</a> (${r.independents.length})</li>`).join('\n')}
        </ul>`
        : '';

    const description = answer.length > 155 ? `${answer.slice(0, answer.lastIndexOf(' ', 152))}…` : answer;
    return `<!DOCTYPE html>
<html lang="en">
<head>
${renderHead({ title: titleFor(t), description, canonical: pageUrl, noindex: false })}
    <script type="application/ld+json">${buildTownJsonLd({ t, stateName, pageUrl, statePageUrl, siteUrl, Price, priceRangeSymbol: deps.priceRangeSymbol })}</script>
</head>
<body>
    <div class="container">
        <nav class="breadcrumbs" aria-label="Breadcrumb"><a href="/">Home</a> › <a href="${escapeHtml(statePageUrl.replace(siteUrl, ''))}">${escapeHtml(stateName)}</a> › ${escapeHtml(t.town)}</nav>
        <h1>Independent Coffee Shops in ${escapeHtml(t.town)}, ${escapeHtml(t.state)}</h1>
        <p class="town-answer">${escapeHtml(answer)}</p>
        ${coverageNoticeHtml}
${sections}${relatedLinks}
        <p><a href="/pages/towns/">All towns</a> · <a href="${escapeHtml(statePageUrl.replace(siteUrl, ''))}">All coffee shops in ${escapeHtml(stateName)}</a></p>
    </div>
</body>
</html>
`;
}

/** The hub: every town page, grouped by state. */
function renderTownIndex(deps, selected) {
    const { enums, escapeHtml, renderHead, coverageNoticeHtml, siteUrl } = deps;
    const byState = new Map();
    for (const t of selected) {
        if (!byState.has(t.state)) byState.set(t.state, []);
        byState.get(t.state).push(t);
    }
    const states = [...byState.keys()].sort((a, b) => enums.stateName(a).localeCompare(enums.stateName(b)));
    const body = states.map((code) => {
        const towns = byState.get(code).slice().sort((a, b) => a.town.localeCompare(b.town));
        return `        <h2>${escapeHtml(enums.stateName(code))}</h2>
        <ul class="town-links">
${towns.map((t) => `            <li><a href="/pages/towns/${escapeHtml(t.slug)}.html">${escapeHtml(t.town)}</a> (${t.independents.length})</li>`).join('\n')}
        </ul>`;
    }).join('\n');
    const itemList = JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        name: 'Independent coffee shops by town',
        numberOfItems: selected.length,
        itemListElement: selected.map((t, i) => ({
            '@type': 'ListItem', position: i + 1, name: `${t.town}, ${t.state}`,
            url: `${siteUrl}/pages/towns/${t.slug}.html`,
        })),
    }).replace(/</g, '\\u003c');
    return `<!DOCTYPE html>
<html lang="en">
<head>
${renderHead({
        title: 'Independent Coffee Shops by Town | Local Coffee Shops',
        description: `Independent coffee shops in ${selected.length} US towns, with chains left out. Each town lists its local cafes by ZIP code.`,
        canonical: `${siteUrl}/pages/towns/`,
        noindex: false,
    })}
    <script type="application/ld+json">${itemList}</script>
</head>
<body>
    <div class="container">
        <a href="/pages/states/" class="back-button">← All states</a>
        <h1>Independent Coffee Shops by Town</h1>
        <p>Towns where our directory lists at least ${MIN_INDEPENDENT} independent coffee shops, with chains left out. More towns are added as the directory grows.</p>
        ${coverageNoticeHtml}
${body}
    </div>
</body>
</html>
`;
}

/**
 * Write the town pages and hub into outDir (replacing what was there).
 * Returns the selected towns, so state pages can link to them.
 */
function writeTownPages(deps, results, outDir, opts = {}) {
    const selected = selectTowns(groupByTown(results), opts);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    for (const t of selected) {
        const related = selected
            .filter((r) => r.state === t.state && r !== t)
            .slice(0, RELATED_TOWNS);
        fs.writeFileSync(path.join(outDir, `${t.slug}.html`), renderTownPage(deps, t, related));
    }
    fs.writeFileSync(path.join(outDir, 'index.html'), renderTownIndex(deps, selected));
    return selected;
}

module.exports = {
    MIN_INDEPENDENT,
    TOWN_BATCH_SIZE,
    CHAINS,
    BIG_CITY_NAMES,
    BIG_CITIES,
    chainOf,
    parseTown,
    townSlug,
    groupByTown,
    selectTowns,
    townFacts,
    answerText,
    titleFor,
    renderTownPage,
    renderTownIndex,
    writeTownPages,
};
