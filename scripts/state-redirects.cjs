/**
 * The 301s for state pages that no longer exist.
 *
 * State pages hold SHOPS_PER_PAGE shops each, so when a state's shop count
 * falls its last page disappears. Those URLs are redirected to the state's
 * last remaining page by ingress rules in .do/app-spec.yaml (App Platform has
 * no redirects file for static sites).
 *
 * An ingress rule wins over a file of the same name. If a state grows back,
 * the rule would hide the new page and every shop on it, so the state
 * prerender checks the rules against the pages it is about to write.
 */
const fs = require('fs');
const path = require('path');

const SPEC_PATH = path.join(__dirname, '../.do/app-spec.yaml');

/** The spec's state page redirects: [{ from, to, code }], paths as written. */
function readStateRedirects(spec = fs.readFileSync(SPEC_PATH, 'utf8')) {
    const rule = /prefix: (\/pages\/states\/\S+)\n\s+redirect:\n\s+uri: (\S+)\n\s+redirect_code: (\d+)/g;
    return [...spec.matchAll(rule)].map(([, from, to, code]) => ({ from, to, code: Number(code) }));
}

/**
 * Compare redirects with the paths a build will publish.
 * `hidden`: the source is a real page again. `dangling`: the target is gone.
 */
function checkStateRedirects(redirects, paths) {
    const published = new Set(paths);
    return {
        hidden: redirects.filter((r) => published.has(r.from)),
        dangling: redirects.filter((r) => !published.has(r.to)),
    };
}

module.exports = { readStateRedirects, checkStateRedirects };
