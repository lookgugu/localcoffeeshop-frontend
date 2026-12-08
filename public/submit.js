// Hard dep on enums + api-client — fail loud if missing
// (script order is enforced by the HTML).
if (!window.CoffeeShopEnums) {
    throw new Error('window.CoffeeShopEnums not loaded — check script order in HTML');
}
if (!window.ApiClient) {
    throw new Error('window.ApiClient not loaded — check script order in HTML');
}
const { stateName } = window.CoffeeShopEnums;
const api = window.ApiClient;

let states = new Set();

// Shops from the latest search, keyed by id, so a click can fill the update
// form from the API's own record (including its numeric id).
const searchResultsById = new Map();
let searchSeq = 0;
let searchController = null;
let searchTimer = null;
const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_LIMIT = 20;
const MIN_SEARCH_LENGTH = 2;

/**
 * Generate a fresh UUID-style idempotency key for a write request.
 * Prefers crypto.randomUUID (modern browsers); falls back to a v4-shaped
 * Math.random hex string for the few environments where it's missing.
 * One call → one key → one logical user-initiated submission.
 */
function generateIdempotencyKey() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    // Fallback: RFC4122 v4-shaped string (good enough for dedup)
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
        const r = (Math.random() * 16) | 0;
        const v = c === 'x' ? r : (r & 0x3) | 0x8;
        return v.toString(16);
    });
}

// Function to extract state code from filename
/**
 * Turn a failed submit into a message a visitor can act on. Prefers the
 * API's own message (e.g. "Community submissions are temporarily closed"),
 * which the client exposes as `serverMessage` on HTTP errors and as the
 * message of an envelope error; falls back to plain-English
 * text for rate limits and connection problems instead of "HTTP 503 for …".
 */
function submissionErrorMessage(error, fallback) {
    const { ApiHttpError, ApiEnvelopeError, ApiNetworkError, ApiTimeoutError } = api.errors;
    // 2xx with `{ success: false }`: the message is the server's own text.
    if (error instanceof ApiEnvelopeError) return error.message || fallback;
    if (error instanceof ApiHttpError) {
        if (error.serverMessage) return error.serverMessage;
        if (error.status === 429) {
            return 'Too many submissions from your connection. Please try again later.';
        }
        if (error.status === 503) {
            return 'Submissions are temporarily unavailable. Please try again later.';
        }
        return fallback;
    }
    if (error instanceof ApiNetworkError || error instanceof ApiTimeoutError) {
        return "We couldn't reach the server. Check your connection and try again.";
    }
    return fallback;
}

/**
 * Show one outcome for a form: hide the other message first, so a stale
 * success or error never sits next to the new one.
 */
function showFormMessage(shownId, hiddenId, text) {
    const hidden = document.getElementById(hiddenId);
    if (hidden) hidden.style.display = 'none';
    const shown = document.getElementById(shownId);
    if (!shown) return;
    if (text !== undefined) shown.textContent = text;
    shown.style.display = 'block';
}

/**
 * The API's search accepts letters, digits, spaces and - ' . , & only
 * (anything else is a 400). Fold accents ("Café" -> "Cafe") and turn other
 * characters into spaces so a visitor's natural spelling still searches.
 */
function normalizeSearchTerm(raw) {
    return String(raw || '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9\s\-'.,&]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100);
}

/**
 * Split an API address ("12 Main St, Suite 4, Austin, TX 78701, USA") into
 * street, city, state and ZIP. Returns null when the address doesn't end in
 * the usual "City, ST 12345" shape.
 */
function parseAddress(formattedAddress) {
    const text = String(formattedAddress || '');
    const re = /,\s*([^,]+?),\s*([A-Z]{2})\s+(\d{5})(?:-\d{4})?\s*(?:,|$)/g;
    let match = null;
    let m;
    while ((m = re.exec(text)) !== null) {
        match = m;
        re.lastIndex = m.index + 1;
    }
    if (!match) return null;
    return {
        street: text.slice(0, match.index).trim(),
        city: match[1].trim(),
        state: match[2],
        zip: match[3],
    };
}

function isValidShopId(id) {
    return /^\d+$/.test(String(id || ''));
}

