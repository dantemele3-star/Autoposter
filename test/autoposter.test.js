const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const puppeteer = require('puppeteer');
const controls = require('../listing-controls');
const drafts = require('../drafts');
const { ActionPacer, setPagePacer } = require('../pacing');
const budgets = require('../posting-budget');
const diagnostics = require('../run-log');
const sessions = require('../chrome-session');
const preparation = require('../draft-preparation');
const draftRefresh = require('../draft-refresh');

const OLD = '11111111-1111-4111-8111-111111111111';
const RECENT = '22222222-2222-4222-8222-222222222222';
const NEW = '33333333-3333-4333-8333-333333333333';
const NEXT = '44444444-4444-4444-8444-444444444444';
const itemUrl = id => `https://gameflip.com/item/example/${id}`;
let browser, page, state;
const stateFolders = [];

before(async () => {
    browser = await puppeteer.launch({
        headless: true,
        executablePath: process.env.CHROME_PATH || undefined,
        args: process.env.CI ? ['--no-sandbox'] : []
    });
});
after(async () => browser?.close());
beforeEach(async () => {
    state = { listings: [RECENT, OLD], visits: [], requests: [], deleted: [], published: [], posts: 0, drafts: 1, offSale: [], delistedIds: [] };
    page = await browser.newPage();
    state.cacheEnabled = true;
    const setCacheEnabled = page.setCacheEnabled.bind(page);
    page.setCacheEnabled = async enabled => {
        state.cacheEnabled = enabled;
        return setCacheEnabled(enabled);
    };
    let actionClock = 0;
    setPagePacer(page, new ActionPacer({ now: () => actionClock, sleep: async ms => { actionClock += ms; } }));
    const setPageTimeout = page.setDefaultTimeout.bind(page);
    page.setDefaultTimeout = ms => setPageTimeout(Math.min(ms, 5000));
    page.setDefaultTimeout(1500);
    // Keep missing-control failures fast without applying that shortened test
    // timeout to Chromium navigations on a loaded cloud worker.
    page.setDefaultNavigationTimeout(30000);
    await page.setRequestInterception(true);
    page.on('request', async request => {
        const url = new URL(request.url());
        state.visits.push(url.pathname);
        state.requests.push(url.href);
        let body;
        if (url.hostname === 'www.facebook.com' && ['/tr/', '/dialog/oauth', '/privacy_sandbox/pixel/register/trigger/'].includes(url.pathname)) {
            // Reproduce the log's tracking Document that never finishes.
            state.facebookRequests = (state.facebookRequests || 0) + 1;
            if (state.facebookRedirect && url.pathname === '/tr/') {
                await request.respond({ status: 302, headers: { location: 'https://www.facebook.com/privacy_sandbox/pixel/register/trigger/' } });
            }
            return;
        } else if (url.pathname === '/api/listings') {
            if (state.draftDataNeverReady) return;
            await new Promise(resolve => global.setTimeout(resolve, state.draftDataDelay));
            try { await request.respond({ status: 200, contentType: 'application/json', body: '{}' }); }
            catch (error) {
                if (!/closed|No resource|Invalid InterceptionId/i.test(error.message)) throw error;
            }
            return;
        } else if (url.pathname === '/api/v1/listing') {
            if (state.staleSaleListingFetch) return;
            body = '{}';
        } else if (url.pathname === '/fixture/background') {
            // Polling keeps the draft document busy. Individual responses still
            // complete, so leaving that document can drain the outstanding work.
            await new Promise(resolve => global.setTimeout(resolve, 150));
            try { await request.respond({ status: 200, contentType: 'application/json', body: '{}' }); }
            catch (error) {
                if (!/closed|No resource|Invalid InterceptionId/i.test(error.message)) throw error;
            }
            return;
        } else if (url.pathname === '/fixture/sorted') {
            await new Promise(resolve => global.setTimeout(resolve, 80));
            body = JSON.stringify([...state.listings].sort());
        } else if (url.pathname === '/fixture/publish') {
            if (!state.rejectPost) {
                state.posts++;
                state.published.push(url.searchParams.get('id'));
                const currentState = state;
                const activate = () => currentState.listings.unshift(url.searchParams.get('id'));
                if (state.indexAfterSaleReads) state.pendingIndex = activate;
                else activate();
                state.afterPost?.();
            }
            body = '{}';
        } else if (url.pathname === '/fixture/delist') {
            const id = url.searchParams.get('id');
            state.delisted = (state.delisted || 0) + 1;
            state.delistedIds.push(id);
            if (!state.rejectDelist) {
                state.listings = state.listings.filter(value => value !== id);
                state.offSale.push(id);
            }
            body = JSON.stringify({ success: !state.rejectDelist });
        } else if (url.pathname === '/fixture/delete') {
            const id = url.searchParams.get('id');
            state.deleted.push(id);
            if (!state.rejectDelete) {
                state.listings = state.listings.filter(value => value !== id);
                state.offSale = state.offSale.filter(value => value !== id);
            }
            body = '{}';
        } else if (url.pathname === '/fixture/decline' || url.pathname === '/fixture/accept') {
            const key = url.pathname.endsWith('/decline') ? 'declines' : 'accepts';
            state[key] = (state[key] || 0) + 1;
            body = '{}';
        } else {
            body = fixture(url);
        }
        await request.respond({ status: state.documentStatus?.(url) || 200,
            contentType: url.pathname.startsWith('/fixture/') ? 'application/json' : 'text/html', body });
    });
    const goto = page.goto.bind(page);
    page.goto = async (url, options) => {
        const response = await goto(url, options);
        if (state.facebookTracking) {
            // The reported navigation had already completed before readiness
            // was blocked by the tracker; reproduce that ordering explicitly.
            await page.evaluate(path => {
                const tracker = document.createElement('iframe');
                tracker.style.display = 'none';
                tracker.src = `https://www.facebook.com${path}`;
                document.body.appendChild(tracker);
            }, state.facebookPath || '/tr/');
        }
        return response;
    };
});
afterEach(async () => {
    if (page && !page.isClosed()) await page.close();
    for (const folder of stateFolders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

// Every browser request is intercepted. No account, cookie or Gameflip network
// access is used; these fixtures reproduce the competing navigation/dropdowns.
function fixture(url) {
    const id = controls.listingId(url.href);
    const backgroundPolling = '<script>fetch("/fixture/background").catch(() => {}); setInterval(() => fetch("/fixture/background").catch(() => {}), 100)</script>';
    let content = '';
    if (url.pathname === '/listings/draft') {
        const pages = (state.draftPages || [[NEW, NEXT].slice(0, state.drafts)]).map(ids => [...ids]);
        const offSale = state.staleDraftCache && state.cacheEnabled ? [] : state.offSale;
        for (const id of offSale) {
            if (pages.at(-1).length >= 50) pages.push([]);
            pages.at(-1).push(id);
        }
        const number = state.ignorePage ? 1 : Number(url.searchParams.get('page') || 1);
        const ids = pages[number - 1] || [];
        if (!ids.length && !state.blankDraftPage) content += '<p class="empty-state">No drafts found.</p>';
        content += ids.map(id => {
            if (state.offSale.includes(id)) return saleRow(id, true);
            const copy = state.copyWrapper
                ? `<div data-listing-id="${id}"><a href="/item/source/${id}">Source draft</a>
                    <span class="tool-duplicate"><button onpointerdown="window.pressed=true"
                        onclick="if(window.pressed) location.href='/listings/${id}/edit'">Copy</button></span></div>`
                : `<a class="${state.decorativeCopyIcons ? '' : 'tool-duplicate'}" target="_blank" href="${state.sharedCopyLink ? '/listings/copy' : state.queryEditor ? `/listing/edit?id=${id}` : `/listings/${id}/edit` }"
                    ${state.copyRedirect ? `onclick="event.preventDefault(); location.href='${state.copyRedirect}'"`
                        : state.blockCopy || state.blockCopyId === id ? 'onclick="event.preventDefault()"' : ''}>${state.decorativeCopyIcons ? '<span class="tool-duplicate" aria-hidden="true">Copy</span>' : 'Create a copy in Draft'}</a>`;
            if (!state.draftEditControls) return copy;
            const edit = state.editMissingId === id ? '' : `<button class="btn btn-outline-secondary tool-btn tool-edit" aria-label="Edit" data-bs-original-title="Edit"
                ${state.editDisabledId === id ? 'disabled' : ''} ${state.editHiddenId === id ? 'style="display:none"' : ''}
                onclick="${state.blockEditId === id ? '' : `location.href='${state.editRedirect || `/listings/${id}/edit?refresh=1`}'`}"><span class="fa fa-edit" aria-hidden="true"></span></button>`;
            return `<div class="draft-row" data-listing-id="${id}">${copy}${edit}${state.duplicateEditId === id ? edit : ''}</div>`;
        }).join('');
        if (state.pager === 'none') {
            content += '<section><button disabled>Next</button></section>';
        } else if (state.pager === 'buttons') {
            content += `<div class="paginator"><button aria-label="Next page" ${number >= pages.length ? 'disabled' : ''}>›</button></div>`;
        } else if (state.pager === 'numbers') {
            content += '<div class="pagination">' + pages.map((_, index) =>
                `<button ${index + 1 === number ? 'aria-current="page"' : ''}>${index + 1}</button>`).join('') + '</div>';
        } else {
            content += `<ul class="pagination"><li ${number >= pages.length ? 'class="disabled"' : ''}>
                <a aria-label="Next" href="?page=${number + 1}&limit=50">Next</a></li></ul>`;
        }
        if (state.popup) content += '<div class="modal" role="dialog"><button onclick="this.parentElement.style.display=\'none\'">Not now</button></div>';
        if (state.backgroundDraftTraffic) content += backgroundPolling;
        if (state.reopenFrameRace) content += '<iframe title="Background widget" src="https://widgets.example.test/background-widget"></iframe>';
        if (state.draftRowDelay || state.draftsNeverReady || state.blankDraftPage) content += `<script>
            const region = document.querySelector('.listings-container');
            const copies = [...region.querySelectorAll('.tool-duplicate')];
            const savedRows = copies.map(el => el.outerHTML);
            copies.forEach(el => el.remove());
            ${state.blankDraftPage ? '' : state.draftLoadingIcon
                ? `region.insertAdjacentHTML('beforeend', '<span class="spinner" aria-hidden="true">Loading drafts...</span>');`
                : `region.setAttribute('aria-busy', 'true');`}
            ${state.draftRowDelay ? `setTimeout(() => region.insertAdjacentHTML('beforeend', savedRows.slice(0, 1).join('')), 100);
                setTimeout(() => { region.insertAdjacentHTML('beforeend', savedRows.slice(1).join(''));
                    region.setAttribute('aria-busy', 'false'); region.querySelector('.spinner')?.remove(); }, ${state.draftRowDelay});` : ''}
        </script>`;
        if (state.draftDataDelay || state.draftDataNeverReady) content += `<script>
            const region = document.querySelector('.listings-container');
            const remaining = [...region.querySelectorAll('.tool-duplicate')].slice(1);
            const savedRows = remaining.map(el => el.outerHTML);
            remaining.forEach(el => el.remove());
            fetch('/api/listings?page=${number}').then(response => response.json()).then(() => {
                region.insertAdjacentHTML('beforeend', savedRows.join(''));
            });
        </script>`;
    } else if (url.pathname.endsWith('/edit')) {
        const preview = state.queryEditor ? `/listing/preview?id=${id}` : `/listings/${id}/preview`;
        content = state.anchorDone
            ? `<a class="btn" href="${preview}">Done</a>`
            : `<button onclick="${state.blockDone ? '' : `location.href='${preview}'`}">Done</button>`;
    } else if (url.pathname.endsWith('/preview')) {
        const prompt = state.postPopup === 'iframe'
            ? '<iframe id="notification-frame" src="https://notifications.example.test/notification-prompt" style="position:fixed;inset:10px;width:500px;height:300px"></iframe>'
            : notificationPrompt(state.stickyPrompt ? '' : 'declinePrompt()', state.postPopup === 'custom');
        content = `<button onclick="submitFixtureListing()">List Item</button><div id="error" role="alert"></div>
            <script>
                function declinePrompt() { fetch('/fixture/decline').then(() => {
                    ${state.stayPreviewAfterPrompt ? "document.querySelector('.notification-prompt').remove()" : "location.href='/listings/onsale'"}
                }); }
                window.addEventListener('message', event => { if(event.data === 'declined') {
                    document.querySelector('#notification-frame').remove(); declinePrompt();
                }});
                async function submitFixtureListing() {
                    await fetch('/fixture/publish?id=${id}');
                    ${state.rejectPost ? "document.querySelector('#error').textContent='Post rejected'" : state.postPopup
                        ? `setTimeout(() => document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(prompt)}), ${state.popupDelay || 0});`
                        : state.stayPreview ? '' : state.publishToOnSale ? "location.href='/listings/onsale'" : `location.href='/item/example/${id}'`}
                }
            </script>`;
    } else if (url.pathname === '/notification-prompt') {
        content = notificationPrompt("parent.postMessage('declined', '*')");
    } else if (url.pathname === '/listings/onsale') {
        if (state.pendingIndex && (state.saleReads = (state.saleReads || 0) + 1) >= state.indexAfterSaleReads) {
            state.pendingIndex();
            state.pendingIndex = null;
        }
        const saleIds = state.salePages ? state.salePages[Number(url.searchParams.get('page') || 1) - 1] || [] : state.listings;
        content = `${state.saleListButton ? '<button>List Item</button>' : ''}<div class="dropdown" id="sort">
            <button class="dropdown-toggle" onclick="this.parentElement.classList.toggle('open')">Created: Newest</button>
            <div class="dropdown-menu">${state.sortBroken ? '' : `<button onclick="sortOldest()">Oldest</button>`}</div>
        </div><div id="rows">${saleIds.map(id => saleRow(id)).join('')}</div>
        <script>
            const saleRows = ${JSON.stringify(Object.fromEntries([...new Set([...saleIds, ...state.listings])].map(id => [id, saleRow(id)])))};
            async function delistRow(id) {
                const result = await fetch('/fixture/delist?id=' + id).then(r => r.json());
                if (!result.success) return;
                const row = document.querySelector('.sale-row[data-listing-id="' + id + '"]');
                ${state.moveDelisted ? 'row.remove();' : "row.querySelector('.tool-delist').remove(); row.querySelector('.tool-remove').style.display = '';"}
            }
            async function sortOldest() {
                document.querySelector('#sort button').textContent = 'Created: Oldest';
                document.querySelector('#sort').classList.remove('open');
                const ids = await fetch('/fixture/sorted').then(r => r.json());
                document.querySelector('#rows').innerHTML = ids.map(id => saleRows[id]).join('');
            }
        </script>`;
        if (state.saleRowsDelay) content += `<script>
            const saleRowsRegion = document.querySelector('.listings-container');
            const saleRowsContainer = document.querySelector('#rows');
            const savedSaleRows = saleRowsContainer.innerHTML;
            saleRowsContainer.innerHTML = '';
            saleRowsRegion.setAttribute('aria-busy', 'true');
            setTimeout(() => {
                saleRowsContainer.innerHTML = savedSaleRows;
                saleRowsRegion.setAttribute('aria-busy', 'false');
            }, ${state.saleRowsDelay});
        </script>`;
        if (state.staleSaleListingFetch) content += `<script>fetch('https://production-gameflip.fingershock.com/api/v1/listing').catch(() => {})</script>`;
        if (state.salePopup) content += notificationPrompt("fetch('/fixture/decline'); this.closest('.notification-prompt').remove()");
        if (state.backgroundOnSaleTraffic) content += backgroundPolling;
    } else if (id) {
        content = `<p>Public item ${id}: no On Sale row controls here.</p>`;
    }
    return `<!doctype html><style>
        body {min-height:600px} .dropdown-menu{display:none}.open>.dropdown-menu{display:block}
        #profile{position:fixed;right:0;top:0}#profile:hover>.dropdown-menu{display:block}
        a,button{display:block;margin:10px}.modal{position:fixed;inset:100px;background:white}
    </style><header><div class="dropdown" id="profile"><button>Profile</button>
        <div class="dropdown-menu"><a href="/listings/sold">Sold</a><a href="/listings/draft">Drafts</a>
            <button><span class="fa-power-off">Log out</span></button><button><span class="fa-trash">Wrong delete</span></button>
        </div></div></header><nav><a href="/listings/draft">Drafts</a><a href="/listings/sold">Sold</a></nav>
        <div class="listings-container">${content}</div>
        <div id="delete-confirmation" class="modal" role="dialog" style="display:none">
            <p>Delete this listing?</p><button class="btn btn-primary" onclick="confirmRemoval()">Delete</button>
        </div><script>
            function openRemoval(id) {
                const dialog = document.querySelector('#delete-confirmation');
                dialog.dataset.listingId = id;
                dialog.style.display = 'block';
            }
            function confirmRemoval() {
                const id = document.querySelector('#delete-confirmation').dataset.listingId;
                fetch('/fixture/delete?id=' + id).then(() => location.href='/listings/onsale');
            }
        </script>`;
}
// The two buttons below use the exact classes/labels supplied from Gameflip.
// Row wrappers are deliberately generic: production resolves ownership by ID.
function saleRow(id, offSale = false) {
    return `<div class="sale-row" data-listing-id="${id}"><div><a target="_blank" href="${itemUrl(id)}">Listing ${id}</a></div>
        <div class="tools"><a class="tool-duplicate" href="/listings/${id}/copy">Copy</a>
        ${offSale ? '' : `<button class="btn btn-outline-secondary tool-btn tool-delist" aria-label="Take off Sale" data-bs-original-title="Take off Sale"
            onclick="delistRow('${id}')"><span class="fa fa-power-off" aria-hidden="true"></span></button>`}
        <button style="${offSale ? '' : 'display:none'}" class="btn btn-outline-secondary tool-btn tool-remove" title="Delete" aria-label="Delete"
            onclick="openRemoval('${id}')"><span class="fa fa-trash" aria-hidden="true"></span></button></div></div>`;
}

function notificationPrompt(decline, custom = false) {
    const tag = custom ? 'div' : 'button';
    return `<div class="notification-prompt" style="position:fixed;inset:20px;background:#252225;z-index:1000">
        <div>BE THE FIRST!</div><p>Receive instant order updates, account alerts and special discounts?</p>
        <div><button onclick="fetch('/fixture/accept')">YES</button>
            <${tag} onclick="${decline}"><span>NOT</span> <span>NOW</span></${tag}></div></div>`;
}

function mainProcess({ random = Math.random, skipWaits = false, stateFolder, launchError, closeError, clipboard,
    publicationTimeoutMs = 5000, onLog = () => {}, submitClickError = false } = {}) {
    if (!stateFolder) {
        stateFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'autoposter-state-test-'));
        stateFolders.push(stateFolder);
    }
    const handlers = new Map();
    const logs = [];
    const openedLogs = [];
    let quitCount = 0;
    const win = { isDestroyed: () => false, webContents: { send: (_, message) => { logs.push(message); onLog(message); } } };
    let closed = false;
    const fakeBrowser = Object.assign(new EventEmitter(), { pages: async () => [page], close: async () => {
        closed = true;
        if (closeError) throw closeError;
    } });
    const electron = {
        app: Object.assign(new EventEmitter(), { getPath: () => stateFolder, whenReady: () => ({ then() {} }), requestSingleInstanceLock: () => true,
            quit() {
                const event = { prevented: false, preventDefault() { this.prevented = true; } };
                this.emit('before-quit', event);
                if (!event.prevented) quitCount++;
                return event;
            } }),
        BrowserWindow: { fromWebContents: () => win },
        ipcMain: { handle: (name, handler) => handlers.set(name, handler), on() {} },
        clipboard,
        shell: { showItemInFolder: file => openedLogs.push(['file', file]),
            openPath: async folder => { openedLogs.push(['folder', folder]); return ''; } }
    };
    let clock = Date.now();
    class TestClock extends Date { static now() { return clock += 300000; } }
    const testingControls = { ...controls, clickControl: async (target, action, options) => {
        await controls.clickControl(target, action, options);
        if (action === 'list' && submitClickError) throw new Error('Execution context was destroyed after the submission click');
    }, waitForPublished: (target, context, options) =>
        controls.waitForPublished(target, context, { ...options, timeoutMs: publicationTimeoutMs, retryDelayMs: 50 }) };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8'), {
        require: name => name === 'electron' ? electron : name === 'puppeteer'
            ? { launch: async () => { if (launchError) throw launchError; return fakeBrowser; } } : name === './listing-controls' ? testingControls
                : name === './draft-preparation' ? { prepareDraft: (target, item, options) =>
                    preparation.prepareDraft(target, item, { ...options, retryDelays: [0, 0] }) }
                    : name === './draft-refresh' ? draftRefresh
                    : name === './chrome-session' ? sessions : name === './drafts' ? drafts : name === './posting-budget' ? budgets
                    : name === './run-log' ? diagnostics : name === './package.json' ? require('../package.json') : require(name),
        process, console, setTimeout: global.setTimeout, AbortController, Math: Object.create(Math, { random: { value: random } }),
        Date: skipWaits ? TestClock : Date
    });
    return { handlers, logs, stateFolder, openedLogs, closed: () => closed,
        quit: () => electron.app.quit(), quitCount: () => quitCount };
}

