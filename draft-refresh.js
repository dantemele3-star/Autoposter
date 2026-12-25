const { findDraft, findDraftEdit, draftRows } = require('./drafts');
const { advanceEditor, clickElement, dismissPopup, changingContext, listingId } = require('./listing-controls');
const { paceAction } = require('./pacing');
const { preparationState } = require('./draft-preparation');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Wait until clicking Edit actually opened the draft editor. Nothing is clicked
// on a preview, login page, browser check, or an editor for another listing.
async function waitForDraftEditor(page, key, { timeoutMs = page.getDefaultTimeout() || 30000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let state;
    do {
        try {
            await dismissPopup(page);
            state = await preparationState(page);
            if (state.kind === 'editor' && state.done) {
                const openedId = listingId(page.url());
                if (openedId && UUID.test(key) && openedId !== key.toLowerCase()) {
                    throw new Error(`The editor opened for listing ${openedId}, not the selected source draft ${key}; Done was not clicked.`);
                }
                return state;
            }
            if (state.kind === 'preview') {
                throw new Error(`Clicking Edit on the source draft ${key} opened the listing preview without a draft editor; Done was not clicked.`);
            }
            if (state.kind === 'login' || state.kind === 'challenge') {
                throw new Error(`Gameflip requires ${state.kind === 'login' ? 'sign-in' : 'a manual browser check'} while opening the source draft editor; Done was not clicked.`);
            }
        } catch (error) {
            if (!changingContext(error)) throw error;
        }
        await sleep(100);
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for the draft editor after clicking Edit on ${key} ` +
        `(page=${state?.kind || 'unavailable'}, path=${state?.pathname || 'unavailable'}); Done was not clicked.`);
}

// Clicks Edit on the source draft that was just posted, then clicks Done without
// changing anything. Gameflip treats an edited draft as active, so its normal
// 30-day automatic deletion is postponed. Never clicks List Item.
async function refreshSourceDraft(page, key, log = () => {}) {
    try {
        log(`Refreshing source draft ${key}: opening Edit and clicking Done without changing anything so Gameflip does not auto-delete it.`);
        const row = await findDraft(page, key, message => log(`Source draft refresh lookup: ${message}`));
        if (!row) throw new Error(`source draft ${key} was not found in Drafts. No other draft was opened.`);
        await dismissPopup(page);
        await paceAction(page);
        const button = await findDraftEdit(page, key);
        if (!button) {
            throw new Error(`no enabled Edit (tool-edit) control was found for the selected source draft ${key} on Drafts page ${row.page}. No Done click was made.`);
        }
        try {
            await clickElement(page, button, { useMouse: true, paced: true, verify: async () => {
                const [current] = await page.evaluate(draftRows, button);
                if (current?.key !== key) {
                    throw new Error(`the Edit control for the selected source draft ${key} changed before it could be clicked.`);
                }
            } });
        } finally {
            await button.dispose().catch(() => {});
        }
        await dismissPopup(page);
        await waitForDraftEditor(page, key);
        await advanceEditor(page, { log });
        const state = await preparationState(page);
        if (state.kind !== 'preview') {
            throw new Error(`Done did not reach the listing preview after editing source draft ${key} ` +
                `(page=${state.kind}, path=${state.pathname}); posting paused.`);
        }
        log(`✅ Source draft refreshed without changes: ${key}. Leaving the listing preview without clicking List Item.`);
        return true;
    } catch (error) {
        if (/^Source draft refresh paused/.test(error.message || '')) throw error;
        throw new Error(`Source draft refresh paused: ${error.message || error}`, { cause: error });
    }
}

module.exports = { refreshSourceDraft, waitForDraftEditor };
