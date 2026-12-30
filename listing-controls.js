const { paceAction, completeAction } = require('./pacing');
const { CONFIRMATION_TIMEOUT_MS } = require('./posting-budget');

const ORIGIN = 'https://gameflip.com';
const ON_SALE = `${ORIGIN}/listings/onsale`;
const networkStates = new WeakMap();

async function trackPageNetwork(page) {
    if (!networkStates.has(page)) networkStates.set(page, (async () => {
        // Raw lifecycle events retain the document/loader identity and are not
        // delayed by Puppeteer's queued request-interception callbacks.
        const session = await page.createCDPSession();
        const state = { pending: new Map(), tracking: new Set(), changed: Date.now() };
        const changed = () => { state.changed = Date.now(); };
        session.on('Network.requestWillBeSent', request => {
            if (state.tracking.has(request.requestId)) return;
            const mainDocument = request.type === 'Document' && request.frameId === state.frameId;
            // Facebook's /tr pixel can be a never-finishing child Document.
            // It is not Gameflip data or a prerequisite for sorting/deletion.
            if (!mainDocument && facebookTrackingPixel(request.request.url)) {
                state.tracking.add(request.requestId); // Includes subsequent redirects of this pixel.
                if (state.pending.delete(request.requestId)) changed();
                return;
            }
            if (request.frameId === state.frameId && request.type !== 'Document' &&
                request.loaderId && request.loaderId !== state.loaderId) return;
            state.pending.set(request.requestId, { loaderId: request.loaderId, type: request.type, url: request.request.url });
            changed();
        });
        const finished = ({ requestId }) => {
            state.tracking.delete(requestId);
            if (state.pending.delete(requestId)) changed();
        };
        session.on('Network.loadingFinished', finished);
        session.on('Network.loadingFailed', finished);
        session.on('Page.frameNavigated', ({ frame }) => {
            if (frame.parentId) return;
            state.frameId = frame.id;
            state.loaderId = frame.loaderId;
            for (const [id, request] of state.pending) if (request.loaderId !== frame.loaderId) state.pending.delete(id);
            changed();
        });
        await Promise.all([session.send('Network.enable'), session.send('Page.enable')]);
        const { frameTree } = await session.send('Page.getFrameTree');
        state.frameId = frameTree.frame.id;
        state.loaderId = frameTree.frame.loaderId;
        page.once('close', () => { state.pending.clear(); state.tracking.clear(); session.detach().catch(() => {}); });
        return state;
    })());
    return networkStates.get(page);
}

function facebookTrackingPixel(value) {
    try {
        const url = new URL(value);
        return /(^|\.)facebook\.com$/i.test(url.hostname) && /^\/tr\/?$/.test(url.pathname);
    } catch { return false; }
}

async function pendingListingRequests(page) {
    const state = await trackPageNetwork(page);
    return [...state.pending.values()].filter(request => {
        if (!['XHR', 'Fetch'].includes(request.type)) return false;
        return /\/(?:listings?|drafts?|graphql|search)(?:\/|$)/i.test(new URL(request.url).pathname);
    }).map(request => {
        const url = new URL(request.url);
        return `${url.origin}${url.pathname}`; // No queries, credentials or headers in diagnostics.
    });
}

function listingId(url) {
    try {
        const parsed = new URL(url);
        if (parsed.origin !== ORIGIN) return null;
        const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
        const pathId = parsed.pathname.match(new RegExp(`(?:^|/)(${uuid})(?:/|$)`, 'i'))?.[1];
        if (pathId) return pathId.toLowerCase();
        for (const name of ['id', '_id', 'listing', 'listingId', 'listing_id']) {
            const value = parsed.searchParams.get(name);
            if (value && new RegExp(`^${uuid}$`, 'i').test(value)) return value.toLowerCase();
        }
        return null;
    } catch {
        return null;
    }
}