test('oldest deletion ignores navigation/profile menus and waits for sorted rows', async () => {
    state.listings.unshift(NEW);
    await controls.navigate(page, 'https://gameflip.com/listings/onsale');
    await page.hover('#profile');
    const tabs = (await browser.pages()).length;
    const logs = [];
    await controls.deleteOldestListing(page, message => logs.push(message), NEW);
    assert.deepEqual(state.deleted, [OLD]);
    assert.deepEqual(state.listings, [NEW, RECENT]);
    assert.equal(state.visits.includes('/listings/sold'), false);
    assert.equal(state.visits.some(path => path.startsWith('/item/')), false);
    assert.equal(state.delisted || 0, 1);
    assert.deepEqual(state.delistedIds, [OLD]);
    assert.equal((await browser.pages()).length, tabs);
    assert.match(logs.at(-1), /Delete confirmation clicked/);
    assert.equal(await page.$eval('#profile', el => el.matches(':hover')), false);
});

test('On Sale maintenance takes off sale, deletes, and confirms only the oldest ID', async () => {
    state.listings.unshift(NEW);
    state.draftPages = [[NEXT]];
    const logs = [];
    await controls.deleteOldestListing(page, message => logs.push(message), NEW);
    assert.deepEqual(state.deleted, [OLD]);
    assert.deepEqual(state.listings, [NEW, RECENT]);
    assert.equal(state.delisted || 0, 1);
    assert.deepEqual(state.delistedIds, [OLD]);
    assert.equal(state.visits.some(path => path.startsWith('/item/')), false);
    const deletion = state.visits.indexOf('/fixture/delete');
    assert.ok(deletion >= 0);
    // The fixture redirects after Delete, just as the site can. The app must
    // not add another navigation, sorting request, or Drafts scan afterward.
    assert.deepEqual(state.visits.slice(deletion + 1).filter(path => path !== '/favicon.ico'), ['/listings/onsale']);
    assert.equal(state.visits.includes('/listings/draft'), false);
    assert.deepEqual(state.draftPages, [[NEXT]], 'The saved source draft is preserved');
    assert.equal(logs.some(message => /Deletion verification|deletion verified|absent from saved drafts/.test(message)), false);
});