/** Drop any queued or in-flight search, so its results never land later. */
function cancelPendingSearch() {
    clearTimeout(searchTimer);
    searchSeq++;
    if (searchController) searchController.abort();
    searchController = null;
}

function setUpdateSubmitEnabled(enabled) {
    const button = document.querySelector('#update-form button[type="submit"]');
    if (button) button.disabled = !enabled;
}

// Fill the state dropdowns from the API
async function loadStates() {
    try {
        // Fetch states from API
        const statesData = await api.get('/states');

        // Extract state codes (handle both shape `state_code` (new API) and
        // `state` (legacy)). Guard against non-array responses — a truthy
        // non-array (e.g. `{}`) would crash on `.forEach`.
        if (Array.isArray(statesData)) {
            statesData.forEach(entry => {
                const code = entry?.state_code || entry?.state;
                if (code) states.add(code);
            });
        }

        // Populate state dropdowns
        const stateDropdowns = document.querySelectorAll('#shop-state, #update-state, #search-state');
        stateDropdowns.forEach(dropdown => {
            Array.from(states).sort().forEach(stateCode => {
                const option = document.createElement('option');
                option.value = stateCode;
                option.textContent = stateName(stateCode);
                dropdown.appendChild(option);
            });
        });
    } catch (error) {
        console.error('Error loading coffee shops:', error);
    }
}

// Function to handle tab switching
function switchTab(tabId) {
    // Hide all tab contents
    document.querySelectorAll('.tab-content').forEach(content => {
        content.classList.remove('active');
    });

    // Deactivate all tabs
    document.querySelectorAll('.tab').forEach(tab => {
        tab.classList.remove('active');
    });

    // Activate selected tab and content
    document.querySelector(`.tab[data-tab="${tabId}"]`).classList.add('active');
    document.getElementById(`${tabId}-tab`).classList.add('active');

    // Reset forms when switching tabs
    resetForm('add-form');
    resetForm('update-form');
    document.getElementById('search-results').textContent = '';
    document.getElementById('search-shop').value = '';
}

// Function to reset a form
function resetForm(formId) {
    const form = document.getElementById(formId);
    form.reset();

    if (formId === 'update-form') {
        form.style.display = 'none';
        // form.reset() leaves hidden inputs alone, so clear the id explicitly.
        document.getElementById('shop-id').value = '';
        setUpdateSubmitEnabled(false);
        cancelPendingSearch();
        document.getElementById('search-results').textContent = '';
        document.getElementById('search-shop').value = '';
        searchResultsById.clear();
    }
}

// Function to create a search result item element
function createSearchItem(shop) {
    const div = document.createElement('div');
    div.className = 'search-item';
    div.setAttribute('data-id', shop.id || '');
    div.setAttribute('data-state', shop.state);

    const h3 = document.createElement('h3');
    h3.textContent = shop.displayName.text;
    div.appendChild(h3);

    const p = document.createElement('p');
    p.textContent = shop.formattedAddress;
    div.appendChild(p);

    return div;
}

function showSearchMessage(text) {
    const searchResults = document.getElementById('search-results');
    searchResults.textContent = '';
    const div = document.createElement('div');
    div.className = 'search-item search-message';
    div.textContent = text;
    searchResults.appendChild(div);
}

function renderSearchResults(shops, total) {
    const searchResults = document.getElementById('search-results');
    searchResults.textContent = '';
    searchResultsById.clear();

    if (shops.length === 0) {
        showSearchMessage('No coffee shops found');
        return;
    }

    shops.forEach(shop => {
        searchResultsById.set(String(shop.id), shop);
        const item = createSearchItem(shop);
        item.setAttribute('role', 'button');
        item.setAttribute('tabindex', '0');
        const pick = () => {
            const found = searchResultsById.get(item.getAttribute('data-id'));
            if (found) populateUpdateForm(found);
        };
        item.addEventListener('click', pick);
        item.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                pick();
            }
        });
        searchResults.appendChild(item);
    });

    if (total > shops.length) {
        const more = document.createElement('div');
        more.className = 'search-item search-message';
        more.textContent = `Showing ${shops.length} of ${total} matches. Add more of the name or pick a state to narrow it down.`;
        searchResults.appendChild(more);
    }
}

