// Coffee Shop Directory Application
// Wrapped in IIFE to avoid global namespace pollution
(function() {
    'use strict';

    // ============================================================================
    // CONSTANTS (uses shared enums from enums.js)
    // ============================================================================

    // Hard dep on enums + skeleton + api-client + store — fail loud
    // if any are missing instead of silently falling back. They're bundled
    // ahead of this file in /dist/app.bundle.min.js (scripts/build-js.cjs).
    if (!window.CoffeeShopEnums) {
        throw new Error('window.CoffeeShopEnums not loaded — check script order in HTML');
    }
    if (!window.CoffeeShopSkeleton) {
        throw new Error('window.CoffeeShopSkeleton not loaded — check script order in HTML');
    }
    if (!window.ApiClient) {
        throw new Error('window.ApiClient not loaded — check script order in HTML');
    }
    if (!window.CoffeeShopStore) {
        throw new Error('window.CoffeeShopStore not loaded — check script order in HTML');
    }
    if (!window.CoffeeShopActions) {
        throw new Error('window.CoffeeShopActions not loaded — check script order in HTML');
    }
    const Enums = window.CoffeeShopEnums;
    const { stateName, isStateCode, Price } = Enums;
    const { createSkeletonItem } = window.CoffeeShopSkeleton;
    const api = window.ApiClient;
    const { ApiHttpError, ApiNetworkError, ApiTimeoutError } = api.errors;
    const { createStore } = window.CoffeeShopStore;
    const { createShopActions } = window.CoffeeShopActions;

    const CONSTANTS = {
        // Performance Settings
        SEARCH_DEBOUNCE_MS: 300,

        // Pagination
        // Shops revealed per render/"Load More" click (client-side batches).
        SEARCH_RESULTS_PER_PAGE: 50,
        LOAD_MORE_BATCH_SIZE: 50,
        // Shops requested per /search API page (API default 100, max 500).
        // "Load More" reveals already-fetched shops first and only requests
        // the next API page once those run out.
        SEARCH_API_PAGE_SIZE: 100,
        NEARBY_LIMIT: 50, // shops returned by "Find Near Me" (API max 100)
        KM_PER_MILE: 1.609344,
        // Pages to skip past when a whole API page fails validation.
        MAX_SKIPPED_PAGES: 3,

        // Network Settings
        INIT_TIMEOUT_MS: 30000   // 30 second timeout for full initialization
    };

    // ============================================================================
    // STATE — explicit pub/sub Store (ADR-0001)
    // ============================================================================

    // The store owns what the rest of the app reacts to. Renderers
    // subscribe per-key; mutations go through store.update / store.set.
    //   - availableStates: index of state codes/counts shown on the grid
    //   - lastSearchResults: most recent search result, null before the first
    //     search: { shops, total, page, hasNext, rejected, query } where
    //     `shops` is the first API page (valid shops only), `total`/`hasNext`
    //     come from the API's pagination metadata, `rejected` counts invalid
    //     records dropped from the page and `query` is the search that
    //     produced it.
    //   - loadMoreState: pagination cursor for the search-results list:
    //     every shop fetched so far, how many are rendered, and the API
    //     cursor (page, hasNext, total, query) plus an in-flight flag.
    //     `total` is the displayed total: the server count minus `rejected`
    //     (invalid + duplicate records), or exactly the loaded count once
    //     there are no more pages.
    const EMPTY_LOAD_MORE_STATE = Object.freeze({
        shops: [],
        currentlyShowing: 0,
        total: 0,
        rejected: 0,
        page: 0,
        hasNext: false,
        query: null,
        loading: false
    });
    const store = createStore({
        availableStates: [],
        lastSearchResults: null,
        loadMoreState: EMPTY_LOAD_MORE_STATE
    });

    // Rendering concerns — local to the view layer, NOT in the store.
    // The original `state` object conflated these with real app state;
    // they are debounce timers, layout memos, and DOM-ref caches that no
    // subscriber ever needs to react to.
    let searchTimeout = null;   // debounce timer for the search input
    let resizeTimeout = null;   // debounce timer for window resize
    let gridColumns = null;     // cached column count for keyboard nav
    // Request-generation token for search: bumped whenever a new search (or
    // "near me" lookup) starts. Every async search request captures it and
    // drops its response if it changed, so a slow response for an old search
    // can never render into a newer one.
    let searchGeneration = 0;
    const resultsElements = []; // DOM nodes accumulated during render
    const dom = {               // cached element references
        searchResultsContainer: null,
        stateGrid: null,
        searchInput: null,
        stateFilter: null,
        priceFilter: null,
        findNearMe: null
    };

    // ============================================================================
    // ERROR HANDLING
    // ============================================================================

    function handleError(error, context = '') {
        console.error(`Error in ${context}:`, error);

        // Log to external service in production
        if (window.location.hostname !== 'localhost') {
            // Could integrate with error tracking service here
            // Example: Sentry.captureException(error);
        }

        return {
            success: false,
            error: error.message || 'An unexpected error occurred'
        };
    }

    function showUserError(message) {
        // Display error to user
        const errorDiv = document.createElement('div');
        errorDiv.className = 'error-message';
        errorDiv.textContent = message;
        errorDiv.style.cssText = 'background: #fee; border: 1px solid #fcc; padding: 10px; margin: 10px 0; border-radius: 4px; color: #c33;';

        // Insert at top of container
        const container = document.querySelector('.container');
        if (container && container.firstChild) {
            container.insertBefore(errorDiv, container.firstChild);
        }

        // Auto-remove after 5 seconds
        setTimeout(() => errorDiv.remove(), 5000);
    }

    // ============================================================================
    // UTILITY FUNCTIONS
    // ============================================================================
    // Note: stateName, Price.fromKey/.average/.averageFromNumeric come from
    // window.CoffeeShopEnums (loaded by enums.js before this script).

    // ============================================================================
    // API RESPONSE VALIDATION
    // ============================================================================
    // Note: envelope unwrap + retry + timeout live in ApiClient (api-client.js).
    // These local helpers only validate the *shape* of the unwrapped data.

    /**
     * Validates a shop object has required properties
     * @param {Object} shop - Shop object to validate
     * @returns {boolean}
     */
    function isValidShop(shop) {
        return shop &&
            typeof shop === 'object' &&
            shop.displayName &&
            typeof shop.displayName.text === 'string';
    }

    /**
     * Validates a state info object has required properties
     * @param {Object} stateInfo - State info object to validate
     * @returns {boolean}
     */
    function isValidStateInfo(stateInfo) {
        return stateInfo &&
            typeof stateInfo === 'object' &&
            typeof stateInfo.state_code === 'string' &&
            typeof stateInfo.shop_count === 'number';
    }

    // ============================================================================
    // API FUNCTIONS
    // ============================================================================

    // Static state directory, prerendered at build time: works without the API.
    const STATIC_DIRECTORY_URL = '/pages/states/';

    /**
     * User-facing explanation for a failed initial load, from the ApiClient
     * error type. Only a 5xx is described as a server problem; a 429 is a
     * rate limit (often a shared network, #24), and a network error is
     * "offline" only when the browser says so.
     */
    function describeLoadFailure(error) {
        if (error instanceof ApiHttpError && error.status === 429) {
            return 'Too many requests are reaching the directory from your network right now. Please wait a minute, then try again.';
        }
        if (error instanceof ApiHttpError && error.status >= 500) {
            return `The directory server had a problem (HTTP ${error.status}). Please try again in a few minutes.`;
        }
        if (error instanceof ApiNetworkError || error instanceof ApiTimeoutError) {
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                return 'You appear to be offline. Reconnect to the internet, then try again.';
            }
            return error instanceof ApiTimeoutError
                ? 'The directory server took too long to respond. Please try again.'
                : 'We couldn\'t reach the directory server. Check your connection, then try again.';
        }
        return 'The directory server sent a response we couldn\'t use. Please try again.';
    }

    /** Search and filters, which all need the API. */
    function apiControls() {
        return [dom.searchInput, dom.stateFilter, dom.priceFilter].filter(Boolean);
    }

    function setControlsAvailable(available) {
        apiControls().forEach(el => {
            el.disabled = !available;
            if (available) {
                el.removeAttribute('aria-disabled');
                el.removeAttribute('aria-describedby');
            } else {
                el.setAttribute('aria-disabled', 'true');
                el.setAttribute('aria-describedby', 'serverStatusMessage');
            }
        });
    }

    /** Link to the static state directory, the API-independent fallback. */
    function createDirectoryLink() {
        const link = document.createElement('a');
        link.href = STATIC_DIRECTORY_URL;
        link.textContent = 'Browse the state directory';
        return link;
    }

    /**
     * Fill #serverStatus (role=alert) with the cause, a "Try again" button and
     * the static-directory link. Built once and reused, so retries never add
     * a second button or listener.
     */
    function showDirectoryUnavailable(message) {
        setControlsAvailable(false);

        const serverStatus = document.getElementById('serverStatus');
        if (serverStatus) {
            let messageEl = document.getElementById('serverStatusMessage');
            if (!messageEl) {
                serverStatus.replaceChildren();
                messageEl = document.createElement('p');
                messageEl.id = 'serverStatusMessage';
                serverStatus.appendChild(messageEl);

                const actions = document.createElement('p');
                actions.className = 'server-status-actions';
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = 'retry-button';
                retry.textContent = 'Try again';
                retry.addEventListener('click', retryDirectoryLoad);
                actions.appendChild(retry);
                actions.appendChild(document.createTextNode(' or '));
                actions.appendChild(createDirectoryLink());
                actions.appendChild(document.createTextNode(' (works without live search).'));
                serverStatus.appendChild(actions);
            }
            messageEl.textContent = `Search and filters are unavailable. ${message}`;
            const retry = serverStatus.querySelector('.retry-button');
            retry.disabled = false;
            retry.textContent = 'Try again';
            serverStatus.style.display = 'block';
        }

        if (dom.stateGrid) {
            const errorDiv = document.createElement('div');
            errorDiv.className = 'error';
            errorDiv.appendChild(document.createTextNode('The live state list couldn\'t be loaded. '));
            errorDiv.appendChild(createDirectoryLink());
            errorDiv.appendChild(document.createTextNode(' instead.'));
            dom.stateGrid.replaceChildren(errorDiv);
        }
    }

    function showDirectoryAvailable() {
        setControlsAvailable(true);
        const serverStatus = document.getElementById('serverStatus');
        if (serverStatus) {
            serverStatus.style.display = 'none';
        }
    }

    async function initializeStateList() {
        const data = await api.get('/states');

        if (!Array.isArray(data)) {
            throw new Error('Invalid data format: expected array');
        }

        // Build a sorted-by-code list of state metadata. Sort eagerly so we
        // write the final shape to the store exactly once.
        const availableStates = data
            .filter(isValidStateInfo)
            .map(stateInfo => ({
                code: stateInfo.state_code,
                shopCount: stateInfo.shop_count,
                avgPriceLevel: stateInfo.avg_price_level,
                loaded: false
            }))
            .sort((a, b) => a.code.localeCompare(b.code));

        store.set('availableStates', availableStates);

        // Add states to filter dropdown, replacing any from an earlier load
        // (keeps the "All States" option).
        dom.stateFilter.querySelectorAll('option:not([value=""])').forEach(o => o.remove());
        availableStates.forEach(stateInfo => {
            const option = document.createElement('option');
            option.value = stateInfo.code;
            option.textContent = stateName(stateInfo.code);
            dom.stateFilter.appendChild(option);
        });
    }

    /**
     * Initial data load: the state list. On failure the page explains why and
     * offers a retry (#25). Returns true on success. No separate /health call
     * first: /states fails the same ways, and the extra cross-origin round
     * trip delayed the grid by one mobile RTT.
     */
    async function loadDirectory() {
        try {
            await initializeStateList();
        } catch (error) {
            handleError(error, 'loadDirectory');
            showDirectoryUnavailable(describeLoadFailure(error));
            return false;
        }
        showDirectoryAvailable();
        return true;
    }

    let retrying = false;
    async function retryDirectoryLoad(event) {
        if (retrying) return;
        retrying = true;
        const button = event && event.currentTarget;
        if (button) {
            button.disabled = true;
            button.textContent = 'Trying again...';
        }
        try {
            if (await loadDirectory()) loadURLParams();
        } finally {
            retrying = false;
        }
    }

    // ============================================================================
    // DOM MANIPULATION
    // ============================================================================

    /**
     * Slug of a state's prerendered static page, e.g. 'NY' -> 'new-york'.
     * Same as stateSlug() in scripts/prerender-states.cjs and
     * public/html/state.js; the grid links there so the homepage passes
     * crawlers to the canonical state pages (#26).
     */
    function stateSlug(stateCode) {
        return stateName(stateCode)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
    }

    function createStateGrid() {
        if (!dom.stateGrid) return;

        dom.stateGrid.replaceChildren();

        const fragment = document.createDocumentFragment();

        store.get('availableStates').forEach(stateInfo => {
            const stateCard = document.createElement('div');
            stateCard.className = 'state-card';
            stateCard.id = `state-card-${stateInfo.code}`;
            stateCard.setAttribute('role', 'gridcell');

            const link = document.createElement('a');
            link.href = `/pages/states/${stateSlug(stateInfo.code)}.html`;
            link.setAttribute('aria-label', `${stateName(stateInfo.code)}: ${stateInfo.shopCount} coffee shops`);

            const h2 = document.createElement('h2');
            h2.textContent = stateName(stateInfo.code);

            const p1 = document.createElement('p');
            p1.textContent = `${stateInfo.shopCount} coffee shops`;

            const p2 = document.createElement('p');
            p2.textContent = `Avg. price: ${Price.averageFromNumeric(stateInfo.avgPriceLevel).label}`;

            link.appendChild(h2);
            link.appendChild(p1);
            link.appendChild(p2);
            stateCard.appendChild(link);

            // Do not eagerly load every state's detail page from the homepage.
            // The /states response already contains the counts/average price
            // needed for these cards. Fetching /states/:code for every card on
            // first paint creates a client-side thundering herd (50+ API calls,
            // ~1MB JSON) and makes the site feel slow. Detail data is fetched
            // only when the visitor opens a state page.
            fragment.appendChild(stateCard);
        });

        dom.stateGrid.appendChild(fragment);
    }

    function createShopElement(shop) {
        const item = document.createElement('li');
        item.className = 'coffee-item';

        const name = document.createElement('h3');
        name.textContent = shop.displayName?.text || 'Unknown';
        item.appendChild(name);

        if (shop.formattedAddress) {
            const address = document.createElement('p');
            address.textContent = shop.formattedAddress;
            item.appendChild(address);
        }

        const stateTag = document.createElement('p');
        stateTag.className = 'state-tag';
        stateTag.textContent = stateName(shop.state);
        item.appendChild(stateTag);

        if (typeof shop.distanceKm === 'number' && Number.isFinite(shop.distanceKm)) {
            const distance = document.createElement('p');
            distance.className = 'distance';
            distance.textContent = formatDistance(shop.distanceKm);
            item.appendChild(distance);
        }

        if (shop.priceLevel) {
            const priceInfo = Price.fromKey(shop.priceLevel);
            const priceLabel = priceInfo.label.toLowerCase();
            const price = document.createElement('span');
            price.className = `price-level ${priceInfo.cssClass}`;
            price.textContent = priceLabel;
            // Add aria-label for screen readers since visual styling conveys meaning
            price.setAttribute('aria-label', `Price level: ${priceLabel}`);
            item.appendChild(price);
        }

        // Directions (and the shop's website, when the API has a safe one).
        const actions = createShopActions(document, shop);
        if (actions) item.appendChild(actions);

        return item;
    }

    /** Format a distance in km for US readers: 0.3 -> "0.2 mi away". */
    function formatDistance(km) {
        const miles = km * 0.621371;
        return `${miles < 10 ? miles.toFixed(1) : Math.round(miles)} mi away`;
    }

    /**
     * Render a fresh search result. `results` is the lastSearchResults value:
     * { shops, total, page, hasNext, query }. Renders the first client-side
     * batch; the count line and "Load More" button are drawn by
     * renderSearchPagination from loadMoreState.
     */
    function displayResults(results) {
        if (!dom.searchResultsContainer || results == null) return;
        // Only nearby results come with the map and distance controls.
        if (!results.nearby) hideNearbyPanel();
        const { shops, total, page, hasNext, query } = results;
        const rejected = results.rejected || 0;

        dom.searchResultsContainer.replaceChildren();
        resultsElements.length = 0;
        store.set('loadMoreState', EMPTY_LOAD_MORE_STATE);

        const header = document.createElement('h2');
        header.textContent = 'Search Results';
        dom.searchResultsContainer.appendChild(header);

        if (shops.length === 0) {
            const noResults = document.createElement('div');
            noResults.className = 'no-results';
            noResults.textContent = 'No coffee shops found';
            dom.searchResultsContainer.appendChild(noResults);
            return;
        }

        // Polite live region: "Showing X of Y" updates are announced as more load.
        const resultCount = document.createElement('p');
        resultCount.className = 'result-count';
        resultCount.setAttribute('role', 'status');
        resultCount.setAttribute('aria-live', 'polite');
        dom.searchResultsContainer.appendChild(resultCount);

        const fragment = document.createDocumentFragment();
        const shopsToRender = shops.slice(0, CONSTANTS.SEARCH_RESULTS_PER_PAGE);

        shopsToRender.forEach(shop => {
            const item = createShopElement(shop);
            resultsElements.push(item);
            fragment.appendChild(item);
        });

        dom.searchResultsContainer.appendChild(fragment);

        // Persist the pagination cursor; renderSearchPagination draws the
        // count line and (if anything is left) the Load More button.
        store.set('loadMoreState', {
            shops,
            currentlyShowing: shopsToRender.length,
            total: reconcileTotal(total, rejected, shops.length, hasNext),
            rejected,
            page,
            hasNext,
            query,
            loading: false
        });

        // Move focus to results for screen reader users
        dom.searchResultsContainer.setAttribute('tabindex', '-1');
        dom.searchResultsContainer.focus();
    }

    /**
     * Total to display for a result set. The server's count includes records
     * we drop (invalid shape, duplicates across pages), so subtract those; and
     * once there are no more pages the total is exactly what was loaded, so
     * the final state never shows a phantom remainder.
     */
    function reconcileTotal(serverTotal, rejected, loaded, hasNext) {
        if (!hasNext) return loaded;
        return Math.max(serverTotal - rejected, loaded);
    }

    /** Format a count for display: 2560 -> "2,560". */
    function formatCount(n) {
        return Number(n).toLocaleString('en-US');
    }

    /**
     * Draw the result-count line ("Showing X of Y" / "N found") and the Load
     * More button from the pagination cursor.
     * Triggered by store.subscribe('loadMoreState', renderSearchPagination).
     */
    function renderSearchPagination(state) {
        const container = dom.searchResultsContainer;
        if (!container) return;
        if (!state.shops.length) {
            // Cursor dropped (results superseded): don't leave a dead button.
            const stale = container.querySelector('.load-more');
            if (stale) stale.remove();
            return;
        }

        const { currentlyShowing, total, hasNext, loading } = state;

        const resultCount = container.querySelector('.result-count');
        if (resultCount) {
            resultCount.textContent = currentlyShowing < total
                ? `Showing ${formatCount(currentlyShowing)} of ${formatCount(total)}`
                : `${formatCount(total)} found`;
        }

        let loadMoreButton = container.querySelector('.load-more');
        const hasMore = currentlyShowing < state.shops.length || hasNext;
        if (!hasMore) {
            if (loadMoreButton) loadMoreButton.remove();
            return;
        }

        if (!loadMoreButton) {
            loadMoreButton = document.createElement('button');
            loadMoreButton.type = 'button';
            loadMoreButton.className = 'load-more';
            // No individual click handler - uses event delegation
            container.appendChild(loadMoreButton);
        }

        const remaining = Math.max(total - currentlyShowing, state.shops.length - currentlyShowing, 0);
        const nextBatch = Math.min(CONSTANTS.LOAD_MORE_BATCH_SIZE, remaining);
        loadMoreButton.disabled = loading;
        if (loading) {
            loadMoreButton.textContent = 'Loading...';
            loadMoreButton.setAttribute('aria-label', 'Loading more results');
        } else {
            loadMoreButton.textContent = `Load More (${formatCount(remaining)} remaining)`;
            loadMoreButton.setAttribute('aria-label', `Load ${formatCount(nextBatch)} more results, ${formatCount(remaining)} remaining`);
        }
    }

    /**
     * "Load More": reveal the next client-side batch. When every fetched shop
     * is already shown and the API has more pages, fetch the next page first.
     */
    async function loadMoreResults() {
        let state = store.get('loadMoreState');
        if (!state.shops.length || state.loading) return;

        if (state.currentlyShowing >= state.shops.length) {
            if (!state.hasNext) return;
            const query = state.query;
            const generation = searchGeneration;
            // Superseded if a newer search started (generation bumped) or the
            // cursor now belongs to different results.
            const isStale = () => generation !== searchGeneration
                || store.get('loadMoreState').query !== query;
            store.update('loadMoreState', prev => ({ ...prev, loading: true }));
            let next;
            try {
                next = await fetchSearchPages(query, state.page + 1);
            } catch (error) {
                // A newer search replaced these results; drop the stale outcome.
                if (isStale()) return;
                handleError(error, 'loadMoreResults');
                store.update('loadMoreState', prev => ({ ...prev, loading: false }));
                showUserError('Failed to load more coffee shops. Please try again.');
                return;
            }
            if (isStale()) return;
            store.update('loadMoreState', prev => {
                // Skip shops already fetched (data can shift between page requests).
                const seen = new Set(prev.shops.map(s => s.id).filter(id => id != null));
                const fresh = next.shops.filter(s => s.id == null || !seen.has(s.id));
                const shops = prev.shops.concat(fresh);
                // Records the server counted but we won't show: invalid ones
                // (dropped in fetchSearchPage) plus duplicates skipped here.
                const rejected = prev.rejected + next.rejected + (next.shops.length - fresh.length);
                // An empty page can't make progress; stop offering more.
                const hasMorePages = next.hasNext && (next.shops.length + next.rejected) > 0;
                return {
                    ...prev,
                    shops,
                    page: next.page,
                    hasNext: hasMorePages,
                    total: reconcileTotal(next.total, rejected, shops.length, hasMorePages),
                    rejected,
                    loading: false
                };
            });
            state = store.get('loadMoreState');
            if (state.currentlyShowing >= state.shops.length) return;
        }

        const { shops, currentlyShowing } = state;
        const nextBatch = Math.min(currentlyShowing + CONSTANTS.LOAD_MORE_BATCH_SIZE, shops.length);
        const additionalShops = shops.slice(currentlyShowing, nextBatch);

        const fragment = document.createDocumentFragment();
        const newItems = additionalShops.map(shop => {
            const item = createShopElement(shop);
            resultsElements.push(item);
            fragment.appendChild(item);
            return item;
        });

        const loadMoreButton = dom.searchResultsContainer.querySelector('.load-more');
        dom.searchResultsContainer.insertBefore(fragment, loadMoreButton);

        // Advance the pagination cursor (new object reference → subscribers notified).
        store.update('loadMoreState', prev => ({ ...prev, currentlyShowing: nextBatch }));

        // Continue from the first new result for keyboard / screen reader users.
        if (newItems.length) {
            newItems[0].setAttribute('tabindex', '-1');
            newItems[0].focus();
        }
    }

    /**
     * Create a skeleton loading card element
     * @returns {HTMLElement}
     */
    function createSkeletonCard() {
        const card = document.createElement('div');
        card.className = 'skeleton-card';
        card.setAttribute('aria-hidden', 'true');

        const title = document.createElement('div');
        title.className = 'skeleton skeleton-title';
        card.appendChild(title);

        const text = document.createElement('div');
        text.className = 'skeleton skeleton-text';
        card.appendChild(text);

        const textShort = document.createElement('div');
        textShort.className = 'skeleton skeleton-text-short';
        card.appendChild(textShort);

        return card;
    }

    // Note: createSkeletonItem is imported from window.CoffeeShopSkeleton (skeleton.js)

    function showLoadingState() {
        if (!dom.searchResultsContainer) return;

        dom.searchResultsContainer.style.display = 'block';
        dom.searchResultsContainer.replaceChildren();

        const h2 = document.createElement('h2');
        h2.textContent = 'Search Results';
        dom.searchResultsContainer.appendChild(h2);

        // Add accessible loading announcement
        const srText = document.createElement('p');
        srText.className = 'visually-hidden';
        srText.setAttribute('role', 'status');
        srText.setAttribute('aria-live', 'polite');
        srText.textContent = 'Loading search results...';
        dom.searchResultsContainer.appendChild(srText);

        // Show skeleton loading items
        const fragment = document.createDocumentFragment();
        for (let i = 0; i < 5; i++) {
            fragment.appendChild(createSkeletonItem());
        }
        dom.searchResultsContainer.appendChild(fragment);

        if (dom.stateGrid) {
            dom.stateGrid.style.display = 'none';
        }
    }

    function hideLoadingState() {
        // Remove spinner loading
        const loading = dom.searchResultsContainer?.querySelector('.loading');
        if (loading) {
            loading.remove();
        }
        // Remove skeleton items
        const skeletons = dom.searchResultsContainer?.querySelectorAll('.skeleton-item');
        if (skeletons) {
            skeletons.forEach(s => s.remove());
        }
        // Remove loading announcement
        const srText = dom.searchResultsContainer?.querySelector('.visually-hidden[role="status"]');
        if (srText) {
            srText.remove();
        }
    }

    /**
     * Restores the state grid visibility after search error
     * Shows the state grid so users can still browse by state
     */
    function restoreStateGridVisibility() {
        if (dom.stateGrid) {
            dom.stateGrid.style.display = 'grid';
        }
    }

    // ============================================================================
    // SEARCH FUNCTIONALITY
    // ============================================================================

    function debounceSearch() {
        if (searchTimeout) {
            clearTimeout(searchTimeout);
        }
        // The inputs changed, so the shown results are about to be replaced:
        // invalidate in-flight requests now, not after the debounce (#39), or
        // a "Load More" page landing in the meantime would append the old
        // query's shops and move focus.
        startNewSearchGeneration();
        searchTimeout = setTimeout(() => {
            searchCoffeeShops().catch(err =>
                handleError(err, 'debounceSearch')
            );
        }, CONSTANTS.SEARCH_DEBOUNCE_MS);
    }

    /**
     * Fetch one page of /search for `query` ({q, state, price}).
     * Returns { shops, total, page, hasNext }; total/hasNext come from the
     * API's pagination metadata (a response without it is a single page).
     */
    async function fetchSearchPage(query, page) {
        const result = await api.get('/search', {
            query: { ...query, page, limit: CONSTANTS.SEARCH_API_PAGE_SIZE },
            withMeta: true,
        });
        // An older cached ApiClient (pre-withMeta) returns the bare array;
        // treat that as a single page with no pagination metadata.
        const { data, metadata } = Array.isArray(result)
            ? { data: result, metadata: null }
            : (result || {});

        if (!Array.isArray(data)) {
            throw new Error('Invalid data format: expected array');
        }

        // Filter out invalid shop entries
        const shops = data.filter(isValidShop);
        // How many records the server sent (and counted in its total) that we dropped.
        const rejected = data.length - shops.length;
        const p = metadata && metadata.pagination;
        if (p && typeof p.total === 'number') {
            return { shops, total: p.total, page: p.page || page, hasNext: Boolean(p.hasNext), rejected };
        }
        return { shops, total: shops.length, page, hasNext: false, rejected };
    }

    /**
     * Start a new search generation: invalidates in-flight requests for the
     * previous search and drops its pagination cursor (its results are about
     * to be replaced). Returns the new generation.
     */
    function startNewSearchGeneration() {
        searchGeneration += 1;
        store.set('loadMoreState', EMPTY_LOAD_MORE_STATE);
        return searchGeneration;
    }

    /**
     * Fetch pages of /search starting at `startPage`, skipping forward past
     * pages whose records were all rejected by isValidShop while the API says
     * more pages exist, so a wholly-invalid page doesn't end the results.
     * Bounded to MAX_SKIPPED_PAGES extra requests. Returns the same shape as
     * fetchSearchPage, with `page` = the last page fetched and `rejected`
     * summed over every page fetched.
     */
    async function fetchSearchPages(query, startPage) {
        let result = await fetchSearchPage(query, startPage);
        let rejected = result.rejected;
        for (let skipped = 0;
            skipped < CONSTANTS.MAX_SKIPPED_PAGES
                && result.shops.length === 0 && result.rejected > 0 && result.hasNext;
            skipped++) {
            result = await fetchSearchPage(query, result.page + 1);
            rejected += result.rejected;
        }
        return { ...result, rejected };
    }

    /**
     * @param {{ initial?: boolean }} [options] `initial` marks the search run
     *   for a deep link (?q=/state=/price= on page load): it still searches
     *   and renders, but is NOT counted as a person searching.
     */
    async function searchCoffeeShops({ initial = false } = {}) {
        const searchTerm = dom.searchInput?.value || '';
        const selectedState = dom.stateFilter?.value || '';
        const selectedPrice = dom.priceFilter?.value || '';

        // A new search supersedes every in-flight request for the old one
        // (its first page or a "Load More" page) and its pagination cursor.
        const generation = startNewSearchGeneration();
        // A text search leaves nearby mode on every path (results, cleared
        // fields, failure), so the map and distance chips go too.
        hideNearbyPanel();

        // Mirror only the categorical filters to the URL. The search text is
        // never written there: GA reads page_location on history changes and
        // its site-search detection reports ?q= (see url-privacy.js).
        updateURLParams({ state: selectedState, price: selectedPrice });

        if (!searchTerm && !selectedState && !selectedPrice) {
            if (dom.searchResultsContainer) {
                dom.searchResultsContainer.style.display = 'none';
            }
            if (dom.stateGrid) {
                dom.stateGrid.style.display = 'grid';
            }
            return;
        }

        showLoadingState();

        try {
            const query = { q: searchTerm, state: selectedState, price: selectedPrice };
            const result = await fetchSearchPages(query, 1);
            // An even newer search started while this one was in flight.
            if (generation !== searchGeneration) return;

            hideLoadingState();
            // The 'lastSearchResults' subscriber (createStore wiring in initialize)
            // calls displayResults — no explicit call needed here.
            store.set('lastSearchResults', { ...result, query });
            if (initial) rememberSearch(query); else trackSearch(query, result.total);
        } catch (error) {
            if (generation !== searchGeneration) return;
            hideLoadingState();
            handleError(error, 'searchCoffeeShops');

            // Hide search results and restore state grid so users can still browse
            if (dom.searchResultsContainer) {
                dom.searchResultsContainer.style.display = 'none';
            }
            restoreStateGridVisibility();

            showUserError('Failed to search coffee shops. Please try again.');
        }
    }

    // ============================================================================
    // FIND NEAR ME — list, map and distance filter (#30)
    // ============================================================================

    // The last nearby result: { origin: {lat, lon}, shops, radiusMi }. Kept
    // so the distance chips can re-filter without another request.
    let nearby = null;
    // Map center after the visitor pans, offered as "Search this area".
    let pendingAreaCenter = null;
    // Created on first use; null if the map module didn't load.
    let nearbyMap = null;

    async function findNearbyShops() {
        if (!navigator.geolocation) {
            showUserError('Geolocation is not supported by your browser.');
            return;
        }

        // Like searchCoffeeShops: a newer search supersedes this one, so a
        // late position or /nearby response must not overwrite its results.
        const generation = startNewSearchGeneration();
        showLoadingState();

        navigator.geolocation.getCurrentPosition((position) => {
            if (generation !== searchGeneration) return;
            const { latitude, longitude } = position.coords;
            loadNearby({ lat: latitude, lon: longitude }, generation);
        }, (error) => {
            nearbyFailed(generation, error, 'Unable to retrieve your location. Please ensure you have enabled location services.');
        });
    }

    /** Re-run the nearby search around where the visitor moved the map. */
    function searchThisArea() {
        if (!pendingAreaCenter) return;
        const center = pendingAreaCenter;
        pendingAreaCenter = null;
        if (dom.searchThisArea) dom.searchThisArea.hidden = true;
        const generation = startNewSearchGeneration();
        showLoadingState();
        loadNearby(center, generation);
    }

    async function loadNearby(origin, generation) {
        try {
            const shops = await fetchNearbyShops(origin.lat, origin.lon);
            if (generation !== searchGeneration) return;
            hideLoadingState();
            nearby = { origin, shops, radiusMi: null };
            renderNearby();
        } catch (error) {
            nearbyFailed(generation, error, 'Could not fetch nearby coffee shops.');
        }
    }

    // On failure, go back to browsing by state rather than leaving an empty
    // "Search Results" section.
    function nearbyFailed(generation, error, message) {
        if (generation !== searchGeneration) return;
        hideLoadingState();
        handleError(error, 'findNearbyShops');
        hideNearbyPanel();
        if (dom.searchResultsContainer) {
            dom.searchResultsContainer.style.display = 'none';
        }
        restoreStateGridVisibility();
        showUserError(message);
    }

    /** Draw `nearby` (filtered by its radius) in the list, chips and map. */
    function renderNearby() {
        const { origin, shops, radiusMi } = nearby;
        // The map refits around the search origin, so an earlier pan no
        // longer matches what's on screen.
        pendingAreaCenter = null;
        if (dom.searchThisArea) dom.searchThisArea.hidden = true;
        const visible = radiusMi == null
            ? shops
            : shops.filter((shop) => shop.distanceKm <= radiusMi * CONSTANTS.KM_PER_MILE);

        if (dom.nearbyPanel) {
            dom.nearbyPanel.hidden = false;
            dom.nearbyPanel.querySelectorAll('.radius-chip').forEach((chip) => {
                const chipRadius = chip.dataset.radius ? Number(chip.dataset.radius) : null;
                chip.setAttribute('aria-pressed', String(chipRadius === radiusMi));
            });
        }

        // Subscriber on 'lastSearchResults' calls displayResults.
        store.set('lastSearchResults', {
            shops: visible, total: visible.length, page: 1, hasNext: false, query: null, nearby: true
        });

        showNearbyMap(origin, visible);
    }

    function showNearbyMap(origin, shops) {
        if (!dom.nearbyMap) return;
        if (!nearbyMap) {
            const mapModule = window.CoffeeShopNearbyMap;
            if (!mapModule) {
                dom.nearbyMap.hidden = true;
                return;
            }
            nearbyMap = mapModule.createNearbyMap(dom.nearbyMap, {
                onUserMove(center) {
                    pendingAreaCenter = center;
                    if (dom.searchThisArea) dom.searchThisArea.hidden = false;
                },
            });
        }
        dom.nearbyMap.hidden = false;
        nearbyMap.show({ origin, shops }).catch((error) => {
            // The list still works without the map (e.g. tiles blocked).
            handleError(error, 'nearbyMap');
            dom.nearbyMap.hidden = true;
        });
    }

    function setNearbyRadius(event) {
        const chip = event.target.closest('.radius-chip');
        if (!chip || !nearby) return;
        nearby.radiusMi = chip.dataset.radius ? Number(chip.dataset.radius) : null;
        renderNearby();
    }

    function hideNearbyPanel() {
        nearby = null;
        pendingAreaCenter = null;
        if (dom.nearbyPanel) dom.nearbyPanel.hidden = true;
        if (dom.searchThisArea) dom.searchThisArea.hidden = true;
    }

    /**
     * Nearest shops to a point from GET /nearby, closest first. Each shop
     * carries `distanceKm` from the API.
     */
    async function fetchNearbyShops(latitude, longitude) {
        const data = await api.get('/nearby', {
            query: { lat: latitude, lon: longitude, limit: CONSTANTS.NEARBY_LIMIT },
        });
        if (!Array.isArray(data)) {
            throw new Error('Invalid data format: expected array');
        }
        return data
            .filter(isValidShop)
            .sort((a, b) => a.distanceKm - b.distanceKm);
    }

    // ============================================================================
    // ANALYTICS (public/analytics-events.js; optional — never breaks search)
    // ============================================================================

    // Signature of the last search counted, kept in memory only (it contains
    // the raw text, which is never sent): repeated identical searches — e.g. a
    // filter re-selected to the same value — are not counted twice.
    let lastTrackedSearch = null;

    function searchSignature(query) {
        return JSON.stringify([query.q.trim().toLowerCase(), query.state, query.price]);
    }

    // The deep-linked initial search is remembered, not counted, so a person
    // re-running the very same search is not double counted either.
    function rememberSearch(query) {
        lastTrackedSearch = searchSignature(query);
    }

    function trackSearch(query, total) {
        const signature = searchSignature(query);
        if (signature === lastTrackedSearch) return;
        lastTrackedSearch = signature;
        const analytics = window.LcsAnalytics;
        if (!analytics || typeof analytics.track !== 'function') return;
        try {
            analytics.track('directory_search', {
                search_has_query: query.q.trim() ? 'yes' : 'no',
                search_state: query.state || 'all',
                search_price: query.price || 'any',
                result_count: Number.isInteger(total) ? total : 0,
            });
        } catch (e) {
            // analytics must never break search
        }
    }

    // ============================================================================
    // URL STATE MANAGEMENT
    // ============================================================================

    function updateURLParams(params) {
        const url = new URL(window.location.href);

        // Clear existing search params
        url.search = '';

        // Add non-empty params
        Object.keys(params).forEach(key => {
            if (params[key]) {
                url.searchParams.set(key, params[key]);
            }
        });

        // Update URL without page reload; skip a no-op write (GA's history
        // listener would report a synthetic page_view for it).
        const next = url.pathname + url.search + url.hash;
        if (next !== window.location.pathname + window.location.search + window.location.hash) {
            window.history.replaceState({}, '', url);
        }
    }

    function loadURLParams() {
        const params = new URLSearchParams(window.location.search);

        // url-privacy.js removed ?q= from the address bar before analytics
        // loaded and hands it over once; fall back to the URL without it.
        const privacy = window.LcsUrlPrivacy;
        const handedOver = privacy && typeof privacy.takeInitialQuery === 'function'
            ? privacy.takeInitialQuery() : null;
        const searchTerm = handedOver || params.get('q') || '';
        const stateParam = params.get('state') || '';
        const priceParam = params.get('price') || '';

        // Set form values from URL
        if (dom.searchInput) dom.searchInput.value = searchTerm;
        if (dom.stateFilter) dom.stateFilter.value = stateParam;
        if (dom.priceFilter) dom.priceFilter.value = priceParam;

        // Trigger search if any params exist
        if (searchTerm || stateParam || priceParam) {
            searchCoffeeShops({ initial: true }).catch(err =>
                handleError(err, 'loadURLParams')
            );
        }
    }

    // ============================================================================
    // INITIALIZATION
    // ============================================================================

    /**
     * Cache DOM elements and validate required elements exist
     * @returns {boolean} True if all required elements found
     */
    function cacheDOMElements() {
        dom.searchResultsContainer = document.getElementById('searchResults');
        dom.stateGrid = document.getElementById('stateGrid');
        dom.searchInput = document.getElementById('searchInput');
        dom.stateFilter = document.getElementById('stateFilter');
        dom.priceFilter = document.getElementById('priceFilter');
        dom.findNearMe = document.getElementById('findNearMe');
        dom.nearbyPanel = document.getElementById('nearbyPanel');
        dom.nearbyMap = document.getElementById('nearbyMap');
        dom.searchThisArea = document.getElementById('searchThisArea');

        // Validate required elements exist
        const requiredElements = ['stateGrid'];
        const missingElements = requiredElements.filter(id => !dom[id]);
        if (dom.findNearMe) {
            dom.findNearMe.addEventListener('click', findNearbyShops);
        }
        if (dom.nearbyPanel) {
            dom.nearbyPanel.addEventListener('click', setNearbyRadius);
        }
        if (dom.searchThisArea) {
            dom.searchThisArea.addEventListener('click', searchThisArea);
        }

        if (missingElements.length > 0) {
            console.error('Missing required DOM elements:', missingElements);
            return false;
        }

        return true;
    }

    /**
     * Show fallback content when app fails to initialize
     */
    function showFallbackContent() {
        const container = document.querySelector('.container');
        if (container) {
            const fallback = document.createElement('div');
            fallback.className = 'fallback-content';
            fallback.setAttribute('role', 'alert');
            fallback.innerHTML = `
                <h2>Unable to Load Application</h2>
                <p>We're having trouble loading the coffee shop directory.</p>
                <p>Please try:</p>
                <ul>
                    <li>Refreshing the page</li>
                    <li>Checking your internet connection</li>
                    <li>Trying again in a few minutes</li>
                </ul>
            `;
            container.appendChild(fallback);
        }
    }

    function attachEventListeners() {
        if (dom.searchInput) {
            dom.searchInput.addEventListener('input', debounceSearch);
        }
        if (dom.stateFilter) {
            dom.stateFilter.addEventListener('change', debounceSearch);
        }
        if (dom.priceFilter) {
            dom.priceFilter.addEventListener('change', debounceSearch);
        }

        // Event delegation for Load More button - single handler instead of reassigning onclick
        if (dom.searchResultsContainer) {
            dom.searchResultsContainer.addEventListener('click', (event) => {
                if (event.target.classList.contains('load-more')) {
                    loadMoreResults().catch(err => handleError(err, 'loadMoreResults'));
                }
            });
        }

        // Keyboard navigation for state grid
        if (dom.stateGrid) {
            dom.stateGrid.addEventListener('keydown', handleGridKeyNavigation);
            // Cache grid columns and update on resize
            updateGridColumns();
            window.addEventListener('resize', handleResize);
        }
    }

    /**
     * Calculate and cache the number of grid columns
     * Used for keyboard navigation performance
     */
    function updateGridColumns() {
        if (!dom.stateGrid) return;
        const gridStyle = getComputedStyle(dom.stateGrid);
        gridColumns = gridStyle.gridTemplateColumns.split(' ').length || 4;
    }

    /**
     * Debounced resize handler to update cached grid columns
     */
    function handleResize() {
        if (resizeTimeout) {
            clearTimeout(resizeTimeout);
        }
        resizeTimeout = setTimeout(updateGridColumns, 150);
    }

    /**
     * Handle keyboard navigation in the state grid
     * Supports arrow keys to move focus between state cards
     * @param {KeyboardEvent} event
     */
    function handleGridKeyNavigation(event) {
        const key = event.key;
        if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) {
            return;
        }

        const cards = Array.from(dom.stateGrid.querySelectorAll('.state-card a'));
        if (cards.length === 0) return;

        const currentIndex = cards.indexOf(document.activeElement);
        if (currentIndex === -1) return;

        // Use cached grid columns (calculated once and updated on resize)
        const columns = gridColumns || 4;

        let newIndex = currentIndex;

        switch (key) {
            case 'ArrowRight':
                newIndex = Math.min(currentIndex + 1, cards.length - 1);
                break;
            case 'ArrowLeft':
                newIndex = Math.max(currentIndex - 1, 0);
                break;
            case 'ArrowDown':
                newIndex = Math.min(currentIndex + columns, cards.length - 1);
                break;
            case 'ArrowUp':
                newIndex = Math.max(currentIndex - columns, 0);
                break;
            case 'Home':
                newIndex = 0;
                break;
            case 'End':
                newIndex = cards.length - 1;
                break;
        }

        if (newIndex !== currentIndex) {
            event.preventDefault();
            cards[newIndex].focus();
        }
    }

    async function initialize() {
        // Create a timeout promise for initialization
        const initTimeout = new Promise((_, reject) => {
            setTimeout(() => {
                reject(new Error(`Initialization timeout after ${CONSTANTS.INIT_TIMEOUT_MS}ms`));
            }, CONSTANTS.INIT_TIMEOUT_MS);
        });

        // Create the actual initialization promise
        const initProcess = async () => {
            // Validate DOM elements exist before proceeding
            const domValid = cacheDOMElements();
            if (!domValid) {
                showFallbackContent();
                return;
            }

            attachEventListeners();

            // Per-key subscribers: renderers react to store writes.
            //   - availableStates → createStateGrid: re-renders the state grid
            //     whenever the index list of available states is replaced.
            //   - lastSearchResults → displayResults: re-renders the search
            //     results list whenever a new search finishes.
            //   - loadMoreState → renderSearchPagination: keeps the "Showing X
            //     of Y" line and the Load More button in step with the cursor.
            // Per ADR-0001, there is no subscribeAll — each renderer subscribes
            // to ONLY the key it actually reads.
            store.subscribe('availableStates', createStateGrid);
            store.subscribe('lastSearchResults', displayResults);
            store.subscribe('loadMoreState', renderSearchPagination);

            if (await loadDirectory()) {
                loadURLParams();
            }
        };

        try {
            // Race between initialization and timeout
            await Promise.race([initProcess(), initTimeout]);
        } catch (error) {
            handleError(error, 'initialize');
            showUserError('Failed to initialize application. Please refresh the page.');
            showFallbackContent();
        }
    }

    // ============================================================================
    // DOM READY
    // ============================================================================

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize);
    } else {
        // DOM is already loaded
        initialize();
    }

})();