test('title and toolbar Copy links for the same listing resolve to one Delete button', async () => {
    state.listings.unshift(NEW);
    const logs = [];
    await controls.deleteOldestListing(page, message => logs.push(message), NEW);
    assert.deepEqual(state.deleted, [OLD]);
    assert.equal(state.delisted || 0, 1);
    assert.deepEqual(state.delistedIds, [OLD]);
    assert.equal(state.visits.some(path => path.startsWith('/item/')), false);
    const snapshot = JSON.parse(logs.find(message => message.startsWith('On Sale controls: ')).slice('On Sale controls: '.length));
    assert.equal(snapshot.oldestId, OLD);
    assert.equal(snapshot.targetLinks, 2);
    assert.deepEqual(snapshot.remove, { total: 3, visible: 0, enabled: 0 });
    assert.deepEqual(snapshot.copy, { total: 3, visible: 3, enabled: 3 });
});

for (const action of ['row-delist', 'row-remove']) {
    test(`${action} rejects missing, disabled, hidden, ambiguous and foreign controls`, async () => {
        const selector = action === 'row-delist' ? '.tool-delist' : '.tool-remove';
        await controls.navigate(page, 'https://gameflip.com/listings/onsale');
        await page.evaluate(() => {
            document.querySelector('#sort button').textContent = 'Created: Oldest';
            document.querySelectorAll('.tool-remove').forEach(el => { el.style.display = ''; });
            document.querySelector('#rows').innerHTML = [...document.querySelectorAll('.sale-row')].reverse().map(row => row.outerHTML).join('');
            window.originalRows = document.querySelector('#rows').innerHTML;
            document.querySelector('header').insertAdjacentHTML('beforeend', '<button class="tool-remove" aria-label="Delete">Delete</button>');
        });
        const context = { oldestId: OLD, publishedId: NEW };
        const noTarget = async () => assert.equal(await page.evaluate(controls.findControl, action, context), null);
        for (const change of ['missing', 'disabled', 'aria-disabled', 'hidden', 'ambiguous', 'duplicate row', 'removed row', 'unsorted', 'conflicting ID']) {
            await page.evaluate(({ change, selector }) => {
                const root = document.querySelector('#rows');
                root.innerHTML = window.originalRows;
                const row = root.querySelector('.sale-row');
                const remove = row.querySelector(selector);
                switch (change) {
                    case 'missing': remove.remove(); break;
                    case 'disabled': remove.disabled = true; break;
                    case 'aria-disabled': remove.setAttribute('aria-disabled', 'true'); break;
                    case 'hidden': remove.style.display = 'none'; break;
                    case 'ambiguous': row.querySelector('.tools').append(remove.cloneNode(true)); break;
                    case 'duplicate row': root.append(row.cloneNode(true)); break;
                    case 'removed row': row.remove(); break;
                    case 'unsorted': document.querySelector('#sort button').textContent = 'Created: Newest'; break;
                    case 'conflicting ID': row.dataset.listingId = '33333333-3333-4333-8333-333333333333'; break;
                }
            }, { change, selector });
            await noTarget();
            await page.evaluate(() => { document.querySelector('#sort button').textContent = 'Created: Oldest'; });
        }
        assert.deepEqual(state.deleted, []);
        assert.equal(state.delisted || 0, 0);
    });
}

test('failed Take off Sale stops without pressing Delete or selecting another row', async () => {
    state.rejectDelist = true;
    await assert.rejects(controls.deleteOldestListing(page, () => {}, NEW), /delisted listing could not be located by ID/);
    assert.deepEqual(state.deleted, []);
    assert.deepEqual(state.delistedIds, [OLD]);
    assert.deepEqual(state.listings, [RECENT, OLD]);
});

test('a delisted listing moved to a later Drafts page is found by ID and fully deleted', async () => {
    state.moveDelisted = true;
    state.draftPages = [sourceIds(0x76000000, 50), sourceIds(0x76000032, 50), sourceIds(0x76000064, 5)];
    state.listings.unshift(NEW);
    await controls.deleteOldestListing(page, () => {}, NEW);
    assert.deepEqual(state.delistedIds, [OLD]);
    assert.deepEqual(state.deleted, [OLD]);
    assert.deepEqual(state.offSale, []);
    assert.deepEqual(state.listings, [NEW, RECENT]);
    assert.equal(state.cacheEnabled, true);
});

test('a delisted row found in Drafts is not scanned again after Delete confirmation', async () => {
    state.moveDelisted = true;
    state.staleDraftCache = true;
    await controls.deleteOldestListing(page, () => {}, NEW);
    assert.deepEqual(state.delistedIds, [OLD]);
    assert.deepEqual(state.deleted, [OLD]);
    assert.deepEqual(state.offSale, []);
    assert.deepEqual(state.visits.slice(state.visits.indexOf('/fixture/delete') + 1).filter(path => path !== '/favicon.ico'), ['/listings/onsale']);
    assert.equal(state.cacheEnabled, true);
});

test('delisted listing lookup rejects a reordered repeated Drafts page', async () => {
    const ids = sourceIds(0x77000000, 50);
    state.draftPages = [ids, [...ids].reverse()];
    await assert.rejects(drafts.findDraft(page, OLD), /only already scanned drafts/);
    assert.equal(state.cacheEnabled, true);
});

test('Take off Sale, row Delete and final confirmation retain two-second action spacing', async () => {
    await controls.navigate(page, 'https://gameflip.com/listings/onsale');
    await page.evaluate(() => {
        document.querySelector('#sort button').textContent = 'Created: Oldest';
        document.querySelector('#rows').innerHTML = [...document.querySelectorAll('.sale-row')].reverse().map(row => row.outerHTML).join('');
        window.confirmRemoval = () => {};
        window.clickTimes = [];
        document.addEventListener('click', event => {
            if (event.target.closest('.tool-delist, .tool-remove, #delete-confirmation button')) window.clickTimes.push(performance.now());
        });
    });
    setPagePacer(page);
    const context = { oldestId: OLD, publishedId: NEW };
    await controls.clickControl(page, 'row-delist', { context });
    await controls.clickControl(page, 'row-remove', { context });
    await controls.clickControl(page, 'confirm', { context });
    const times = await page.evaluate(() => window.clickTimes);
    assert.equal(times.length, 3);
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 1990, 'Deletion clicks were not paced by two seconds');
});

test('removal resolves the listing ID again after rows rerender during the action pause', async () => {
    state.listings.unshift(NEW);
    let clock = 0;
    setPagePacer(page, new ActionPacer({ now: () => clock, sleep: async ms => {
        clock += ms;
        await page.evaluate(() => {
            if (document.querySelector('#rows')) document.querySelector('#rows').innerHTML = document.querySelector('#rows').innerHTML;
        });
    } }));
    await controls.deleteOldestListing(page, () => {}, NEW);
    assert.deepEqual(state.deleted, [OLD]);
    assert.equal(state.delisted || 0, 1);
    assert.deepEqual(state.delistedIds, [OLD]);
});

test('a row replacement during the action pause cannot delete the new oldest or protected listing', async () => {
    await controls.navigate(page, 'https://gameflip.com/listings/onsale');
    await page.evaluate(() => {
        document.querySelector('#sort button').textContent = 'Created: Oldest';
        document.querySelectorAll('.tool-remove').forEach(el => { el.style.display = ''; });
        document.querySelector('#rows').innerHTML = [...document.querySelectorAll('.sale-row')].reverse().map(row => row.outerHTML).join('');
    });
    let clock = 0;
    setPagePacer(page, new ActionPacer({ now: () => clock, sleep: async ms => {
        clock += ms;
        await page.evaluate(() => { document.querySelector('.sale-row').remove(); });
    } }));
    await assert.rejects(controls.clickControl(page, 'row-remove', { context: { oldestId: OLD, publishedId: NEW } }), /verified oldest On Sale row/);
    assert.deepEqual(state.deleted, []);
    assert.equal(state.delisted || 0, 0);
});

test('removal cannot confirm an ambiguous Delete dialog or a changed oldest row', async () => {
    await controls.navigate(page, 'https://gameflip.com/listings/onsale');
    await page.evaluate(() => {
        document.querySelector('#sort button').textContent = 'Created: Oldest';
        document.querySelectorAll('.tool-remove').forEach(el => { el.style.display = ''; });
        document.querySelector('#rows').innerHTML = [...document.querySelectorAll('.sale-row')].reverse().map(row => row.outerHTML).join('');
    });
    const context = { oldestId: OLD, publishedId: NEW };
    await controls.clickControl(page, 'row-remove', { context });
    await page.evaluate(() => {
        document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><button class="btn btn-primary">Delete</button></div>');
    });
    assert.equal(await page.evaluate(controls.findControl, 'confirm', context), null);
    await page.evaluate(() => {
        document.querySelector('[role="dialog"]:not(#delete-confirmation)').remove();
        document.querySelector('.sale-row').remove();
    });
    assert.equal(await page.evaluate(controls.findControl, 'confirm', context), null);
    assert.deepEqual(state.deleted, []);
});

const sourceId = n => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
const sourceIds = (start, count) => Array.from({ length: count }, (_, index) => sourceId(start + index));

// Reproduce Chromium exposing a revalidation response while its cached HTML
// remains rendered. Intercepted HTTP 304 alone has no browser-cache body.
function cachedNavigation(matches) {
    const goto = page.goto.bind(page);
    page.goto = async (url, options) => {
        const response = await goto(url, options);
        return matches(new URL(url)) ? { ok: () => false, status: () => 304 } : response;
    };
}

for (const cachedPage of [1, 2]) {
    test(`cached HTTP 304 on draft page ${cachedPage} still produces the complete queue`, async () => {
        state.draftPages = [sourceIds(100, 50), [sourceId(150)]];
        cachedNavigation(url => url.pathname === '/listings/draft' && Number(url.searchParams.get('page')) === cachedPage);
        const queue = await drafts.scanDrafts(page, () => {});
        assert.equal(queue.length, 51);
        assert.equal(queue.at(-1).key, sourceId(150));
        assert.equal(state.posts, 0);
    });
}

test('an empty 304 cache response is checked without cache before ending the scan', async () => {
    state.draftPages = [sourceIds(100, 50), [sourceId(150)]];
    const goto = page.goto.bind(page);
    let cacheMiss = true;
    page.goto = async (url, options) => {
        const response = await goto(url, options);
        if (new URL(url).searchParams.get('page') === '2' && cacheMiss) {
            cacheMiss = false;
            await page.setContent('<!doctype html><body></body>');
            return { ok: () => false, status: () => 304 };
        }
        return response;
    };
    const logs = [];
    const queue = await drafts.scanDrafts(page, message => logs.push(message));
    assert.equal(queue.length, 51);
    assert.equal(state.requests.filter(url => new URL(url).searchParams.get('page') === '2').length, 2);
    assert.ok(logs.some(message => message.includes('checking once without cache')));
});