// Search the API for shops to update (on demand, not preloaded).
async function runShopSearch() {
    const term = normalizeSearchTerm(document.getElementById('search-shop').value);
    const stateSelect = document.getElementById('search-state');
    const state = stateSelect ? stateSelect.value : '';
    const seq = ++searchSeq;

    if (searchController) searchController.abort();
    searchController = null;

    if (term.length < MIN_SEARCH_LENGTH) {
        document.getElementById('search-results').textContent = '';
        searchResultsById.clear();
        return;
    }

    const controller = new AbortController();
    searchController = controller;
    try {
        const { data, metadata } = await api.get('/search', {
            query: { q: term, state, limit: SEARCH_LIMIT },
            signal: controller.signal,
            withMeta: true,
        });
        if (seq !== searchSeq) return; // a newer search has started
        const shops = (Array.isArray(data) ? data : []).filter(shop => shop && isValidShopId(shop.id));
        const total = metadata && metadata.pagination && Number(metadata.pagination.total);
        renderSearchResults(shops, Number.isFinite(total) ? total : shops.length);
    } catch (error) {
        if (seq !== searchSeq) return;
        if (error instanceof api.errors.ApiAbortedError) return;
        console.error('Error searching coffee shops:', error);
        searchResultsById.clear();
        const tooMany = error instanceof api.errors.ApiHttpError && error.status === 429;
        showSearchMessage(tooMany
            ? 'Too many searches from your connection. Please wait a minute and try again.'
            : "Search isn't available right now. Please try again in a moment.");
    } finally {
        if (searchController === controller) searchController = null;
    }
}

function searchCoffeeShops() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runShopSearch, SEARCH_DEBOUNCE_MS);
}

// Function to populate the update form
function populateUpdateForm(shop) {
    document.getElementById('shop-id').value = isValidShopId(shop.id) ? String(shop.id) : '';
    document.getElementById('update-name').value = shop.displayName.text;
    document.getElementById('update-state').value = shop.state || '';

    // Reset fields a previous selection may have filled
    ['update-city', 'update-zip', 'update-address', 'update-phone', 'update-website', 'update-description']
        .forEach(fieldId => { document.getElementById(fieldId).value = ''; });
    document.querySelectorAll('input[name="update-price-level"]').forEach(radio => { radio.checked = false; });

    const parts = parseAddress(shop.formattedAddress);
    if (parts) {
        document.getElementById('update-address').value = parts.street;
        document.getElementById('update-city').value = parts.city;
        document.getElementById('update-zip').value = parts.zip;
        if (!shop.state) document.getElementById('update-state').value = parts.state;
    } else {
        document.getElementById('update-address').value = shop.formattedAddress || '';
    }

    // Set other fields if available
    if (shop.phoneNumber) {
        document.getElementById('update-phone').value = shop.phoneNumber;
    }

    if (shop.website) {
        document.getElementById('update-website').value = shop.website;
    }

    if (shop.priceLevel) {
        const priceInput = document.querySelector(`#update-price-${shop.priceLevel.toLowerCase().replace('price_level_', '')}`);
        if (priceInput) {
            priceInput.checked = true;
        }
    }

    if (shop.description) {
        document.getElementById('update-description').value = shop.description;
    }

    // Show the form; it can only be sent for a real listing id
    setUpdateSubmitEnabled(isValidShopId(shop.id));
    document.getElementById('update-form').style.display = 'block';
}

