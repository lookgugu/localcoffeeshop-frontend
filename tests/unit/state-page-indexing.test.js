/**
 * The interactive state view (/html/state.html?code=XX) fills itself in from
 * the API after load, so crawlers often saw it empty or rate-limited and
 * Search Console reported it as a soft 404. It ships noindex, and internal
 * links point at the prerendered static pages instead.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const read = (p) => fs.readFileSync(path.join(__dirname, '../../public/html', p), 'utf8');

describe('state page indexing', () => {
  it('ships state.html as noindex, follow in its static markup', () => {
    const html = read('state.html');
    expect(html).toContain('<meta name="robots" content="noindex, follow">');
    expect(html).not.toContain('content="index, follow"');
  });

  it('has no rel="canonical", which would conflict with noindex', () => {
    expect(read('state.html')).not.toContain('rel="canonical"');
  });

  it('links the 404 page to static state pages, not the interactive view', () => {
    const html = read('404.html');
    expect(html).not.toContain('/html/state.html?code=');
    expect(html).toContain('href="/pages/states/california.html"');
    expect(html).toContain('href="/pages/states/new-york.html"');
  });
});