test('cached drafts and On Sale verification complete without resubmitting', async () => {
    state.publishToOnSale = true;
    cachedNavigation(url => ['/listings/draft', '/listings/onsale'].includes(url.pathname));
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, []);
});

test('304 without cached content cannot silently end a partially scanned queue', async () => {
    state.draftPages = [sourceIds(100, 50), []];
    cachedNavigation(url => url.searchParams.get('page') === '2');
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, false);
    assert.match(result.error, /page 2 still has no usable cached draft content/);
    assert.equal(state.posts, 0);
    assert.equal(main.logs.some(message => message.includes('Scan complete')), false);
});

test('304 does not bypass the repeated-page safeguard or expose a partial queue', async () => {
    state.draftPages = [sourceIds(100, 50)];
    state.pager = 'none';
    state.ignorePage = true;
    cachedNavigation(() => true);
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, false);
    assert.match(result.error, /page 2 repeated/);
    assert.equal(state.posts, 0);
    assert.equal(main.closed(), true);
});

test('an HTTP failure records the scan step, exact page, status, and stack before closing', async () => {
    state.draftPages = [sourceIds(100, 50), [sourceId(150)]];
    state.documentStatus = url => url.pathname === '/listings/draft' && url.searchParams.get('page') === '2' ? 403 : 200;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, false);
    assert.match(result.error, /Draft page 2 returned HTTP 403/);
    const logs = main.logs.join('\n');
    assert.match(logs, /HTTP 403 https:\/\/gameflip.com\/listings\/draft\?page=2&limit=50/);
    assert.match(logs, /paused during "Scanning all draft pages" after [\d.]+s; 0 confirmed posts/);
    assert.match(logs, /Page state: .*"draftCopies":1/);
    assert.match(logs, /Error details:\nError: Draft page 2/);
    assert.match(logs, /Closing Chrome for this session/);
    assert.ok(logs.includes(`Autoposter v${require('../package.json').version}`));
    const saved = fs.readFileSync(path.join(main.stateFolder, 'autoposter.log'), 'utf8');
    assert.match(saved, /Draft page 2 returned HTTP 403/);
    assert.equal(state.posts, 0);
});

test('Chrome launch failures are logged and release the run guard', async () => {
    const main = mainProcess({ launchError: new Error('Test Chrome startup failed') });
    for (let attempt = 0; attempt < 2; attempt++) {
        const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
        assert.equal(result.success, false);
        assert.equal(result.postedCount, 0);
        assert.match(result.error, /Test Chrome startup failed/);
    }
    assert.ok(main.logs.some(message => message.includes('paused during "Launching Chrome"')));
    assert.equal(main.closed(), false);
});

test('a Chrome cleanup failure preserves the original missing-editor error', async () => {
    state.blockCopy = true;
    const main = mainProcess({ closeError: new Error('Test cleanup failed') });
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, false);
    assert.match(result.error, /Done control in the draft editor/);
    assert.ok(main.logs.some(message => message.includes('Chrome cleanup: Test cleanup failed')));
    assert.equal(main.logs.some(message => message.includes('GHOST SESSION CLOSED')), false);
    assert.equal(state.posts, 0);
});

test('quitting during a recorded submission completes that item and Chrome cleanup before exiting', async () => {
    state.drafts = 2;
    let closing = false;
    const main = mainProcess({ onLog: message => {
        if (!closing && message.startsWith('Submission recorded:')) {
            closing = true;
            assert.equal(main.quit().prevented, true);
            assert.equal(main.closed(), false);
            assert.equal(main.quitCount(), 0);
        }
    } });
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true, loop: true });
    await Promise.resolve();
    assert.equal(closing, true);
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, [OLD]);
    assert.equal(main.closed(), true);
    assert.equal(main.quitCount(), 1);
    const history = JSON.parse(fs.readFileSync(path.join(main.stateFolder, 'posting-history.json')));
    assert.equal(history.submissions.length, 1);
    assert.ok(history.cooldownUntil > Date.now());
});

test('scans full pages without recognizable pagination and indexes every draft', async () => {
    state.draftPages = [sourceIds(100, 50), sourceIds(150, 50), sourceIds(200, 3)];
    state.pager = 'none';
    const queue = await drafts.scanDrafts(page, () => {});
    assert.equal(queue.length, 103);
    assert.equal(new Set(queue.map(draft => draft.key)).size, 103);
    assert.deepEqual(queue.at(-1), { key: sourceId(202), index: 2, page: 3 });
    const requested = state.requests.map(value => new URL(value)).filter(url => url.pathname === '/listings/draft');
    assert.deepEqual(requested.map(url => url.searchParams.get('page')), ['1', '2', '3']);
    assert.ok(requested.every(url => url.searchParams.get('limit') === '50'));
    assert.equal(state.posts, 0);
});

for (const pager of ['buttons', 'numbers']) {
    test(`scans all drafts with ${pager} pagination and a short first page`, async () => {
        state.draftPages = [[NEW, NEXT], [sourceId(500)]];
        state.pager = pager;
        const queue = await drafts.scanDrafts(page, () => {});
        assert.deepEqual(queue.map(draft => draft.key), [NEW, NEXT, sourceId(500)]);
        assert.equal(queue.at(-1).page, 2);
    });
}

test('an exact multiple of 50 is completed by checking the following empty page', async () => {
    state.draftPages = [sourceIds(100, 50), sourceIds(150, 50)];
    state.pager = 'none';
    const queue = await drafts.scanDrafts(page, () => {});
    assert.equal(queue.length, 100);
    assert.ok(state.requests.some(value => new URL(value).searchParams.get('page') === '3'));
});

test('a server that repeats page one pauses before posting any partial queue', async () => {
    state.draftPages = [sourceIds(100, 50)];
    state.pager = 'none';
    state.ignorePage = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, false);
    assert.match(result.error, /page 2 repeated/);
    assert.equal(result.postedCount, 0);
    assert.equal(state.posts, 0);
    assert.equal(state.visits.some(value => value.endsWith('/edit')), false);
});

test('ambiguous copy links pause during scanning instead of collapsing the queue to one item', async () => {
    state.drafts = 2;
    state.sharedCopyLink = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, false);
    assert.match(result.error, /Multiple draft rows share the same identity/);
    assert.equal(result.postedCount, 0);
    assert.equal(main.logs.some(message => message.includes('Processing Item')), false);
});

test('Stop during a multi-page scan returns no posting queue', async () => {
    state.draftPages = [sourceIds(100, 50), sourceIds(150, 50), [sourceId(200)]];
    state.pager = 'none';
    let stopped = false;
    const queue = await drafts.scanDrafts(page, message => {
        if (message === 'Found 50 drafts on page 2.') stopped = true;
    }, () => stopped);
    assert.deepEqual(queue, []);
    assert.equal(state.posts, 0);
});

test('selects the original draft ID after a new row shifts its scanned index', async () => {
    const queue = await drafts.scanDrafts(page, () => {});
    state.draftPages = [[sourceId(900), NEW]];
    await drafts.openDraft(page, queue[0], () => {});
    assert.equal(page.url(), `https://gameflip.com/listings/${NEW}/edit`);
});

test('two consecutive posts still use the original queue when drafts move between pages', async () => {
    state.draftPages = [[NEW], [NEXT]];
    state.afterPost = () => {
        if (state.posts === 1) state.draftPages = [[NEXT, sourceId(900)], [NEW]];
    };
    const main = mainProcess({ skipWaits: true });
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 2);
    assert.deepEqual(state.published, [NEW, NEXT]);
    assert.ok(main.logs.some(message => message.includes('locating it by listing ID')));
});

