const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';

function load({ findDraft, findDraftEdit, findDraftEditDispose, clickElement, advanceEditor, preparationState, url }) {
    const output = { exports: {} };
    const events = [];
    const fakePage = {
        getDefaultTimeout: () => 400,
        url: () => url || 'https://gameflip.com/listings/draft',
        evaluate: async () => [{ key: SOURCE }]
    };
    const listingId = value => {
        try {
            return new URL(value).pathname.match(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i)?.[0]?.toLowerCase() || null;
        } catch { return null; }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../draft-refresh.js'), 'utf8'), {
        module: output, exports: output.exports, setTimeout, Date, Promise, Error, RegExp,
        require: name => ({
            './drafts': {
                findDraft: findDraft || (async () => ({ key: SOURCE, page: 1 })),
                findDraftEdit: findDraftEdit || (async () => ({ dispose: findDraftEditDispose || (async () => {}) })),
                draftRows: () => [{ key: SOURCE }]
            },
            './listing-controls': {
                advanceEditor: advanceEditor || (async () => events.push('advance')),
                clickElement: clickElement || (async () => events.push('click-edit')),
                dismissPopup: async () => false,
                changingContext: error => /Execution context was destroyed/.test(error.message || ''),
                listingId: value => listingId(value)
            },
            './pacing': { paceAction: async () => {} },
            './draft-preparation': { preparationState }
        })[name]
    });
    return { ...output.exports, events, page: fakePage };
}

test('refresh clicks Edit, saves through Done and never clicks List Item', async () => {
    let stateCalls = 0;
    const context = load({
        preparationState: async () => ++stateCalls === 1
            ? { kind: 'editor', done: true, pathname: `/listings/${SOURCE}/edit` }
            : { kind: 'preview', done: false, pathname: `/listings/${SOURCE}/preview` },
        url: `https://gameflip.com/listings/${SOURCE}/edit`
    });
    const logs = [];
    assert.equal(await context.refreshSourceDraft(context.page, SOURCE, message => logs.push(message)), true);
    assert.deepEqual(context.events, ['click-edit', 'advance']);
    assert.ok(logs.some(message => message.includes(`Source draft refreshed without changes: ${SOURCE}`)));
});

test('refresh does nothing when the source draft is missing from Drafts', async () => {
    const context = load({
        findDraft: async () => null,
        preparationState: async () => ({ kind: 'preview' })
    });
    await assert.rejects(context.refreshSourceDraft(context.page, SOURCE), /source draft .* was not found in Drafts/);
    assert.deepEqual(context.events, []);
});

test('a Done control for another listing is rejected before clicking Done', async () => {
    const context = load({
        preparationState: async () => ({ kind: 'editor', done: true, pathname: `/listings/${OTHER}/edit` }),
        url: `https://gameflip.com/listings/${OTHER}/edit`
    });
    await assert.rejects(context.waitForDraftEditor(context.page, SOURCE), /opened for listing .*not the selected source draft/);
    assert.deepEqual(context.events, []);
});

test('an editor URL without a listing ID is accepted only when the editor is actually ready', async () => {
    const context = load({
        preparationState: async () => ({ kind: 'editor', done: true, pathname: '/sell_item' }),
        url: 'https://gameflip.com/sell_item'
    });
    assert.equal((await context.waitForDraftEditor(context.page, SOURCE)).kind, 'editor');
});

test('Edit that opens the preview or is ignored never reaches Done', async () => {
    const preview = load({ preparationState: async () => ({ kind: 'preview', pathname: `/listings/${SOURCE}/preview` }) });
    await assert.rejects(preview.waitForDraftEditor(preview.page, SOURCE), /without a draft editor; Done was not clicked/);
    assert.deepEqual(preview.events, []);

    const ignored = load({ preparationState: async () => ({ kind: 'drafts', pathname: '/listings/draft' }) });
    await assert.rejects(ignored.waitForDraftEditor(ignored.page, SOURCE, { timeoutMs: 120 }), /Timed out waiting for the draft editor/);
    assert.deepEqual(ignored.events, []);
});

test('Stop/log-in challenges during draft refresh are surfaced without clicking Done', async () => {
    for (const kind of ['login', 'challenge']) {
        const context = load({ preparationState: async () => ({ kind, pathname: '/login' }) });
        await assert.rejects(context.waitForDraftEditor(context.page, SOURCE), new RegExp(`requires ${kind === 'login' ? 'sign-in' : 'a manual browser check'}`));
        assert.deepEqual(context.events, []);
    }
});

test('refresh refuses to click when Edit ownership changed during the action pause', async () => {
    let urls = 0;
    const context = load({
        preparationState: async () => ({ kind: 'editor', done: true, pathname: `/listings/${SOURCE}/edit` }),
        url: `https://gameflip.com/listings/${SOURCE}/edit`,
        clickElement: async (_page, _button, options) => {
            urls++;
            // Simulate the row identity changing after the pacing pause.
            context.page.evaluate = async () => [{ key: OTHER }];
            await options.verify();
        }
    });
    await assert.rejects(context.refreshSourceDraft(context.page, SOURCE), /Edit control for the selected source draft .* changed before it could be clicked/);
    assert.equal(urls, 1);
});