// This function runs inside Chrome. Resolve destructive controls by listing ID,
// never by an icon elsewhere on the page or the row's changing numeric index.
function findControl(action, context = {}) {
    const visible = el => el && el.getClientRects().length > 0 &&
        getComputedStyle(el).visibility !== 'hidden' && !el.closest('[aria-hidden="true"]');
    const content = el => !el.closest('header, nav, .navbar, [role="navigation"]');
    const text = el => (el.getAttribute('aria-label') || el.value || el.innerText || el.textContent).trim().replace(/\s+/g, ' ');
    const buttons = [...document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]')]
        .filter(el => visible(el) && content(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
    const sort = () => buttons.find(el => el.matches('.dropdown-toggle') && /created\s*:/i.test(text(el)));
    const menuFor = el => el?.closest('.dropdown, .btn-group')?.querySelector('.dropdown-menu');
    const enabled = el => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const ownedControl = selector => {
        const allowedPaths = context.delisted ? ['/listings/onsale', '/listings/draft'] : ['/listings/onsale'];
        if (location.origin !== 'https://gameflip.com' || !allowedPaths.includes(location.pathname) ||
            !context.oldestId || context.oldestId === context.publishedId ||
            (!context.delisted && !/created\s*:\s*oldest/i.test(text(sort() || document.createElement('span'))))) return null;
        const idOf = value => {
            try {
                const url = new URL(value, location.href);
                if (url.origin !== location.origin || !/^\/(?:item|listings?)\//.test(url.pathname)) return null;
                const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
                const id = url.pathname.match(new RegExp(`(?:^|/)(${uuid})(?:/|$)`, 'i'))?.[1];
                if (id) return id.toLowerCase();
                return ['id', '_id', 'listing', 'listingId', 'listing_id'].map(name => url.searchParams.get(name))
                    .find(value => value && new RegExp(`^${uuid}$`, 'i').test(value))?.toLowerCase() || null;
            } catch { return null; }
        };
        const links = [...document.querySelectorAll('a[href]')].filter(el => visible(el) && content(el) &&
            !el.closest('.dropdown-menu, [role="menu"], .modal, [role="dialog"]') && idOf(el.href));
        // Recheck sorting and identity after every popup/action pause. A refresh
        // must not turn a saved row position into a different deletion target.
        if (!context.delisted && idOf(links[0]?.href) !== context.oldestId) return null;
        const targets = new Set();
        for (const link of links.filter(el => idOf(el.href) === context.oldestId)) {
            const owner = link.closest('[data-listing-id]');
            if (owner && owner.getAttribute('data-listing-id').toLowerCase() !== context.oldestId) return null;
            for (let row = link.parentElement; row && row !== document.body; row = row.parentElement) {
                const ids = new Set([...row.querySelectorAll('a[href]')].map(el => idOf(el.href)).filter(Boolean));
                for (const el of [row, ...row.querySelectorAll('[data-listing-id], [data-id]')]) {
                    const id = el.getAttribute('data-listing-id') || el.getAttribute('data-id');
                    if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id || '')) ids.add(id.toLowerCase());
                }
                // Stop before reaching a container shared with another listing.
                if (ids.size !== 1 || !ids.has(context.oldestId)) break;
                const controls = [...row.querySelectorAll(selector)];
                if (controls.length) {
                    // The title/image and Copy links can reach the same button
                    // through different containers. Count action controls, not wrappers.
                    controls.forEach(el => targets.add(el));
                    break;
                }
            }
        }
        return targets.size === 1 ? [...targets][0] : null;
    };

    switch (action) {
        case 'sort': return sort();
        case 'sorted': return /created\s*:\s*oldest/i.test(text(sort() || document.createElement('span'))) && sort();
        case 'oldest': {
            const menu = menuFor(sort());
            return visible(menu) && [...menu.querySelectorAll('a, button, [role="menuitem"]')]
                .find(el => visible(el) && /\boldest\b/i.test(text(el)));
        }
        case 'row-delist':
        case 'row-remove': {
            const delist = action === 'row-delist';
            const remove = ownedControl(delist ? 'button.tool-delist' : 'button.tool-remove');
            if (!remove || buttons.some(el => el.closest('.modal, dialog, [role="dialog"]') && /^delete(?: (?:item|listing))?$/i.test(text(el)))) return null;
            return visible(remove) && content(remove) && enabled(remove) &&
                !remove.closest('.dropdown-menu, [role="menu"]') &&
                (delist ? /^take off sale$/i : /^delete(?: (?:item|listing))?$/i).test(text(remove) || remove.title) ? remove : null;
        }
        case 'confirm': {
            if (context.oldestId && !ownedControl('button.tool-remove')) return null;
            const confirms = buttons.filter(el => el.matches('button.btn-primary') &&
                el.closest('.modal, dialog, [role="dialog"]') && /^delete$/i.test(text(el)));
            return confirms.length === 1 ? confirms[0] : null;
        }
        case 'done': return buttons.find(el => /^done\b/i.test(text(el)));
        case 'list': return buttons.find(el => /^list item$/i.test(text(el)));
        case 'dismiss': {
            // Push widgets sometimes implement their decline button as a div.
            const candidates = [...buttons, ...[...document.querySelectorAll('div, span')].reverse()
                .filter(el => visible(el) && content(el) && el.getAttribute('aria-disabled') !== 'true')];
            return candidates.find(el => {
                if (!/^(?:not\s*now|maybe\s+later)$/i.test(text(el))) return false;
                if (el.closest('.modal, dialog, [role="dialog"], [aria-modal="true"]')) return true;
                // Some notification widgets use ordinary divs rather than dialogs.
                for (let container = el.parentElement, depth = 0; container && container !== document.body && depth < 8;
                    container = container.parentElement, depth++) {
                    if (/\bbe the first\b|receive instant order updates|account alerts and special discounts/i.test(container.innerText || '')) return true;
                }
                return false;
            });
        }
    }
}

async function parkPointer(page) {
    const height = await page.evaluate(() => window.innerHeight);
    await page.mouse.move(1, Math.max(1, height - 1));
}

async function clickElement(page, element, { useMouse = false, verify, beforeClick, paced = false } = {}) {
    await trackPageNetwork(page);
    if (!paced) await paceAction(page);
    if (verify) await verify();
    await parkPointer(page);
    const handle = await element.evaluateHandle(el => el.closest('a, button, input, [role="button"]') ||
        el.querySelector('a, button, input, [role="button"]') || el);
    try {
        if (!await handle.evaluate(el => el.isConnected && !el.disabled && el.getAttribute('aria-disabled') !== 'true')) {
            throw new Error('The action control changed or became disabled before it could be clicked.');
        }
        await handle.evaluate(el => {
            el.scrollIntoView({ block: 'center', behavior: 'instant' });
            const link = el.closest('a');
            if (link) link.target = '_self';
        });
        if (beforeClick) await beforeClick();
        if (useMouse) await handle.asElement().click();
        else await handle.evaluate(el => el.click());
    } finally {
        await handle.dispose();
        completeAction(page);
    }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function changingContext(error) {
    for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth++) {
        if (/execution context was destroyed|cannot find context|detached frame|frame (?:was|got) detached|JSHandles can be evaluated only in the context/i.test(current.message || '')) return true;
    }
    return false;
}

async function waitWithPopups(page, predicate, args, timeoutMs) {
    const deadline = timeoutMs ? Date.now() + timeoutMs : Infinity;
    do {
        try {
            await dismissPopup(page);
            const result = await page.evaluateHandle(predicate, ...args);
            if (await result.evaluate(value => Boolean(value))) return result;
            await result.dispose();
        } catch (error) {
            if (!changingContext(error)) throw error;
        }
        await sleep(Math.min(250, Math.max(0, deadline - Date.now())));
    } while (Date.now() < deadline);
    const error = new Error(`Waiting failed: ${timeoutMs}ms exceeded`);
    error.name = 'TimeoutError';
    throw error;
}

// Report only control counts and the already-logged target ID, never page HTML,
// account text, URLs, cookies or form values.
function deletionControlState(context) {
    const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' &&
        !el.closest('[aria-hidden="true"]');
    const counts = selector => {
        const controls = [...document.querySelectorAll(selector)].filter(el => !el.closest('header, nav, .navbar, [role="navigation"]'));
        return { total: controls.length, visible: controls.filter(visible).length,
            enabled: controls.filter(el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true').length };
    };
    return { oldestId: context.oldestId,
        targetLinks: [...document.querySelectorAll('a[href]')].filter(el => visible(el) && el.href.includes(context.oldestId)).length,
        remove: counts('button.tool-remove'), delist: counts('button.tool-delist'),
        copy: counts('.tool-duplicate'), dialogs: counts('.modal, dialog, [role="dialog"]') };
}

async function waitForControl(page, action, timeoutMs = page.getDefaultTimeout(), context = {}) {
    try {
        return await waitWithPopups(page, findControl, [action, context], timeoutMs);
    } catch (error) {
        if (error.name !== 'TimeoutError') throw error;
        const labels = { sort: 'Created sort dropdown', sorted: 'Created: Oldest sort result',
            'row-delist': 'one enabled Take off Sale (tool-delist) button in the verified oldest On Sale row',
            oldest: 'Oldest option in the sort menu', 'row-remove': 'one enabled Delete (tool-remove) button in the verified oldest On Sale row',
            confirm: 'unambiguous Delete confirmation for the verified oldest On Sale row',
            done: 'Done control in the draft editor', list: 'List Item control in the preview' };
        let details = '';
        if (context.oldestId) {
            try { details = ` On Sale controls: ${JSON.stringify(await page.evaluate(deletionControlState, context))}`; }
            catch { details = ' On Sale control inspection unavailable.'; }
        }
        throw new Error(`Timed out waiting for ${labels[action] || action} on ${new URL(page.url()).pathname}.${details}`);
    }
}

async function clickControl(page, action, { context = {}, ...options } = {}) {
    const timeout = page.getDefaultTimeout();
    const deadline = timeout ? Date.now() + timeout : Infinity;
    do {
        const ready = await waitForControl(page, action, Math.max(1, deadline - Date.now()), context);
        await ready.dispose();
        await paceAction(page);
        if (await dismissPopup(page)) continue;
        // A popup or the action pause may have caused a render. Resolve again.
        const handle = await page.evaluateHandle(findControl, action, context);
        try {
            if (handle.asElement()) {
                await clickElement(page, handle.asElement(), { ...options, paced: true });
                return;
            }
        } finally { await handle.dispose(); }
    } while (Date.now() < deadline);
    throw new Error(`The ${action} control kept changing while popups were being dismissed; posting paused.`);
}

// Done saves the copy into its preview; it must never be confused with the
// separately budgeted List Item submission. Retry only on the same editor.
async function advanceEditor(page, { log = () => {}, timeoutMs = page.getDefaultTimeout() || 30000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    const network = await trackPageNetwork(page);
    let editorUrl, editorId, stableSince = 0, lastClick = 0, attempts = 0;
    while (Date.now() < deadline) {
        try {
            await dismissPopup(page);
            const preview = await page.evaluateHandle(findControl, 'list');
            const ready = Boolean(preview.asElement());
            await preview.dispose();
            if (ready) return;
            const url = page.url();
            const done = await page.evaluateHandle(findControl, 'done');
            let usable;
            try {
                usable = done.asElement() && await done.evaluate(el => {
                    el.scrollIntoView({ block: 'center', behavior: 'instant' });
                    const r = el.getBoundingClientRect();
                    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
                    return document.readyState === 'complete' && (hit === el || el.contains(hit)) &&
                        !document.querySelector('[aria-busy="true"]');
                });
            } finally { await done.dispose(); }
            const pending = [...network.pending.values()].some(r => ['Document', 'XHR', 'Fetch'].includes(r.type));
            if (!usable || pending) stableSince = 0;
            else {
                if (!stableSince) stableSince = Date.now();
                if (Date.now() - stableSince >= 1000 && Date.now() - lastClick >= 2000) {
                    if (attempts && (url !== editorUrl || !editorId || listingId(url) !== editorId)) {
                        throw new Error('Editor identity changed after Done; posting paused without submitting.');
                    }
                    if (attempts >= 2) throw new Error('Done was ignored twice on the unchanged editor; posting paused without submitting.');
                    editorUrl = url;
                    editorId = listingId(url);
                    log(attempts ? 'Done left the same editor ready; retrying Done once.' : 'Editor ready; clicking Done with the mouse.');
                    await clickControl(page, 'done', { useMouse: true });
                    attempts++;
                    lastClick = Date.now();
                    stableSince = 0;
                }
            }
        } catch (error) {
            if (!changingContext(error)) throw error;
            stableSince = 0;
        }
        await sleep(100);
    }
    const waitingFor = attempts ? 'Done to reach the List Item preview' : 'Done control in the draft editor';
    throw new Error(`Timed out waiting for ${waitingFor} on ${new URL(page.url()).pathname}; posting paused without submitting.`);
}

async function popupControl(page) {
    if (page.isClosed()) throw new Error('Browser page closed while checking notification popups.');
    for (const frame of page.frames()) {
        const childFrame = frame !== page.mainFrame();
        if (childFrame && (frame.detached || !page.frames().includes(frame))) continue;
        try {
            if (childFrame) {
                const element = await frame.frameElement();
                let visible;
                try { visible = element && await element.evaluate(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'); }
                finally { await element?.dispose(); }
                if (!visible) continue;
            }
            const handle = await frame.evaluateHandle(findControl, 'dismiss');
            if (handle.asElement()) return { frame, handle };
            await handle.dispose();
        } catch (error) {
            if (page.isClosed()) throw error;
            // The frame list and Chrome's DOM-owner lookup are not atomic.
            // Ad/notification iframes can disappear before Puppeteer reports
            // their detach event. Only this missing-child-owner error is benign.
            if (childFrame && (frame.detached || !page.frames().includes(frame) || missingFrameOwner(error))) continue;
            if (!changingContext(error)) throw error;
        }
    }
    return null;
}

function missingFrameOwner(error) {
    for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth++) {
        if (/DOM\.getFrameOwner.*(?:Frame with the given id was not found|No frame for given id)/i.test(current.message || '')) return true;
    }
    return false;
}

async function settle(page, { timeoutMs } = {}) {
    const state = await trackPageNetwork(page);
    await dismissPopup(page);
    const timeout = timeoutMs === undefined ? page.getDefaultTimeout() : Math.max(1, timeoutMs);
    const started = Date.now();
    const deadline = timeout ? started + timeout : Infinity;
    while (state.pending.size || Date.now() - Math.max(started, state.changed) < 500) {
        if (page.isClosed()) throw new Error('Browser page closed while waiting for the current page to settle.');
        if (Date.now() >= deadline) {
            const details = [...state.pending.values()].filter(request => /^https?:/.test(request.url)).slice(0, 3).map(request => {
                const url = new URL(request.url);
                return `${request.type} ${url.origin}${url.pathname}`;
            });
            throw new Error(`Timed out waiting for the current page's requests to settle (${state.pending.size} pending).` +
                (details.length ? ` Pending: ${details.join(', ')}` : ''));
        }
        await sleep(50);
    }
    await dismissPopup(page);
}

async function navigate(page, url, { waitForIdle = true, timeoutMs } = {}) {
    const deadline = timeoutMs === undefined ? null : Date.now() + timeoutMs;
    const remaining = () => {
        if (deadline === null) return undefined;
        const ms = deadline - Date.now();
        if (ms <= 0) {
            const error = new Error('Navigation exhausted the remaining publication-confirmation window.');
            error.name = 'TimeoutError';
            throw error;
        }
        return Math.max(1, Math.min(ms, page.getDefaultTimeout() || ms));
    };
    await trackPageNetwork(page);
    await paceAction(page);
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: remaining() });
    await parkPointer(page);
    completeAction(page);
    if (waitForIdle) await settle(page, { timeoutMs: remaining() });
    else await dismissPopup(page);
    completeAction(page);
    remaining();
    return response;
}

function usablePageResponse(response) {
    // Chrome may expose the cache revalidation status even though the rendered
    // document is available. Callers still validate its section and contents.
    return !response || response.ok() || response.status() === 304;
}

async function dismissPopup(page) {
    let dismissed = false;
    for (let attempt = 0; attempt <= 3; attempt++) {
        const initial = await popupControl(page);
        if (!initial) return dismissed;
        await initial.handle.dispose();
        if (attempt === 3) throw new Error('Notification/promotion popups kept reappearing; posting paused.');
        page.emit('automation-popup', 'Notification/promotion popup detected; selecting Not Now/Maybe Later...');
        await paceAction(page);
        const current = await popupControl(page);
        if (!current) return dismissed;
        const { frame, handle } = current;
        try {
            const beforeUrl = frame.url();
            const leftFrame = () => !page.isClosed() &&
                (frame.detached || !page.frames().includes(frame) || frame.url() !== beforeUrl);
            try {
                await clickElement(page, handle.asElement(), { paced: true });
                const deadline = Date.now() + 5000;
                while (!leftFrame()) {
                    if (await handle.evaluate(el => !el.isConnected || !el.getClientRects().length || getComputedStyle(el).visibility === 'hidden')) break;
                    if (Date.now() >= deadline) throw new Error('Not Now/Maybe Later was clicked, but the notification popup stayed visible; posting paused.');
                    await sleep(100);
                }
            } catch (error) {
                // An out-of-process iframe may remove itself during its click.
                // Allow its detach event to arrive; a closed main page is an error.
                if (frame !== page.mainFrame() && !page.isClosed() && /target closed/i.test(error.message)) await sleep(50);
                if (!changingContext(error) && !leftFrame()) throw error;
            }
            dismissed = true;
            page.emit('automation-popup', '✅ Notification/promotion popup dismissal confirmed.');
        } finally { await handle.dispose(); }
    }
    return dismissed;
}

async function activeListingLinks(page) {
    const urls = await page.evaluate(() => [...document.querySelectorAll('a[href]')]
        .filter(el => el.getClientRects().length && !el.closest('header, nav, .navbar, [role="navigation"], .dropdown-menu'))
        .map(el => el.href));
    return [...new Set(urls.filter(url => listingId(url) && /\/(?:item|listings?)\//.test(new URL(url).pathname)))];
}

async function sortOldest(page) {
    const sort = await waitForControl(page, 'sort');
    const alreadySorted = await sort.evaluate(el => /created\s*:\s*oldest/i.test(el.textContent));
    await sort.dispose();
    if (!alreadySorted) {
        await clickControl(page, 'sort');
        await clickControl(page, 'oldest');
        const sorted = await waitForControl(page, 'sorted');
        await sorted.dispose();
    }
    // Wait for the actual listing refresh, not just a changed dropdown label.
    await settle(page);
}

async function requireOldestSort(page) {
    try {
        await sortOldest(page);
    } catch (error) {
        throw new Error(`Could not verify Created: Oldest on On Sale; posting paused. ${error.message}`);
    }
}

async function deleteOldestListing(page, log, publishedId) {
    if (!publishedId) throw new Error('Published listing identity is missing; nothing was deleted.');
    log('🧹 Maintaining count: locating the oldest active listing...');
    await navigate(page, ON_SALE);
    if (new URL(page.url()).pathname !== '/listings/onsale') throw new Error('On Sale page unavailable; deletion stopped.');
    await requireOldestSort(page);
    const [oldest] = await activeListingLinks(page);
    if (!oldest) throw new Error('No identifiable active listing found; nothing was deleted.');
    const oldestId = listingId(oldest);
    if (oldestId === publishedId) throw new Error('Only the newly posted listing was found; it will not be deleted.');

    const context = { oldestId, publishedId };
    log(`Taking oldest On Sale row off sale: ${oldestId} (Take off Sale/tool-delist).`);
    log(`On Sale controls: ${JSON.stringify(await page.evaluate(deletionControlState, context))}`);
    await clickControl(page, 'row-delist', { context });
    await settle(page);
    // Delisting can reveal Delete inline or move this exact ID into Drafts.
    // Never select the next oldest row after the original leaves On Sale.
    const removalContext = { ...context, delisted: true };
    const inline = await page.evaluateHandle(findControl, 'row-remove', removalContext);
    let inlineReady;
    try { inlineReady = Boolean(inline.asElement()); } finally { await inline.dispose(); }
    // Lazy loading avoids the drafts -> listing-controls module cycle.
    const { findDraft } = require('./drafts');
    if (!inlineReady) {
        log(`Locating delisted listing ${oldestId} in saved drafts by ID...`);
        if (!await findDraft(page, oldestId, message => log(`Delisted listing lookup: ${message}`))) {
            throw new Error('The delisted listing could not be located by ID. No other listing was selected or deleted.');
        }
    }
    log(`Deleting delisted row: ${oldestId} (Delete/tool-remove, then primary Delete confirmation).`);
    await clickControl(page, 'row-remove', { context: removalContext });
    await clickControl(page, 'confirm', { context: removalContext });
    await settle(page);
    log(`Oldest listing Delete confirmation clicked: ${oldestId}.`);
}

// Runs in Chrome for both the pre-click snapshot and publication observation.
function publicationDOM(context, control) {
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const text = el => (el.innerText || el.value || el.textContent).trim().replace(/\s+/g, ' ').slice(0, 1000);
    const receipts = [...document.querySelectorAll('.alert-success, [role="status"], [role="alert"], .modal, [role="dialog"], .toast')]
        .filter(visible).filter(el => {
            const value = text(el);
            return /\b(?:successfully\s+(?:listed|published)|(?:item|listing)\b.{0,80}\b(?:listed|published|now live|on sale))\b/i.test(value) &&
                !/\b(?:not\s+(?:listed|published|live|on sale)|failed|unable|cannot|error)\b/i.test(value);
        }).map(el => ({ text: text(el), links: [...el.querySelectorAll('a[href]')].map(a => a.href) }));
    if (context.capture) {
        const form = control?.closest('form');
        const root = form || document;
        const selectors = '[data-listing-id], input[name="listing_id"], input[name="listingId"], input[name="_id"]' +
            (form ? ', input[name="id"]' : '');
        return { before: receipts.map(receipt => receipt.text), candidates: [
            form?.action, form?.getAttribute('data-listing-id'),
            ...[...root.querySelectorAll(selectors)].map(el => el.getAttribute('data-listing-id') || el.value)
        ].filter(Boolean) };
    }
    const fresh = receipts.find(receipt => !(context.before || []).includes(receipt.text));
    if (fresh) return { kind: 'receipt', links: fresh.links };
    if (/^\/item\//.test(location.pathname) && !/\/(edit|preview|sell)(?:\/|$)/.test(location.pathname)) {
        return { kind: 'item', url: location.href };
    }
    if (location.pathname.replace(/\/$/, '') === '/listings/onsale') return { kind: 'onsale' };
    const rejected = [...document.querySelectorAll('.alert-danger, .alert-error, [role="alert"]')]
        .some(el => visible(el) && /\b(?:error|rejected|failed|unable|limit reached)\b/i.test(text(el)));
    return rejected ? { kind: 'error' } : false;
}

async function capturePublication(page) {
    const control = await waitForControl(page, 'list');
    let snapshot;
    try {
        snapshot = await page.evaluate(publicationDOM, { capture: true }, control.asElement());
    } finally {
        await control.dispose();
    }
    const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
    const ids = [...new Set(snapshot.candidates.map(value => uuid.test(value) ? value.toLowerCase() : listingId(value)).filter(Boolean))];
    return { id: listingId(page.url()) || (ids.length === 1 ? ids[0] : null), before: snapshot.before };
}

const SALE_STABLE_MS = 1000;
const SALE_PENDING_GRACE_MS = 3000;

// Runs inside Chrome. Read only rendered On Sale state. Pending network work is
// checked separately so one slow listing-data request cannot hide ready rows.
function onSaleReadiness() {
    const content = el => !el.closest('header, nav, .navbar, [role="navigation"], .dropdown-menu');
    const visibleContent = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && content(el);
    const root = document.querySelector('.listings-container, main') || document.body;
    const busySelector = '[aria-busy="true"], [role="progressbar"], .loading, .spinner, .loading-spinner';
    const busy = [root, ...root.querySelectorAll(busySelector)].some(el => el.matches(busySelector) &&
        el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden' && content(el));
    const empty = [...root.querySelectorAll('p, h1, h2, h3, [role="status"], .empty-state')].some(el => visibleContent(el) &&
        /^(?:no (?:active |on[- ]sale )?(?:listings?|items?)(?: (?:found|available|yet|to display|to show))?|you (?:have no|don't have any|do not have any|haven't created any|have not created any) (?:active )?(?:listings?|items?))[.!]?$/i
            .test((el.innerText || '').trim()));
    const error = [...root.querySelectorAll('.alert-danger, .alert-error, [role="alert"]')].find(el => visibleContent(el) &&
        /(?:unable|failed|could not) to load|error loading/i.test(el.innerText || ''));
    const links = [...document.querySelectorAll('a[href]')].filter(visibleContent).map(el => el.href);
    return { loading: document.readyState === 'loading', complete: document.readyState === 'complete', busy, empty,
        error: error ? 'Gameflip reported that its On Sale listings could not be loaded.' : null, links };
}

function onSaleIdsFromLinks(links) {
    return [...new Set(links.map(href => {
        const id = listingId(href);
        if (!id) return null;
        try { return /\/(?:item|listings?)\//.test(new URL(href).pathname) ? id : null; }
        catch { return null; }
    }).filter(Boolean))];
}

// Wait for the requested On Sale page to show stable, identifiable rows (or a
// confirmed empty page). A listing-data request that stays pending is given a
// short grace period, then the already-stable rendered rows are accepted.
async function waitForOnSaleListingIds(page, ordinal, { timeoutMs = page.getDefaultTimeout() || 30000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let previous, stableSince = 0, pendingSince = 0, signals, ids = [], pending = [], lastContextError, pageError;
    do {
        try {
            await dismissPopup(page);
            const current = new URL(page.url());
            if (current.pathname.replace(/\/$/, '') !== '/listings/onsale' ||
                Number(current.searchParams.get('page') || 1) !== ordinal) {
                return { ids: [], empty: false, leftPage: true };
            }
            signals = await page.evaluate(onSaleReadiness);
            pageError = signals.error || null;
            pending = await pendingListingRequests(page);
            ids = onSaleIdsFromLinks(signals.links);
            const hasRows = ids.length > 0;
            const canBeEmpty = signals.empty || (signals.complete && !pending.length);
            const ready = !signals.loading && !signals.busy && (hasRows || canBeEmpty);
            const signature = JSON.stringify([current.pathname, current.searchParams.get('page'), ids, Boolean(signals.empty)]);
            if (!ready || pageError) {
                previous = undefined;
                stableSince = 0;
                pendingSince = 0;
            } else if (signature !== previous) {
                previous = signature;
                stableSince = Date.now();
                pendingSince = 0;
            } else if (Date.now() - stableSince >= SALE_STABLE_MS) {
                if (!pending.length) return { ids, empty: Boolean(signals.empty), leftPage: false };
                if (!pendingSince) pendingSince = Date.now();
                if (Date.now() - pendingSince >= SALE_PENDING_GRACE_MS) {
                    return { ids, empty: Boolean(signals.empty), leftPage: false, pending };
                }
            }
        } catch (error) {
            if (page.isClosed() || !changingContext(error)) throw error;
            previous = undefined;
            stableSince = 0;
            pendingSince = 0;
            lastContextError = error;
        }
        await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
    } while (Date.now() < deadline);
    if (lastContextError && !signals) throw lastContextError;
    const error = new Error(`On Sale page ${ordinal} did not become ready before the loading timeout: ` +
        `${ids.length} listings; loading=${Boolean(signals?.loading || signals?.busy)}; ` +
        `listing-data requests=${pending.length}${pending.length ? ` (${pending.join(', ')})` : ''}` +
        `${pageError ? `; ${pageError}` : ''}.`);
    error.name = 'TimeoutError';
    throw error;
}

async function findPostedOnSale(page, id, deadline) {
    const seen = new Set();
    for (let number = 1; ; number++) {
        if (Date.now() >= deadline) return false;
        const timeoutMs = () => Math.max(1, Math.min(page.getDefaultTimeout() || 30000, deadline - Date.now()));
        let response = await navigate(page, `${ON_SALE}?page=${number}&limit=50`, { waitForIdle: false, timeoutMs: deadline - Date.now() });
        if (!usablePageResponse(response) || new URL(page.url()).pathname.replace(/\/$/, '') !== '/listings/onsale') return false;
        let result = await waitForOnSaleListingIds(page, number, { timeoutMs: timeoutMs() });
        if (response?.status() === 304 && result.leftPage) return false;
        if (response?.status() === 304 && !result.ids.length && !result.empty) {
            await page.setCacheEnabled(false);
            try {
                response = await navigate(page, `${ON_SALE}?page=${number}&limit=50`, { waitForIdle: false, timeoutMs: deadline - Date.now() });
                if (!usablePageResponse(response) || new URL(page.url()).pathname.replace(/\/$/, '') !== '/listings/onsale') return false;
                result = await waitForOnSaleListingIds(page, number, { timeoutMs: timeoutMs() });
            } finally { await page.setCacheEnabled(true); }
        }
        if (result.leftPage) return false;
        const ids = result.ids;
        if (ids.includes(id)) return Date.now() < deadline;
        const signature = JSON.stringify(ids);
        if (ids.length < 50 || seen.has(signature) || Date.now() >= deadline) return false;
        seen.add(signature);
    }
}

async function waitForPublished(page, context, {
    timeoutMs = CONFIRMATION_TIMEOUT_MS, retryDelayMs = 5000,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = () => {}
} = {}) {
    if (typeof context === 'string' || !context) context = { id: context, before: [] };
    const deadline = Date.now() + timeoutMs;
    let state;
    try {
        // A captured copy ID is enough to begin read-only On Sale checks after
        // a short grace for late prompts. An unchanged preview is not a failure.
        const observationMs = context.id ? Math.max(1, Math.min(5000, timeoutMs / 3)) : Math.max(1, timeoutMs);
        const result = await waitWithPopups(page, publicationDOM, [context], observationMs);
        try { state = await result.jsonValue(); } finally { await result.dispose(); }
    } catch (error) {
        if (error.name !== 'TimeoutError') throw error;
        state = { kind: 'timeout' };
    }
    const receiptIds = (state.links || []).map(listingId).filter(Boolean);
    const id = listingId(state.url) || (new Set(receiptIds).size === 1 ? receiptIds[0] : null) || context.id;
    if (!id) {
        if (state.kind === 'receipt') return null; // Explicit success; count it, but do not guess an ID for deletion.
        throw new Error('On Sale/publication was reached without an identifiable copied listing ID. The submission may have posted; check Gameflip before restarting. No deletion was attempted.');
    }
    log('Verifying the submitted listing in On Sale (without submitting it again)...');
    let lastVerificationError;
    do {
        if (Date.now() >= deadline) break;
        try {
            if (await findPostedOnSale(page, id, deadline)) return id;
        } catch (error) {
            const transient = error.name === 'TimeoutError' || changingContext(error) ||
                /^Timed out waiting for the current page's requests to settle/.test(error.message);
            if (page.isClosed() || !transient) {
                throw new Error(`The submission was recorded, but On Sale verification failed: ${error.message} ` +
                    'Check Gameflip before restarting. It was not submitted again, and no deletion was attempted.', { cause: error });
            }
            lastVerificationError = error;
            if (Date.now() < deadline) log('On Sale check timed out or changed during navigation; retrying read-only within the confirmation window...');
        }
        if (state.kind === 'error' || Date.now() >= deadline) break;
        await sleep(Math.min(retryDelayMs, deadline - Date.now()));
    } while (Date.now() < deadline);
    throw new Error('The submission was recorded, but the listing could not be verified in On Sale. ' +
        'It may have posted; check Gameflip before restarting. It was not submitted again, and no deletion was attempted.',
        { cause: lastVerificationError });
}

module.exports = {
    listingId, findControl, clickElement, clickControl, waitForControl, advanceEditor, navigate, dismissPopup,
    deleteOldestListing, capturePublication, waitForPublished, settle, usablePageResponse, pendingListingRequests, changingContext
};