test('finishes all 53 drafts before randomizing and opening a draft from page two', async () => {
    state.draftPages = [sourceIds(100, 50), sourceIds(150, 3)];
    state.pager = 'none';
    let randomCalls = 0;
    const main = mainProcess({ random: () => randomCalls++ === 0 ? 0 : 0.999999 });
    let outcome;
    const run = main.handlers.get('process-drafts')({ sender: {} }, { randomize: true })
        .then(result => { outcome = result; return result; });
    try {
        const deadline = Date.now() + 15000;
        while (!main.logs.some(message => message.includes('Rate Limit Protection'))) {
            assert.equal(outcome, undefined, outcome?.error || 'Run ended before processing the full queue');
            assert.ok(Date.now() < deadline, 'Did not reach the inter-post wait');
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    } finally {
        await main.handlers.get('stop-drafts')();
        await run;
    }
    assert.equal(outcome.success, true, outcome.error);
    assert.equal(outcome.postedCount, 1);
    assert.deepEqual(state.published, [sourceId(152)]);
    const complete = main.logs.findIndex(message => message.includes('Scan complete: 53 unique drafts'));
    assert.ok(complete >= 0);
    assert.ok(complete < main.logs.findIndex(message => message.includes('Randomizing processing order')));
    assert.ok(complete < main.logs.findIndex(message => message.includes('Processing Item 1/53')));
    const requests = state.requests.map(value => new URL(value));
    const pageTwo = requests.findIndex(url => url.pathname === '/listings/draft' && url.searchParams.get('page') === '2');
    const firstCopy = requests.findIndex(url => url.pathname.endsWith('/edit'));
    assert.ok(pageTwo >= 0 && pageTwo < firstCopy);
});

test('scans 105 drafts before posting a selected ID, verifying publication and deleting only the oldest listing', async () => {
    const first = 0x60000000;
    state.draftPages = [sourceIds(first, 50), sourceIds(first + 50, 50), sourceIds(first + 100, 5)];
    state.pager = 'none';
    state.backgroundDraftTraffic = true;
    state.facebookTracking = true;
    state.postPopup = 'inline';
    state.stayPreviewAfterPrompt = true;
    let randomCalls = 0;
    let frameRaces = 0;
    page.on('frameattached', frame => {
        if (!state.reopenFrameRace) return;
        const original = frame.frameElement.bind(frame);
        let first = true;
        frame.frameElement = async () => {
            if (first) { first = false; frameRaces++; throw frameOwnerError(); }
            return original();
        };
    });
    const main = mainProcess({ random: () => randomCalls++ === 0 ? 0 : 0.999999, onLog: message => {
        if (message.includes('Scan complete: 105 unique drafts')) state.reopenFrameRace = true;
    } });
    let outcome;
    const run = main.handlers.get('process-drafts')({ sender: {} }, { randomize: true, maintainLimit: true })
        .then(result => { outcome = result; return result; });
    try {
        const deadline = Date.now() + 20000;
        while (!main.logs.some(message => message.includes('Rate Limit Protection'))) {
            assert.equal(outcome, undefined, JSON.stringify({ outcome, logs: main.logs }));
            assert.ok(Date.now() < deadline, `Did not finish count maintenance: ${JSON.stringify(main.logs.slice(-12))}`);
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    } finally {
        await main.handlers.get('stop-drafts')();
        await run;
    }
    assert.equal(outcome.success, true, outcome.error);
    assert.equal(outcome.postedCount, 1);
    assert.deepEqual(state.published, [sourceId(first + 104)]);
    assert.ok(frameRaces > 0, 'The cached-page iframe-owner race must actually execute');
    assert.deepEqual(state.deleted, [OLD]);
    assert.deepEqual(state.listings, [sourceId(first + 104), RECENT]);
    const scan = main.logs.findIndex(message => message.includes('Scan complete: 105 unique drafts'));
    assert.ok(scan >= 0 && scan < main.logs.findIndex(message => message.includes('Processing Item 1/105')));
    assert.ok(main.logs.findIndex(message => message.includes('Publication confirmed')) <
        main.logs.findIndex(message => message.includes('Oldest listing Delete confirmation clicked')));
    const history = JSON.parse(fs.readFileSync(path.join(main.stateFolder, 'posting-history.json')));
    assert.equal(history.submissions.length, 1);
    assert.ok(history.cooldownUntil > Date.now());
});

function frameOwnerError() {
    return Object.assign(new Error('Protocol error (DOM.getFrameOwner): Frame with the given id was not found.'), { name: 'ProtocolError' });
}

for (const detached of [false, true]) {
    test(`popup checks tolerate an iframe-owner race (detach event delivered=${detached}) and still dismiss a live prompt`, async () => {
        await page.setContent('<iframe id="stale"></iframe><iframe id="live"></iframe>');
        const frames = page.frames().filter(frame => frame !== page.mainFrame());
        const [stale, live] = frames;
        await live.setContent(notificationPrompt("window.declines = (window.declines || 0) + 1; this.closest('.notification-prompt').remove()"));
        const original = stale.frameElement.bind(stale);
        let races = 0;
        stale.frameElement = async () => {
            if (!races) {
                races++;
                if (detached) await page.$eval('#stale', el => el.remove());
                throw frameOwnerError();
            }
            return original();
        };
        assert.equal(await controls.dismissPopup(page), true);
        assert.equal(races, 1);
        assert.equal(await live.evaluate(() => window.declines), 1);
        assert.equal(state.accepts || 0, 0);
        assert.equal(await live.$('.notification-prompt'), null);
    });
}

for (const target of ['main', 'child']) {
    test(`popup checks still propagate unexpected ${target}-frame protocol failures`, async () => {
        await page.setContent('<iframe></iframe>');
        if (target === 'main') {
            page.mainFrame().evaluateHandle = async () => { throw new Error('Protocol error (Runtime.evaluate): Internal error'); };
        } else {
            const child = page.frames().find(frame => frame !== page.mainFrame());
            child.frameElement = async () => { throw new Error('Protocol error (DOM.getFrameOwner): Internal error'); };
        }
        await assert.rejects(controls.dismissPopup(page), /Internal error/);
        assert.equal(state.posts, 0);
    });
}

test('popup checks do not hide a closed browser page', async () => {
    await page.close();
    await assert.rejects(controls.dismissPopup(page), /closed|detached/i);
});

test('draft readiness retries an execution-context replacement before choosing the source ID', async () => {
    page.setDefaultTimeout(5000);
    const queue = await drafts.scanDrafts(page, () => {});
    const evaluate = page.evaluate.bind(page);
    let replacements = 0;
    page.evaluate = async (fn, ...args) => {
        if (fn.name === 'draftReadiness' && !replacements) {
            replacements++;
            throw new Error('Execution context was destroyed, most likely because of a navigation.');
        }
        return evaluate(fn, ...args);
    };
    assert.equal(await drafts.openDraft(page, queue[0], () => {}), true);
    const done = await controls.waitForControl(page, 'done');
    await done.dispose();
    assert.equal(replacements, 1);
    assert.equal(new URL(page.url()).pathname, `/listings/${NEW}/edit`);
    assert.equal(state.posts, 0);
});

test('initial Drafts navigation and scanning succeed with persistent background traffic', async () => {
    state.backgroundDraftTraffic = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, JSON.stringify({ result, logs: main.logs }));
    assert.equal(result.postedCount, 1);
    assert.deepEqual(state.published, [NEW]);
});

test('draft readiness uses the clickable parent of a decorative aria-hidden copy icon', async () => {
    state.decorativeCopyIcons = true;
    state.backgroundDraftTraffic = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, JSON.stringify({ result, logs: main.logs }));
    assert.deepEqual(state.published, [NEW]);
});

test('draft scanning waits for delayed batches and loading indicators before ending a short page', async () => {
    page.setDefaultTimeout(5000);
    state.draftPages = [sourceIds(100, 50), sourceIds(150, 5)];
    state.draftRowDelay = 1800;
    state.backgroundDraftTraffic = true;
    const queue = await drafts.scanDrafts(page, () => {});
    assert.equal(queue.length, 55);
    assert.equal(queue.at(-1).key, sourceId(154));
    assert.equal(state.posts, 0);
});

test('a visible decorative loading spinner prevents accepting the first partial draft batch', async () => {
    page.setDefaultTimeout(5000);
    state.draftPages = [sourceIds(100, 50), sourceIds(150, 5)];
    state.draftRowDelay = 1800;
    state.draftLoadingIcon = true;
    const queue = await drafts.scanDrafts(page, () => {});
    assert.equal(queue.length, 55);
    assert.equal(queue.at(-1).key, sourceId(154));
});

for (const problem of ['draftsNeverReady', 'blankDraftPage']) {
    test(`an unfinished draft page (${problem}) cannot be accepted as an empty completed scan`, async () => {
        page.setDefaultTimeout(1500);
        state[problem] = true;
        const logs = [];
        await assert.rejects(drafts.scanDrafts(page, message => logs.push(message)), /draft page .*ready|draft page .*load/i);
        assert.equal(logs.some(message => message.includes('Scan complete')), false);
        assert.equal(state.posts, 0);
    });
}

test('draft scanning waits for a listing-data response before accepting stable partial rows', async () => {
    page.setDefaultTimeout(5000);
    state.draftPages = [sourceIds(100, 50), sourceIds(150, 5)];
    state.draftDataDelay = 1800;
    state.backgroundDraftTraffic = true;
    const queue = await drafts.scanDrafts(page, () => {});
    assert.equal(queue.length, 55);
    assert.equal(queue.at(-1).key, sourceId(154));
    assert.equal(state.posts, 0);
});

test('unfinished listing-data requests cannot turn a partial page into a complete queue', async () => {
    state.drafts = 2;
    state.draftDataNeverReady = true;
    const logs = [];
    await assert.rejects(drafts.scanDrafts(page, message => logs.push(message)), /listing-data requests=1.*\/api\/listings/);
    assert.equal(logs.some(message => message.includes('Scan complete')), false);
    assert.equal(state.posts, 0);
});

test('clicks the real copy button inside its wrapper and accepts an anchor Done control', async () => {
    state.copyWrapper = true;
    state.anchorDone = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
});

test('dismisses a promotion modal before clicking the draft copy control', async () => {
    state.popup = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
});

for (const kind of ['inline', 'custom', 'iframe']) {
    test(`dismisses a late BE THE FIRST notification ${kind} after posting without resubmitting`, async () => {
        state.postPopup = kind;
        state.popupDelay = 250;
        const main = mainProcess();
        const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
        assert.equal(result.success, true, `${result.error}\n${main.logs.join('\n')}`);
        assert.equal(result.postedCount, 1);
        assert.equal(state.posts, 1);
        assert.equal(state.declines, 1);
        assert.equal(state.accepts || 0, 0);
        assert.deepEqual(state.deleted, []);
        assert.ok(main.logs.some(message => message.includes('popup detected')));
        assert.ok(main.logs.some(message => message.includes('popup dismissal confirmed')));
        assert.match(fs.readFileSync(path.join(main.stateFolder, 'autoposter.log'), 'utf8'), /popup dismissal confirmed/);
    });
}

test('post-publication and On Sale notification prompts do not prevent oldest-listing maintenance', async () => {
    state.postPopup = 'inline';
    state.salePopup = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true });
    assert.equal(result.success, true, `${result.error}\n${main.logs.join('\n')}`);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, [OLD]);
    assert.equal(state.listings.length, 2);
    assert.equal(state.accepts || 0, 0);
});

test('a notification popup that cannot be dismissed stops with the original submission preserved', async () => {
    state.postPopup = 'inline';
    state.stickyPrompt = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true });
    assert.equal(result.success, false);
    assert.match(result.error, /notification popup stayed visible/);
    assert.equal(state.posts, 1);
    assert.equal(result.postedCount, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(main.stateFolder, 'posting-history.json'))).submissions.length, 1);
    assert.deepEqual(state.deleted, []);
});

test('a popup that appears while waiting for Done is dismissed with the click delay preserved', async () => {
    setPagePacer(page);
    page.getDefaultTimeout = () => 10000;
    await page.setContent('<button id="done" style="display:none" onclick="window.doneAt=performance.now()">Done</button>');
    const markup = notificationPrompt("window.dismissedAt=performance.now(); document.querySelector('#done').style.display='block'; this.closest('.notification-prompt').remove()");
    await page.evaluate(html => setTimeout(() => document.body.insertAdjacentHTML('beforeend', html), 100), markup);
    await controls.clickControl(page, 'done');
    const timing = await page.evaluate(() => ({ done: window.doneAt, dismissed: window.dismissedAt }));
    assert.ok(timing.done - timing.dismissed >= 1990, JSON.stringify(timing));
});

test('unrelated Not Now controls and hidden notification iframes are left alone', async () => {
    const markup = notificationPrompt("window.incorrectlyDismissed=true");
    await page.setContent('<button onclick="window.incorrectlyDismissed=true">Not Now</button><iframe style="display:none"></iframe>');
    const frame = page.frames().find(frame => frame !== page.mainFrame());
    await frame.setContent(markup);
    assert.equal(await controls.dismissPopup(page), false);
    assert.equal(await page.evaluate(() => Boolean(window.incorrectlyDismissed)), false);
    assert.equal(await frame.evaluate(() => Boolean(window.incorrectlyDismissed)), false);
});

test('the log-folder action opens the saved file independently of posting', async () => {
    const main = mainProcess();
    assert.equal((await main.handlers.get('open-logs')()).success, true);
    assert.deepEqual(main.openedLogs.at(-1), ['folder', main.stateFolder]);
    const file = path.join(main.stateFolder, 'autoposter.log');
    fs.writeFileSync(file, 'Previously saved run');
    assert.equal((await main.handlers.get('open-logs')()).success, true);
    assert.deepEqual(main.openedLogs.at(-1), ['file', file]);
    assert.equal(state.posts, 0);
});

test('a copy action that stays on Drafts identifies the exact missing step', async () => {
    state.blockCopy = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, false);
    assert.match(result.error, /Done control in the draft editor on \/listings\/draft/);
    assert.equal(result.postedCount, 0);
    assert.equal(state.posts, 0);
    assert.equal(main.logs.filter(message => message.startsWith('Retrying the same source draft')).length, 2);
});

test('an ignored Copy recovers the same source ID after rows move and submits only once', async () => {
    state.blockCopy = true;
    let beforeRetry;
    const main = mainProcess({ onLog: message => {
        if (message.startsWith('Retrying the same source draft')) {
            beforeRetry = { posts: state.posts, historyExists: fs.existsSync(path.join(main.stateFolder, 'posting-history.json')) };
            state.blockCopy = false;
            state.draftPages = [[NEXT, NEW]];
        }
    } });
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true });
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.deepEqual(beforeRetry, { posts: 0, historyExists: false });
    assert.deepEqual(state.published, [NEW]);
    assert.deepEqual(state.deleted, [OLD]);
    assert.ok(main.logs.some(message => /Recovery page state:.*"kind":"drafts"/.test(message)));
    assert.equal(JSON.parse(fs.readFileSync(path.join(main.stateFolder, 'posting-history.json'))).submissions.length, 1);
});