// Function to handle form submission for adding a new coffee shop
async function handleAddSubmit(event) {
    event.preventDefault();

    const name = document.getElementById('shop-name').value;
    const state = document.getElementById('shop-state').value;
    const city = document.getElementById('shop-city').value;
    const address = document.getElementById('shop-address').value;
    const zip = document.getElementById('shop-zip').value;
    const phone = document.getElementById('shop-phone').value;
    const website = document.getElementById('shop-website').value;
    const description = document.getElementById('shop-description').value;

    // Get selected price level
    let priceLevel = '';
    const priceRadios = document.querySelectorAll('input[name="price-level"]');
    priceRadios.forEach(radio => {
        if (radio.checked) {
            priceLevel = radio.value;
        }
    });

    // Create formatted address
    const formattedAddress = `${address}, ${city}, ${stateName(state)} ${zip}`;

    // Create new coffee shop object
    const newShop = {
        id: Date.now().toString(), // Generate a unique ID
        displayName: { text: name },
        formattedAddress: formattedAddress,
        state: state,
        phoneNumber: phone,
        website: website,
        priceLevel: priceLevel,
        description: description
    };

    try {
        // Generate a fresh idempotency key for this submit attempt. ApiClient's
        // internal retries (on 5xx / timeout / network) will reuse the same
        // key; if the user submits again after a failure, that's a NEW intent
        // and gets a NEW key. Backend candidate #7 dedups on this header.
        const idempotencyKey = generateIdempotencyKey();

        await api.post('/coffee-shops', { shop: newShop }, { idempotencyKey });

        // Show success message
        showFormMessage('add-success', 'add-error');
        const successMessage = document.getElementById('add-success');

        // Reset form
        resetForm('add-form');

        // Hide success message after 3 seconds
        setTimeout(() => {
            successMessage.style.display = 'none';
        }, 3000);
    } catch (error) {
        console.error('Error adding coffee shop:', error);
        showFormMessage('add-error', 'add-success',
            submissionErrorMessage(error, 'Error adding coffee shop. Please try again.'));
    }
}

// Function to handle form submission for updating a coffee shop
async function handleUpdateSubmit(event) {
    event.preventDefault();

    const id = document.getElementById('shop-id').value;
    if (!isValidShopId(id)) {
        showFormMessage('update-error', 'update-success',
            'Search for the coffee shop and pick it from the results first.');
        return;
    }
    const name = document.getElementById('update-name').value;
    const state = document.getElementById('update-state').value;
    const city = document.getElementById('update-city').value;
    const address = document.getElementById('update-address').value;
    const zip = document.getElementById('update-zip').value;
    const phone = document.getElementById('update-phone').value;
    const website = document.getElementById('update-website').value;
    const description = document.getElementById('update-description').value;

    // Get selected price level
    let priceLevel = '';
    const priceRadios = document.querySelectorAll('input[name="update-price-level"]');
    priceRadios.forEach(radio => {
        if (radio.checked) {
            priceLevel = radio.value;
        }
    });

    // Create formatted address
    const formattedAddress = `${address}, ${city}, ${stateName(state)} ${zip}`;

    // Create updated coffee shop object
    const updatedShop = {
        id: Number(id),
        displayName: { text: name },
        formattedAddress: formattedAddress,
        state: state,
        phoneNumber: phone,
        website: website,
        priceLevel: priceLevel,
        description: description
    };

    try {
        // Fresh idempotency key per submit attempt (see add-handler for rationale).
        const idempotencyKey = generateIdempotencyKey();

        await api.put(`/coffee-shops/${id}`, { shop: updatedShop }, { idempotencyKey });

        // Show success message
        showFormMessage('update-success', 'update-error');
        const successMessage = document.getElementById('update-success');

        // Reset form
        resetForm('update-form');

        // Hide success message after 3 seconds
        setTimeout(() => {
            successMessage.style.display = 'none';
        }, 3000);
    } catch (error) {
        console.error('Error updating coffee shop:', error);
        showFormMessage('update-error', 'update-success',
            submissionErrorMessage(error, 'Error updating coffee shop. Please try again.'));
    }
}

// Initialize the page
document.addEventListener('DOMContentLoaded', () => {
    // Fill the state dropdowns
    loadStates();

    // Add tab switching functionality
    document.querySelectorAll('.tab').forEach(tab => {
        tab.addEventListener('click', () => {
            switchTab(tab.getAttribute('data-tab'));
        });
    });

    // Add search functionality
    document.getElementById('search-shop').addEventListener('input', searchCoffeeShops);
    const searchState = document.getElementById('search-state');
    if (searchState) searchState.addEventListener('change', searchCoffeeShops);
    setUpdateSubmitEnabled(false);

    // Add form submission handlers
    document.getElementById('add-form').addEventListener('submit', handleAddSubmit);
    document.getElementById('update-form').addEventListener('submit', handleUpdateSubmit);
});
