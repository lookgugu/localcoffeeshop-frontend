/**
 * Integration Tests — "Update a shop" tab (`public/submit.js`), issue #59.
 *
 * The tab used to filter an array nothing ever filled, so it never found a
 * shop and sent `PUT /coffee-shops/` with no id. It now searches the API on
 * demand and only submits for a real numeric shop id.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { http, HttpResponse } from 'msw';
import { server } from '../../helpers/mockApi.js';

import enums from '../../../public/enums.js';
import api from '../../../public/api-client.js';

const SUBMIT_HTML = readFileSync(
  resolve(__dirname, '../../../public/html/submit.html'),
  'utf8'
);

const BODY_MARKUP = SUBMIT_HTML
  .slice(SUBMIT_HTML.indexOf('<body>') + '<body>'.length, SUBMIT_HTML.indexOf('</body>'))
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');

const SHOPS = [
  {
    id: 9169,
    displayName: { text: 'Blue Bottle Coffee', languageCode: 'en' },
    formattedAddress: '8830 Washington Blvd Suite #103, Culver City, CA 90232, USA',
    priceLevel: 'PRICE_LEVEL_MODERATE',
    state: 'CA',
  },
  {
    id: 9521,
    displayName: { text: 'Blue Bottle Coffee', languageCode: 'en' },
    formattedAddress: '29 University Ave, Los Gatos, CA 95030, USA',
    priceLevel: 'PRICE_LEVEL_MODERATE',
    state: 'CA',
  },
];

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function type(value) {
  const input = document.getElementById('search-shop');
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function resultItems() {
  return [...document.querySelectorAll('#search-results .search-item[data-id]')];
}

describe('submit page — update tab search', () => {
  let searches;

  beforeAll(async () => {
    window.CoffeeShopEnums = enums;
    window.ApiClient = api;
    await import('../../../public/submit.js');
  });

  beforeEach(() => {
    searches = [];
    server.use(
      http.get('*/api/v1/states', () =>
        HttpResponse.json({ success: true, data: [{ state: 'CA' }, { state: 'TX' }] })
      ),
      http.get('*/api/v1/search', ({ request }) => {
        const url = new URL(request.url);
        searches.push(Object.fromEntries(url.searchParams));
        return HttpResponse.json({
          success: true,
          data: SHOPS,
          metadata: { pagination: { page: 1, limit: 20, total: 2 } },
        });
      })
    );
    document.body.innerHTML = BODY_MARKUP;
    document.dispatchEvent(new Event('DOMContentLoaded'));
  });

  afterAll(() => {
    delete window.CoffeeShopEnums;
    delete window.ApiClient;
  });

  it('searches the API by name and state and lists real shops', async () => {
    await waitFor(() => document.querySelectorAll('#search-state option').length > 1);
    document.getElementById('search-state').value = 'CA';
    type('Blue Bottle');

    await waitFor(() => resultItems().length === 2);
    expect(searches.at(-1)).toMatchObject({ q: 'Blue Bottle', state: 'CA' });
    expect(resultItems().map((el) => el.dataset.id)).toEqual(['9169', '9521']);
  });

  it('debounces typing into one request', async () => {
    type('Bl');
    type('Blu');
    type('Blue');
    await waitFor(() => resultItems().length === 2);
    expect(searches).toHaveLength(1);
    expect(searches[0].q).toBe('Blue');
  });

  it('folds accents and drops characters the API would reject', async () => {
    type('Café ☕ Olé');
    await waitFor(() => searches.length === 1);
    expect(searches[0].q).toBe('Cafe Ole');
  });

  it('does not search for a single character', async () => {
    type('B');
    await new Promise((r) => setTimeout(r, 450));
    expect(searches).toHaveLength(0);
  });

  it('keeps submit disabled until a shop is picked', () => {
    const button = document.querySelector('#update-form button[type="submit"]');
    expect(button.disabled).toBe(true);
  });

  it('fills the form from the picked shop and PUTs to its id', async () => {
    let put = null;
    server.use(
      http.put('*/api/v1/coffee-shops/:id', async ({ request, params }) => {
        put = { id: params.id, body: await request.json() };
        return HttpResponse.json({ success: true, data: { status: 'pending' } }, { status: 202 });
      })
    );

    type('Blue Bottle');
    await waitFor(() => resultItems().length === 2);
    resultItems()[0].click();

    expect(document.getElementById('shop-id').value).toBe('9169');
    expect(document.getElementById('update-address').value).toBe('8830 Washington Blvd Suite #103');
    expect(document.getElementById('update-city').value).toBe('Culver City');
    expect(document.getElementById('update-zip').value).toBe('90232');
    expect(document.getElementById('update-state').value).toBe('CA');
    expect(document.getElementById('update-price-moderate').checked).toBe(true);
    const button = document.querySelector('#update-form button[type="submit"]');
    expect(button.disabled).toBe(false);

    document.getElementById('update-website').value = 'https://bluebottlecoffee.com';
    document.getElementById('update-form')
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    const success = document.getElementById('update-success');
    await waitFor(() => success.style.display === 'block');
    expect(put.id).toBe('9169');
    expect(put.body.shop.website).toBe('https://bluebottlecoffee.com');
    expect(put.body.shop.state).toBe('CA');
  });

  it('refuses to submit without a picked shop', async () => {
    let calls = 0;
    server.use(http.put('*/api/v1/coffee-shops/*', () => { calls++; return HttpResponse.json({ success: true }); }));
    document.getElementById('update-form')
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const error = document.getElementById('update-error');
    expect(error.style.display).toBe('block');
    expect(error.textContent).toMatch(/pick it from the results/);
    expect(calls).toBe(0);
  });

  it('drops an in-flight search when the form is reset', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    server.use(
      http.get('*/api/v1/search', async () => {
        await gate;
        return HttpResponse.json({ success: true, data: SHOPS, metadata: { pagination: { total: 2 } } });
      })
    );
    type('Blue Bottle');
    await new Promise((r) => setTimeout(r, 400)); // past the debounce: request in flight
    document.querySelector('.tab[data-tab="add"]').click();
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(resultItems()).toHaveLength(0);
    expect(document.getElementById('search-results').textContent).toBe('');
  });

  it('drops a queued (debounced) search when the form is reset', async () => {
    type('Blue Bottle');
    document.querySelector('.tab[data-tab="add"]').click();
    await new Promise((r) => setTimeout(r, 450));
    expect(searches).toHaveLength(0);
    expect(resultItems()).toHaveLength(0);
  });

  it('says so when nothing matches', async () => {
    server.use(
      http.get('*/api/v1/search', () =>
        HttpResponse.json({ success: true, data: [], metadata: { pagination: { total: 0 } } })
      )
    );
    type('Nowhere Beans');
    await waitFor(() => /No coffee shops found/.test(document.getElementById('search-results').textContent));
  });

  it('explains a rate limit instead of failing silently', async () => {
    server.use(
      http.get('*/api/v1/search', () => new HttpResponse('{}', { status: 429 }))
    );
    const err = console.error;
    console.error = () => {};
    try {
      type('Blue Bottle');
      await waitFor(() => /Too many searches/.test(document.getElementById('search-results').textContent), 5000);
    } finally {
      console.error = err;
    }
  });
});