test('an editor stuck on Done reopens the same source and submits only the ready preview', async () => {
    state.blockDone = true;
    const main = mainProcess({ onLog: message => {
        if (message.startsWith('Retrying the same source draft')) state.blockDone = false;
    } });
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true });
    assert.equal(result.success, true, result.error);
    assert.deepEqual(state.published, [NEW]);
    assert.deepEqual(state.deleted, [OLD]);
    assert.ok(main.logs.some(message => /Recovery page state:.*"kind":"editor"/.test(message)));
    assert.equal(JSON.parse(fs.readFileSync(path.join(main.stateFolder, 'posting-history.json'))).submissions.length, 1);
});

test('a repeatedly stuck source is skipped and the next source still posts', async () => {
    state.drafts = 2;
    state.blockCopyId = NEW;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true });
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.deepEqual(state.published, [NEXT]);
    assert.deepEqual(state.deleted, [OLD]);
    assert.equal(main.logs.filter(message => message.startsWith('Retrying the same source draft')).length, 2);
    assert.ok(main.logs.some(message => message.includes(`Skipping source draft ${NEW}`)));
    assert.equal(JSON.parse(fs.readFileSync(path.join(main.stateFolder, 'posting-history.json'))).submissions.length, 1);
});

test('three consecutive preparation failures pause before trying another source', async () => {
    state.draftPages = [sourceIds(0x78000000, 4)];
    state.blockCopy = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, false);
    assert.equal(result.postedCount, 0);
    assert.equal(state.posts, 0);
    assert.equal(main.logs.filter(message => message.startsWith('Skipping source draft')).length, 3);
    assert.equal(main.logs.filter(message => message.startsWith('Source draft:')).length, 3);
    assert.equal(fs.existsSync(path.join(main.stateFolder, 'posting-history.json')), false);
});

test('Stop during recovery cancels reopening the draft without reserving a submission', async () => {
    state.blockCopy = true;
    const main = mainProcess({ onLog: message => {
        if (message.startsWith('Retrying the same source draft')) void main.handlers.get('stop-drafts')();
    } });
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, result.error);
    assert.equal(state.posts, 0);
    assert.equal(main.logs.filter(message => message.startsWith('Reopening draft page')).length, 1);
    assert.equal(fs.existsSync(path.join(main.stateFolder, 'posting-history.json')), false);
    assert.equal(main.closed(), true);
});

for (const destination of ['/listings/onsale', '/login']) {
    test(`a copy redirected to ${destination} cannot be mistaken for the listing preview`, async () => {
        state.copyRedirect = destination;
        state.saleListButton = true;
        const main = mainProcess();
        const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
        assert.equal(result.success, false);
        assert.equal(state.posts, 0);
        assert.deepEqual(state.deleted, []);
        assert.equal(main.logs.some(message => message.startsWith('Retrying the same source draft')), false);
        assert.equal(fs.existsSync(path.join(main.stateFolder, 'posting-history.json')), false);
    });
}

for (const rejected of [false, true]) {
    test(`a click error after reservation verifies read-only without submitting twice (rejected=${rejected})`, async () => {
        state.rejectPost = rejected;
        const main = mainProcess({ submitClickError: true });
        const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true });
        assert.equal(result.success, !rejected, result.error);
        assert.equal(result.postedCount, rejected ? 0 : 1);
        assert.equal(state.posts, rejected ? 0 : 1);
        assert.equal(state.visits.filter(value => value === '/fixture/publish').length, 1);
        assert.deepEqual(state.deleted, rejected ? [] : [OLD]);
        assert.equal(main.logs.some(message => message.startsWith('Retrying the same source draft')), false);
        const history = JSON.parse(fs.readFileSync(path.join(main.stateFolder, 'posting-history.json')));
        assert.equal(history.submissions.length, 1);
        assert.ok(history.cooldownUntil > Date.now());
    });
}

test('recognizes On Sale despite its List Item button and reads the copied ID from query parameters', async () => {
    state.queryEditor = true;
    state.publishToOnSale = true;
    state.saleListButton = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(main.stateFolder, 'posting-history.json'))).submissions.length, 1);
});

test('reads a copied listing ID from its form when the preview URL has no ID', async () => {
    await page.setContent(`<header><form><input name="id" value="${OLD}" type="hidden"><button>List Item</button></form></header>
        <form><input name="listing_id" value="${NEW}" type="hidden"><button>List Item</button></form>`);
    const context = await controls.capturePublication(page);
    assert.equal(context.id, NEW);
});

test('finds the submitted listing on a later On Sale page without resubmitting', async () => {
    state.publishToOnSale = true;
    state.afterPost = () => { state.salePages = [sourceIds(500, 50), [NEW]]; };
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.ok(state.requests.some(value => {
        const url = new URL(value);
        return url.pathname === '/listings/onsale' && url.searchParams.get('page') === '2';
    }));
});

test('rechecks delayed On Sale indexing without posting the listing twice', async () => {
    state.publishToOnSale = true;
    // Keep the first two reads stale, then expose the listing on a retry.
    // A wall-clock timer could fire before the first read on a busy machine.
    state.indexAfterSaleReads = 3;
    const main = mainProcess({ publicationTimeoutMs: 5000 });
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.equal(state.saleReads, 3);
    assert.deepEqual(state.deleted, []);
});

test('On Sale verification reads stable rendered rows instead of hanging on a stuck listing-data request', async () => {
    state.publishToOnSale = true;
    state.staleSaleListingFetch = true;
    // The stuck fetch mirrors the production log failure: an unfinished
    // production-gameflip.fingershock.com/api/v1/listing Fetch request.
    page.setDefaultTimeout(6000);
    const main = mainProcess({ publicationTimeoutMs: 12000 });
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, JSON.stringify({ result, logs: main.logs.slice(-12) }));
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.ok(state.requests.some(value => new URL(value).pathname === '/api/v1/listing'));
    assert.equal(main.logs.some(message => message.includes('could not be verified in On Sale')), false);
});

test('On Sale verification ignores a delayed row list until its loading state clears', async () => {
    state.publishToOnSale = true;
    state.saleRowsDelay = 1400;
    // Even with a short confirmation window, the busy On Sale page is not
    // accepted empty before its rows appear.
    page.setDefaultTimeout(4000);
    const main = mainProcess({ publicationTimeoutMs: 6000 });
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, JSON.stringify({ result, logs: main.logs.slice(-12) }));
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.ok(state.requests.some(value => {
        const url = new URL(value);
        return url.pathname === '/listings/onsale' && url.searchParams.get('page') === '1';
    }));
});

test('a submitted listing left on the preview is verified read-only after the UI wait', async () => {
    state.stayPreview = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
});

test('a pending Facebook tracking document cannot block publication verification or oldest maintenance', async () => {
    state.facebookTracking = true;
    state.postPopup = 'inline';
    state.stayPreviewAfterPrompt = true;
    const main = mainProcess({ publicationTimeoutMs: 5000 });
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true });
    assert.equal(result.success, true, JSON.stringify({ result, logs: main.logs }));
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, [OLD]);
    assert.equal(state.declines, 1);
    assert.equal(state.accepts || 0, 0);
    assert.ok(state.facebookRequests > 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(main.stateFolder, 'posting-history.json'))).submissions.length, 1);
});

test('non-tracking Facebook documents are still awaited before deleting listings', async () => {
    state.facebookTracking = true;
    state.facebookPath = '/dialog/oauth';
    state.listings.unshift(NEW);
    await assert.rejects(controls.deleteOldestListing(page, () => {}, NEW), /current page's requests.*facebook\.com\/dialog\/oauth/);
    assert.deepEqual(state.deleted, []);
});

test('redirects of the identified Facebook pixel remain excluded from readiness', async () => {
    state.facebookTracking = true;
    state.facebookRedirect = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true });
    assert.equal(result.success, true, JSON.stringify({ result, logs: main.logs }));
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, [OLD]);
    assert.ok(state.requests.some(url => new URL(url).pathname === '/privacy_sandbox/pixel/register/trigger/'));
});

test('known-ID verification bounds navigation by its remaining window and never submits again', async () => {
    state.stayPreview = true;
    state.rejectPost = true;
    await controls.navigate(page, `https://gameflip.com/listings/${NEW}/preview`);
    // No success/rejection UI hint: exercise the complete observation budget.
    await page.$eval('#error', el => el.removeAttribute('role'));
    await page.evaluate(() => document.querySelector('button').onclick = () => {});
    const goto = page.goto.bind(page);
    const navigationTimeouts = [];
    page.goto = (url, options) => { navigationTimeouts.push(options.timeout); return goto(url, options); };
    await assert.rejects(controls.waitForPublished(page, { id: NEW, before: [] }, {
        timeoutMs: 800, retryDelayMs: 20
    }), /could not be verified in On Sale/);
    assert.ok(navigationTimeouts.length > 0, 'Read-only verification should begin before the observation window is exhausted');
    assert.ok(navigationTimeouts.every(timeout => timeout > 0 && timeout <= 800),
        'Each navigation must receive a bounded share of the existing confirmation window');
    assert.equal(state.posts, 0);
    assert.deepEqual(state.deleted, []);
});

test('publication observation can outwait the ordinary page timeout and a visible List Item button', async () => {
    await page.setContent('<button>List Item</button><div id="feedback"></div>');
    const context = await controls.capturePublication(page);
    page.setDefaultTimeout(75);
    await page.evaluate(() => setTimeout(() => {
        document.querySelector('#feedback').innerHTML = '<div role="status">Your item was listed successfully.</div>';
    }, 300));
    assert.equal(await controls.waitForPublished(page, context, { timeoutMs: 1000 }), null);
});

test('Done retries one ignored trusted click on the same sell_item editor without submitting', async () => {
    await controls.navigate(page, `https://gameflip.com/listings/${NEW}/edit`);
    await page.evaluate(id => {
        history.replaceState({}, '', `/sell_item/${id}`);
        window.doneClicks = 0;
        document.body.innerHTML = `<button id="done">Done</button>`;
        document.querySelector('#done').onclick = event => {
            if (!event.isTrusted) return;
            if (++window.doneClicks === 2) document.body.innerHTML = '<button>List Item</button>';
        };
    }, NEW);
    await controls.advanceEditor(page, { timeoutMs: 7000 });
    assert.equal(await page.evaluate(() => window.doneClicks), 2);
    assert.equal(state.posts, 0);
    assert.deepEqual(state.deleted, []);
});

test('Done pauses after two ignored clicks instead of submitting or retrying indefinitely', async () => {
    await controls.navigate(page, `https://gameflip.com/listings/${NEW}/edit`);
    await page.evaluate(id => {
        history.replaceState({}, '', `/sell_item/${id}`);
        window.doneClicks = 0;
        document.body.innerHTML = '<button onclick="window.doneClicks++">Done</button>';
    }, NEW);
    await assert.rejects(controls.advanceEditor(page, { timeoutMs: 8000 }), /ignored twice/);
    assert.equal(await page.evaluate(() => window.doneClicks), 2);
    assert.equal(state.posts, 0);
    assert.deepEqual(state.deleted, []);
});

test('Done waits for a busy editor to finish initializing its click handler', async () => {
    await controls.navigate(page, `https://gameflip.com/listings/${NEW}/edit`);
    await page.evaluate(() => {
        window.doneClicks = 0;
        document.body.innerHTML = '<main aria-busy="true"><button>Done</button></main>';
        setTimeout(() => {
            document.querySelector('main').removeAttribute('aria-busy');
            document.querySelector('button').onclick = () => {
                window.doneClicks++;
                document.body.innerHTML = '<button>List Item</button>';
            };
        }, 1500);
    });
    await controls.advanceEditor(page, { timeoutMs: 5000 });
    assert.equal(await page.evaluate(() => window.doneClicks), 1);
    assert.equal(state.posts, 0);
});

test('Done never retries after the editor identity changes', async () => {
    await controls.navigate(page, `https://gameflip.com/listings/${NEW}/edit`);
    await page.evaluate(id => {
        document.querySelector('.listings-container button').onclick = () => history.replaceState({}, '', `/sell_item/${id}`);
    }, OLD);
    await assert.rejects(controls.advanceEditor(page, { timeoutMs: 6000 }), /identity changed/);
    assert.equal(controls.listingId(page.url()), OLD);
    assert.equal(state.posts, 0);
    assert.deepEqual(state.deleted, []);
});

test('actual browser click events respect the sampled randomized action delay', async () => {
    setPagePacer(page, new ActionPacer({ random: () => 0.75 }));
    await page.setContent('<button onclick="window.clicks.push(performance.now())">Done</button>');
    await page.evaluate(() => { window.clicks = []; });
    await controls.clickControl(page, 'done');
    await controls.clickControl(page, 'done');
    const clicks = await page.evaluate(() => window.clicks);
    assert.equal(clicks.length, 2);
    assert.ok(clicks[1] - clicks[0] >= 3490, 'Clicks did not respect the sampled 3.5-second delay');
});

test('finds a freshly rendered control after the action pause', async () => {
    await page.setContent('<button>Done</button>');
    let clock = 0;
    setPagePacer(page, new ActionPacer({ now: () => clock, sleep: async ms => {
        clock += ms;
        await page.evaluate(() => {
            document.querySelector('button').outerHTML = '<button onclick="window.clicked=true">Done</button>';
        });
    } }));
    await controls.clickControl(page, 'done');
    assert.equal(await page.evaluate(() => window.clicked), true);
});

test('restarting after one post preserves the cooldown before any new website action', async () => {
    const first = mainProcess();
    assert.equal((await first.handlers.get('process-drafts')({ sender: {} }, {})).postedCount, 1);
    const requestCount = state.requests.length;
    const second = mainProcess({ stateFolder: first.stateFolder });
    const run = second.handlers.get('process-drafts')({ sender: {} }, {});
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(second.logs.some(message => message.includes('randomized between 200 and 210 seconds')));
    assert.equal(state.requests.length, requestCount);
    await second.handlers.get('stop-drafts')();
    assert.equal((await run).postedCount, 0);
    assert.equal(state.posts, 1);
});

test('reaching 400 recorded submissions stops before the next draft is submitted', async () => {
    state.drafts = 2;
    const main = mainProcess();
    fs.writeFileSync(path.join(main.stateFolder, 'posting-history.json'), JSON.stringify({
        version: 1, cooldownUntil: 0,
        submissions: Array.from({ length: 399 }, (_, index) => Date.now() - (400 - index) * 1000)
    }));
    const result = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(result.success, false);
    assert.match(result.error, /Daily limit reached: 400/);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(main.stateFolder, 'posting-history.json'))).submissions.length, 400);
});

test('missing Oldest option stops without deleting any listing', async () => {
    state.sortBroken = true;
    await assert.rejects(controls.deleteOldestListing(page, () => {}, NEW), /Oldest option/);
    assert.deepEqual(state.deleted, []);
});

test('current On Sale traffic still blocks deletion instead of guessing sorted rows', async () => {
    state.listings.unshift(NEW);
    state.backgroundOnSaleTraffic = true;
    await assert.rejects(controls.deleteOldestListing(page, () => {}, NEW), /current page's requests to settle/);
    assert.deepEqual(state.deleted, []);
    assert.deepEqual(state.listings, [NEW, RECENT, OLD]);
});

test('a silent server rejection is not checked or logged as verified after Delete confirmation', async () => {
    state.rejectDelete = true;
    const logs = [];
    await controls.deleteOldestListing(page, message => logs.push(message), NEW);
    assert.deepEqual(state.listings, [RECENT]);
    assert.deepEqual(state.offSale, [OLD]);
    assert.deepEqual(state.deleted, [OLD]);
    assert.deepEqual(state.visits.slice(state.visits.indexOf('/fixture/delete') + 1).filter(path => path !== '/favicon.ico'), ['/listings/onsale']);
    assert.match(logs.at(-1), /Delete confirmation clicked/);
    assert.equal(logs.some(message => /deletion verified/.test(message)), false);
});

test('the newly published listing is protected when it is the only listing', async () => {
    state.listings = [NEW];
    await assert.rejects(controls.deleteOldestListing(page, () => {}, NEW), /newly posted listing/);
    assert.deepEqual(state.deleted, []);
});

test('checkbox off verifies the post using a read-only On Sale check without deleting', async () => {
    const main = mainProcess();
    const tabs = (await browser.pages()).length;
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: false });
    assert.equal(result.success, true);
    assert.equal(result.postedCount, 1, JSON.stringify({ result, logs: main.logs }));
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, []);
    assert.equal(state.visits.includes('/listings/onsale'), true);
    assert.equal(state.visits.includes('/fixture/delete'), false);
    assert.equal((await browser.pages()).length, tabs);
    assert.equal(main.closed(), true);
});

test('checkbox on confirms a post then deletes exactly one oldest listing', async () => {
    const count = state.listings.length;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true });
    assert.equal(result.success, true);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, [OLD]);
    assert.equal(state.listings.length, count);
    assert.ok(state.visits.indexOf('/fixture/publish') < state.visits.indexOf('/fixture/delete'));
});

test('rejected post never triggers deletion', async () => {
    state.rejectPost = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true });
    assert.equal(result.success, false);
    assert.equal(result.postedCount, 0);
    assert.deepEqual(state.deleted, []);
    assert.equal(main.closed(), true);
});

test('refresh checkbox off leaves the source draft untouched after a post', async () => {
    const source = sourceId(0x90000000);
    state.draftEditControls = true;
    state.draftPages = [[source]];
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { refreshSourceDraft: false });
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.equal(state.requests.some(value => value.includes('refresh=1')), false);
    assert.equal(main.logs.some(message => message.includes('Refreshing source draft')), false);
    assert.match(main.logs.find(message => message.includes('Settings:')), /"refreshSourceDraft":false/);
});

test('refresh checkbox on opens Edit then Done on the source draft without posting again', async () => {
    const source = sourceId(0x90000000);
    state.draftEditControls = true;
    state.draftPages = [[source]];
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { refreshSourceDraft: true });
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    const refreshes = state.requests.filter(value => value.includes('refresh=1'));
    assert.deepEqual(refreshes.map(value => new URL(value).pathname), [`/listings/${source}/edit`]);
    assert.equal(state.visits.filter(value => value === `/listings/${source}/preview`).length, 2,
        'The copy flow and the Edit refresh should each save through Done to the preview.');
    assert.equal(state.requests.filter(value => value.includes('/fixture/publish')).length, 1);
    assert.ok(main.logs.some(message => message.includes(`Source draft refreshed without changes: ${source}. Leaving the listing preview without clicking List Item.`)));
    const published = state.requests.findIndex(value => value.includes('/fixture/publish'));
    const refreshed = state.requests.findIndex(value => value.includes('refresh=1'));
    assert.ok(published >= 0 && published < refreshed);
});

test('refresh runs before deleting the oldest listing when both options are checked', async () => {
    const source = sourceId(0x90000000);
    state.draftEditControls = true;
    state.draftPages = [[source]];
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { refreshSourceDraft: true, maintainLimit: true });
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, [OLD]);
    const confirmation = main.logs.findIndex(message => message.includes('Publication confirmed'));
    const refresh = main.logs.findIndex(message => message.includes('Source draft refreshed without changes'));
    const deletion = main.logs.findIndex(message => message.includes('Oldest listing Delete confirmation clicked'));
    assert.ok(confirmation >= 0 && confirmation < refresh && refresh < deletion);
    assert.ok(state.requests.findIndex(value => value.includes('refresh=1')) <
        state.requests.findIndex(value => value.includes('/fixture/delist')));
});

test('refresh finds the source draft by ID after rows move it to another Drafts page', async () => {
    const source = sourceId(0x90000000);
    state.draftEditControls = true;
    state.draftPages = [[source]];
    state.afterPost = () => { state.draftPages = [[NEXT], [source]]; };
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { refreshSourceDraft: true });
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.requests.filter(value => value.includes('refresh=1')).map(value => new URL(value).pathname),
        [`/listings/${source}/edit`]);
    assert.ok(main.logs.some(message => message.includes('Found 1 drafts on page 2.')));
});

test('Stop requested after publication still refreshes the current source draft before ending', async () => {
    const source = sourceId(0x90000000);
    state.draftEditControls = true;
    state.draftPages = [[source, NEXT]];
    const main = mainProcess();
    state.afterPost = () => { void main.handlers.get('stop-drafts')(); };
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { refreshSourceDraft: true });
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.equal(state.requests.filter(value => value.includes('refresh=1')).length, 1);
    assert.ok(main.logs.some(message => message.includes(`Source draft refreshed without changes: ${source}`)));
});

test('a missing Edit control pauses after the confirmed post without deleting or reposting', async () => {
    const source = sourceId(0x90000000);
    state.draftEditControls = true;
    state.draftPages = [[source]];
    state.editMissingId = source;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { refreshSourceDraft: true, maintainLimit: true });
    assert.equal(result.success, false);
    assert.equal(result.postedCount, 1);
    assert.match(result.error, /Source draft refresh paused: no enabled Edit \(tool-edit\) control was found/);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, []);
    assert.equal(state.requests.some(value => value.includes('refresh=1')), false);
    assert.equal(main.closed(), true);
});

test('a hidden or disabled Edit control is not clicked for the source draft', async () => {
    for (const option of ['editHiddenId', 'editDisabledId']) {
        const source = sourceId(0x90000000);
        state = { listings: [RECENT, OLD], visits: [], requests: [], deleted: [], published: [], posts: 0, drafts: 1,
            offSale: [], delistedIds: [], draftEditControls: true, draftPages: [[source]], [option]: source };
        const main = mainProcess();
        const result = await main.handlers.get('process-drafts')({ sender: {} }, { refreshSourceDraft: true, maintainLimit: true });
        assert.equal(result.success, false, option);
        assert.equal(result.postedCount, 1, option);
        assert.match(result.error, /no enabled Edit \(tool-edit\) control was found/, option);
        assert.equal(state.posts, 1, option);
        assert.deepEqual(state.deleted, [], option);
        assert.equal(state.requests.some(value => value.includes('refresh=1')), false, option);
    }
});

test('refresh refuses an editor for a different listing before clicking Done', async () => {
    const source = sourceId(0x90000000);
    state.draftEditControls = true;
    state.draftPages = [[source]];
    state.editRedirect = `/listings/${NEXT}/edit`;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { refreshSourceDraft: true, maintainLimit: true });
    assert.equal(result.success, false);
    assert.equal(result.postedCount, 1);
    assert.match(result.error, /The editor opened for listing .*not the selected source draft/);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, []);
    assert.equal(state.visits.includes(`/listings/${NEXT}/preview`), false, 'Done must not be clicked in the wrong editor.');
});

test('refresh pauses when multiple Edit controls belong to the same source draft', async () => {
    const source = sourceId(0x90000000);
    state.draftEditControls = true;
    state.draftPages = [[source]];
    state.duplicateEditId = source;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { refreshSourceDraft: true, maintainLimit: true });
    assert.equal(result.success, false);
    assert.equal(result.postedCount, 1);
    assert.match(result.error, /Multiple enabled Edit \(tool-edit\) controls belong to the selected draft/);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, []);
    assert.equal(state.requests.some(value => value.includes('refresh=1')), false);
});

test('an ignored Edit click pauses without clicking Done or deleting', async () => {
    const source = sourceId(0x90000000);
    state.draftEditControls = true;
    state.draftPages = [[source]];
    state.blockEditId = source;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { refreshSourceDraft: true, maintainLimit: true });
    assert.equal(result.success, false);
    assert.equal(result.postedCount, 1);
    assert.match(result.error, /Timed out waiting for the draft editor after clicking Edit/);
    assert.equal(state.posts, 1);
    assert.deepEqual(state.deleted, []);
    assert.equal(state.visits.filter(value => value === `/listings/${source}/preview`).length, 1,
        'Done must not be clicked while the browser is still on Drafts.');
});

test('maintenance failure stops further posts and retains the confirmed count', async () => {
    state.drafts = 2;
    state.rejectDelist = true;
    const main = mainProcess();
    const result = await main.handlers.get('process-drafts')({ sender: {} }, { maintainLimit: true, loop: true });
    assert.equal(result.success, false);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.match(result.error, /delisted listing could not be located by ID/);
    assert.deepEqual(state.deleted, []);
});

test('overlapping runs are rejected and Stop interrupts the rate-limit wait', async () => {
    state.drafts = 2;
    const main = mainProcess();
    const run = main.handlers.get('process-drafts')({ sender: {} }, {});
    try {
        await new Promise((resolve, reject) => {
            const deadline = Date.now() + 15000;
            const check = () => {
                if (main.logs.some(message => message.includes('Rate Limit Protection'))) return resolve();
                if (Date.now() > deadline) return reject(new Error('Did not reach rate-limit wait'));
                global.setTimeout(check, 20);
            };
            check();
        });
    } catch (error) {
        await main.handlers.get('stop-drafts')();
        await run;
        throw error;
    }
    const overlap = await main.handlers.get('process-drafts')({ sender: {} }, {});
    assert.equal(overlap.success, false);
    assert.match(overlap.error, /already running/);
    await main.handlers.get('stop-drafts')();
    const result = await run;
    assert.equal(result.success, true);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
});

test('a one-draft continuous loop still waits for the posting rate limit', async () => {
    const main = mainProcess();
    let outcome;
    const run = main.handlers.get('process-drafts')({ sender: {} }, { loop: true })
        .then(result => { outcome = result; return result; });
    try {
        // Publication verification immediately leaves /item/ for On Sale.
        // Observe the actual cooldown rather than that transient address.
        const deadline = Date.now() + 15000;
        while (!main.logs.some(message => message.includes('Rate Limit Protection'))) {
            assert.equal(outcome, undefined, outcome?.error || 'Run ended before its cooldown');
            assert.ok(Date.now() < deadline, 'Expected rate-limit wait before restarting the loop');
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    } finally {
        await main.handlers.get('stop-drafts')();
    }
    const result = await run;
    assert.equal(result.success, true, result.error);
    assert.equal(result.postedCount, 1);
    assert.equal(state.posts, 1);
    assert.ok(main.logs.some(message => message.includes('randomized between 200 and 210 seconds')));
});

test('the GUI captures the checkbox and locks settings until posting finishes', async () => {
    await page.evaluate(() => {
        window.calls = [];
        window.require = () => ({ ipcRenderer: {
            on: (_, callback) => { window.receiveLog = callback; }, send() {},
            invoke: async (channel, config) => {
                window.calls.push({ channel, config });
                if (channel === 'process-drafts') return new Promise(resolve => window.finishRun = resolve);
                if (channel === 'copy-logs') window.copiedLogs = config;
                return { success: true };
            }
        }});
    });
    await page.setContent(fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8'));
    assert.equal(await page.$eval('#refreshSourceDraft', el => el.checked), false);
    await page.click('#maintainLimit');
    await page.click('#refreshSourceDraft');
    await page.click('#startBtn');
    assert.equal(await page.evaluate(() => window.calls[0].config.maintainLimit), true);
    assert.equal(await page.evaluate(() => window.calls[0].config.refreshSourceDraft), true);
    assert.equal(await page.$$eval('.settings-grid input', els => els.every(el => el.disabled)), true);
    await page.click('#stopBtn');
    assert.equal(await page.evaluate(() => window.calls.at(-1).channel), 'stop-drafts');
    await page.evaluate(() => window.finishRun({ success: false, postedCount: 1, error: 'Deletion not confirmed' }));
    await page.waitForFunction(() => !document.querySelector('#maintainLimit').disabled);
    await page.waitForFunction(() => document.querySelector('#logContainer').textContent.includes('paused after 1 confirmed posts: Deletion not confirmed'));
    assert.match(await page.$eval('#logContainer', el => el.textContent), /paused after 1 confirmed posts: Deletion not confirmed/);
    assert.equal(await page.$eval('#maintainLimit', el => el.checked), true);
    await page.click('#copyLogs');
    await page.waitForFunction(() => document.querySelector('#copyLogs').textContent === 'Copied');
    assert.match(await page.evaluate(() => window.copiedLogs), /paused after 1 confirmed posts: Deletion not confirmed/);
    await page.click('#openLogs');
    assert.equal(await page.evaluate(() => window.calls.at(-1).channel), 'open-logs');
    await page.evaluate(() => {
        for (let i = 0; i < 2100; i++) window.receiveLog(null, `Message ${i}`);
    });
    await page.waitForFunction(() => document.querySelector('#logContainer').childNodes.length === 2000);
    await page.click('#copyLogs');
    await page.waitForFunction(() => document.querySelector('#copyLogs').textContent === 'Copied');
    assert.match(await page.evaluate(() => window.copiedLogs), /Message 2099/);
});

test('Copy Logs writes and verifies Unicode logs through the main-process clipboard', async () => {
    let copied;
    const main = mainProcess({ clipboard: {
        writeText: async text => { copied = text.replace(/\n/g, '\r\n'); }, readText: async () => copied
    } });
    const result = await main.handlers.get('copy-logs')({}, '✅ Publication confirmed.\nOldest listing Delete confirmation clicked.');
    assert.equal(result.success, true);
    assert.equal(copied, '✅ Publication confirmed.\r\nOldest listing Delete confirmation clicked.');
});

test('Copy Logs reports Windows clipboard errors, silent failures and invalid input', async () => {
    const broken = mainProcess({ clipboard: { async writeText() { throw new Error('Clipboard is busy'); } } });
    const failed = await broken.handlers.get('copy-logs')({}, 'Run diagnostics');
    assert.equal(failed.success, false);
    assert.match(failed.error, /Clipboard is busy/);
    const unchanged = mainProcess({ clipboard: { async writeText() {}, readText: async () => 'old clipboard' } });
    const silentFailure = await unchanged.handlers.get('copy-logs')({}, 'New diagnostics');
    assert.equal(silentFailure.success, false);
    assert.match(silentFailure.error, /did not retain/);
    for (const value of ['', '  ', null, {}]) {
        const invalid = await unchanged.handlers.get('copy-logs')({}, value);
        assert.equal(invalid.success, false);
        assert.match(invalid.error, /no logs to copy/);
    }
});

test('Copy Logs waits for an asynchronous write before reading and reporting success', async () => {
    let finishWrite, copied, reads = 0;
    const main = mainProcess({ clipboard: {
        writeText: text => new Promise(resolve => { finishWrite = () => { copied = text; resolve(); }; }),
        readText: async () => { reads++; return copied; }
    } });
    const pending = main.handlers.get('copy-logs')({}, 'Latest diagnostics');
    assert.equal(reads, 0, 'Must not read the clipboard before the write resolves');
    finishWrite();
    const result = await pending;
    assert.equal(result.success, true, result.error);
    assert.equal(reads, 1);
    const unreadable = mainProcess({ clipboard: {
        async writeText() {}, async readText() { throw new Error('Clipboard access denied'); }
    } });
    const failure = await unreadable.handlers.get('copy-logs')({}, 'Latest diagnostics');
    assert.equal(failure.success, false);
    assert.match(failure.error, /Clipboard access denied/);
});

test('opening a scanned draft uses rendered controls despite pending background traffic', async () => {
    const queue = await drafts.scanDrafts(page, () => {});
    state.backgroundDraftTraffic = true;
    await page.goto('https://gameflip.com/listings/draft?page=1&limit=50', { waitUntil: 'domcontentloaded' });
    await assert.rejects(page.waitForNetworkIdle({ idleTime: 50, timeout: 150 }), /Timed out/);
    assert.equal(await page.$$eval('.tool-duplicate', els => els.length), 1);
    assert.equal(await drafts.openDraft(page, queue[0], () => {}), true);
    const ready = await controls.waitForControl(page, 'done');
    await ready.dispose();
    assert.equal(new URL(page.url()).pathname, `/listings/${NEW}/edit`);
    assert.deepEqual(state.published, []);
});

test('Copy Logs flushes pending messages, prevents duplicate requests and exposes failures in the GUI', async () => {
    await page.evaluate(() => {
        window.copies = [];
        window.require = () => ({ ipcRenderer: {
            on: (_, callback) => { window.receiveLog = callback; }, send() {},
            invoke: (_channel, text) => new Promise((resolve, reject) => {
                window.copies.push(text); window.copyResult = resolve; window.copyError = reject;
            })
        }});
    });
    await page.setContent(fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8'));
    await page.evaluate(() => {
        window.receiveLog(null, 'Unflushed failure details');
        document.querySelector('#copyLogs').click();
        document.querySelector('#copyLogs').click();
    });
    assert.equal(await page.$eval('#copyLogs', el => el.disabled), true);
    assert.equal(await page.evaluate(() => window.copies.length), 1);
    assert.match(await page.evaluate(() => window.copies[0]), /Unflushed failure details/);
    await page.evaluate(() => window.copyResult({ success: false, error: 'Clipboard is busy' }));
    await page.waitForFunction(() => document.querySelector('#copyLogs').textContent === 'Copy failed');
    assert.match(await page.$eval('#logContainer', el => el.textContent), /Could not copy logs: Clipboard is busy.*Open Logs Folder/);
    assert.equal(await page.$eval('#copyLogs', el => el.disabled), false);
    await page.click('#copyLogs');
    await page.evaluate(() => window.copyError(new Error('IPC disconnected')));
    await page.waitForFunction(() => document.querySelector('#logContainer').textContent.includes('IPC disconnected'));
    assert.equal(await page.$eval('#copyLogs', el => el.textContent), 'Copy failed');
    await page.click('#copyLogs');
    await page.evaluate(() => window.copyResult({ success: true }));
    await page.waitForFunction(() => document.querySelector('#copyLogs').textContent === 'Copied');
});
