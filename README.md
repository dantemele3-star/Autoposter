# Gameflip Autoposter

Electron desktop app that copies saved Gameflip drafts into live listings using
Chrome. Requires Node.js 22.12 or newer and Chrome (or Puppeteer's bundled Chrome).

## Run on Windows

In PowerShell, from the folder containing this code:

```powershell
npm ci
npm start
```

The app finds Chrome in the standard Windows installation locations. Set
`CHROME_PATH` to the full executable path if Chrome is installed elsewhere.
Leave Hidden Mode unchecked when signing into Gameflip. Your existing
`AppData\Local\Gameflip_Ghost_Session` login profile is preserved.

On Windows, if launching this profile reports a lock, Autoposter checks Chrome
command lines for the exact `Gameflip_Ghost_Session` profile path. It stops only
matching browser processes, verifies that no process still uses that profile,
removes a stale `lockfile` if present, and retries once using the same profile.
Other Chrome profiles stay open. If Windows cannot verify ownership or release
the lock, the app pauses with the recovery diagnostic. Login data and posting
history are preserved; do not delete the profile folder.

**Hidden Mode** launches Chrome without a visible window. Uncheck it to see
the listing browser or sign in manually. The selected mode is logged before
launch, including when launch fails.

Closing Autoposter during a run requests Stop and waits for the current item,
its saved cooldown, and Chrome cleanup before exiting. Leave the app open while
that finishes. Forced termination, a crash, or Windows shutdown can still leave
Chrome behind; recovery targets only the dedicated Gameflip profile.

## Get updates without patches

The maintained app is on the default `main` branch. Close Autoposter before
updating, then double-click **Update-Autoposter.cmd** to pull the latest changes,
install dependencies, and start the app. Git and Node.js must be available in
your Windows PATH. The updater stops if a step fails; it does not reset or
discard local edits.

Repository history was rewritten to remove committed credentials and browser
data. An older checkout cannot update normally with `git pull --ff-only`.
Close the app and clone a fresh copy into a new folder once:

```powershell
cd "$env:USERPROFILE\Desktop"
git clone https://github.com/dantemele3-star/Autoposter.git GameflipApp-clean
cd GameflipApp-clean
.\Update-Autoposter.cmd
```

Keep any personal files from the old folder locally. Do not copy its `.git`,
`.env`, or browser-cache folders into the fresh clone or push old branches back
to GitHub. The app's Windows login profile remains outside the checkout in
`AppData\Local\Gameflip_Ghost_Session`.

You can also run the steps manually:

```powershell
git pull --ff-only
npm ci
npm start
```

Choose settings before starting; settings stay locked while a run is active.
Stop finishes the current item, including any required draft refresh and count
maintenance, and interrupts the wait before the next post.

## Scan and select drafts

Each cycle scans `/listings/draft?page=1&limit=50`, page 2, and subsequent
pages before randomizing or posting. A full page is followed even if Gameflip's
Next control is not recognized. The log prints **Scan complete** with the total
number of unique drafts before posting begins. Repeated pages or failed requests
pause the run rather than post from an incomplete scan. HTTP 304 (Not Modified)
is accepted as a cache response; the rendered page is still checked for the
correct section, identifiable drafts, and repeated pages. The same cache handling
applies when verifying a publication in On Sale.

Drafts are identified by their listing IDs or unique copy links. If creating a
copy shifts the rows or moves a draft to another page, the app locates the
original draft again instead of clicking its old row number. Newly appearing
drafts are picked up in the next cycle. The log names the copy, Done, preview,
and submission steps so a timeout identifies which step failed.

Before submission, a transient navigation/editor timeout can retry the same
source draft twice, after waits of 5 and 10 seconds. Recovery logs the detected
page and controls, then reopens the source by ID even if rows moved. A preview
that became ready after the timeout can continue without another copy. A draft
that fails all three attempts is skipped for that cycle so other drafts can run.
Three consecutive failures, or a cycle with no successful posts, pause the run
instead of looping through a possible outage. Stop interrupts recovery waits.

Recovery requires a recognized Gameflip page. Login prompts, browser checks,
ambiguous source identities, access/rate-limit errors, and closed browsers still
pause the run. After a submission is recorded, even a click error goes through
read-only publication verification; it never retries List Item. Uncertain
publications and deletion failures still pause rather than retrying a post or
choosing another deletion target. The existing cooldown and daily cap apply.

Initial Drafts navigation, scanning, and reopening use rendered list readiness
instead of waiting for every background request to stop. Each scanned page must
have stable identifiable rows (or an explicit empty-state message), no visible
list-loading indicator, and no unfinished listing-data request. Rows and
pagination must stay stable for a full second. An unfinished page pauses the run
instead of ending the scan early. The preview is checked for its List Item control
before submission. Current page requests still have to settle before using the
oldest-sorted listings.

## Share a failure log

Click **Copy Logs** after a failure and paste the result when reporting it. The
app awaits Electron's main-process clipboard write and read before
showing **Copied**. If copying fails, the button shows **Copy failed** and the log
explains the error; use **Open Logs Folder** to access the saved file instead.

The log includes the app version, settings, current step and elapsed time, listing
IDs, navigation addresses, HTTP response codes, and error details. Failure reports
also include page readiness, visible action controls, and recent browser or
Gameflip request failures. Normal session cleanup is logged separately from an
unexpected browser disconnect.

**Open Logs Folder** reveals the saved log even while posting is running. If the
app window is stuck or closed, press Win+R and open
`%APPDATA%\gameflip-poster\autoposter.log` directly, then attach that file when
reporting the failure. Logs are stored on your PC and are not automatically
uploaded to this cloud workspace. The on-screen log keeps the latest 2,000
messages; the saved files retain the rotating history described below.

Logs are also saved across restarts to `%APPDATA%\gameflip-poster\autoposter.log`
on Windows. The app prints the actual path at startup. At 1 MiB it rotates to
`autoposter.log.previous`, retaining at most these two files. If saving fails,
the app warns you and Copy Logs remains available.

Diagnostics do not collect cookies, request headers/bodies, page HTML, or
screenshots. URL fragments and query parameters other than numeric `page` and
`limit` are omitted, and common credential patterns are redacted. Logs remain
local and are excluded from Git.

## Maintain listing count

With **Delete Oldest Listing** checked, the app verifies that the new listing was
published, opens On Sale, and selects **Created: Oldest**. It clicks that row's
**Take off Sale** power button (`tool-delist`), then its **Delete** trash button
(`tool-remove`), then the primary **Delete** confirmation. Delete becomes
available after taking the listing off sale. If the row moves into Drafts, the
app finds it there by its original listing ID, across all necessary pages.
After the Delete confirmation, the app continues without revisiting On Sale or
scanning Drafts to verify deletion. The log records that the confirmation was
clicked; it does not verify that Gameflip accepted the deletion. The source draft
used to create the new listing is not a deletion target. It rechecks the target ID
after action pauses and popup handling; missing, changed, or ambiguous controls
pause the run without guessing another target. It never falls
back to deleting the first unsorted item and does not delete the newly posted
listing when it is the only one available.

Title, image, and Copy links for the same listing are allowed to share one
Delete button. The log reports visible/enabled Delete, Take off Sale, and Copy
control counts before deletion and when a deletion control times out. These
diagnostics contain counts and the target listing ID, without page HTML or
account data.

If publication, sorting, or a required deletion control cannot be confirmed, the
run pauses with an error. Check Gameflip before restarting after an uncertain
publication, to avoid posting a duplicate. The pointer is moved out of the header before actions, and
profile menus and section navigation links are excluded from deletion targets.

## Keep source drafts from auto-deleting

Gameflip normally deletes untouched drafts automatically after 30 days. With **Refresh Source Draft After Posting (Edit → Done)** checked, after a new listing is confirmed in On Sale and before any oldest-listing deletion, the app locates the same source draft it just copied (by its listing ID or copy-link identity, across all Drafts pages) and clicks that row's **Edit** control (`button.tool-edit`). Once the draft editor loads for that exact listing, it clicks **Done** without changing any fields and leaves the resulting listing preview without clicking **List Item**. Gameflip treats an edited draft as active, so the draft's normal automatic deletion is postponed.

If the source draft cannot be found, its Edit control is missing, hidden, disabled, or ambiguous, the editor opens for a different listing or not at all, or Done does not reach the listing preview, the run pauses with an error after the confirmed post. No List Item click or count-maintenance deletion is attempted after that failure. The checkbox is unchecked by default, its value is recorded with the other settings in the log, and Stop still finishes an in-progress refresh for the current item before ending the run. The source draft is never used as a deletion target.

## Timing and posting limits

The app selects **Not Now** on the "Be the first!" notification prompt, including
when it appears after submission, during an editor wait, or inside a visible
iframe. Recognized promotion dialogs with **Maybe Later** are also dismissed.
Every dismissal is logged and checked before continuing. A prompt that stays
visible pauses the run with a specific error. Publication is still verified by
listing ID; dismissing a prompt does not submit the listing again.

Popup checks tolerate background iframes removed during navigation, including
Chrome reporting that a frame's DOM owner no longer exists. Remaining live frames
are still checked for notification prompts. Draft readiness retries temporary
page-context replacements within its existing timeout and revalidates the source
ID before copying; closed pages and other protocol failures still stop the run.

Each navigation or click gets a fresh random delay of 2–4 seconds after the
previous action completes. Time already spent waiting for the page counts toward
that delay; page readiness can make the gap longer. This timing variance is
always enabled and is separate from randomizing the draft order. Controls must
also be ready before they are clicked. Under slow site responses, pages and
editor controls are allowed up to 60 seconds to become ready. After List Item,
the app allows a 180-second confirmation window and checks On Sale by the copied
listing's ID, including subsequent pages. A List Item button on the On Sale page
does not prevent confirmation. Verification only reads pages; it does not click
List Item again.

When the copied ID is already known, an unchanged preview gets a short grace
period (at most five seconds) for late prompts, then verification starts in On
Sale. Navigation and retries share the original confirmation window. On Sale
verification confirms the On Sale path and requested page number, waits for
loading indicators to clear and identifiable rows to stay stable for a full
second, and then checks the listing IDs. If a listing-data request is still
pending after the rows are stable, the app gives it a short grace period (up to
three seconds) and then reads the rendered rows instead of letting one slow
background request block the whole confirmation window. A listing-data error or
unfinished loading state is not accepted as an empty page. Facebook's
`facebook.com/tr/` tracking pixel is excluded from readiness waits, including
when it is a pending iframe Document or redirects to another pixel endpoint.
Before deletion, Gameflip data and non-tracking documents still have to settle.
A verification failure keeps its recorded submission and reports the uncertain
outcome without submitting again.

After a submission and its verification or count maintenance finish, the app
chooses a fresh random cooldown of 200–210 seconds. The log shows the actual
remaining wait. Stop, restart, and continuous loops preserve the saved deadline
without rerolling it. Existing saved cooldowns are honored. A single-instance lock
prevents a second copy of the app running at the same time.

The app caps its recorded submissions at 400 in a rolling 24-hour period. An
attempt is recorded before the submit click, so a post with an uncertain outcome
still consumes a slot. A crash during confirmation keeps a longer provisional
cooldown. The run pauses at the daily cap. An unreadable history pauses posting
instead of resetting the counter.

History is stored in `posting-history.json` in Electron's user-data folder
(`%APPDATA%\gameflip-poster` on Windows), outside the Git checkout. Updates do not
replace it. Tracking starts with this version: older submissions, manual posts,
and posts through other clients are not counted. This is an app limit, not a
reading of your account's remaining Gameflip quota. Keep enough room for those
other posts and follow Gameflip's account limits.

## Tests

```powershell
npm test
```

Tests launch an isolated headless browser and intercept all network requests with
local page fixtures. They cover the checkbox, competing profile/navigation
menus, multi-page draft scanning, shifted row positions, consecutive posts,
cached-page responses, failure diagnostics, delayed indexing, On Sale confirmation,
paced clicks, persistent cooldowns, the 400-submission cap, delayed sorting,
posting and deletion failures, slow or stuck On Sale listing requests during
confirmation, source-draft Edit/Done refresh and its failure safeguards,
single-tab actions,
overlapping runs, stopping, and loop rate limiting. They do not use your login
profile or create/delete real Gameflip listings. The live site's current markup
and the Windows desktop interaction still need checking on your PC.

Profile-recovery tests use temporary profiles and synthetic cookies, including
a real locked-profile relaunch while an unrelated Chrome instance stays open.
The Windows recovery script is tested with simulated process lists, never live
process termination. These script tests use Windows PowerShell on Windows; on
Linux they run when `AUTOPOSTER_TEST_PWSH` points to a PowerShell executable and
otherwise skip. Live Windows process inspection still needs checking on your PC.

Regression coverage also checks asynchronous main-process clipboard writes and failures,
the Take off Sale → row Delete → final confirmation sequence, rejection of changed
rows and ambiguous controls/confirmations, and a full 105-draft scan through publication and count
maintenance, including background polling from the first Drafts navigation,
delayed row batches, unfinished loading indicators, and delayed listing-data
responses.

For the prepared Linux cloud checkout (which already has system Chromium):

```sh
PUPPETEER_SKIP_DOWNLOAD=true npm ci
CI=1 CHROME_PATH=/usr/bin/chromium npm test
```

Normal Electron startup requires a graphical desktop. The cloud tests validate
the browser automation and GUI event handling without a Windows desktop session.

## Keep account data local

The app uses your Chrome login session; it does not need API keys or an `.env`
file. Browser profiles, environment files, generated listing logs, and build
outputs are excluded from Git. Revoke any Gameflip API credentials committed in
the old history. Removing files from history does not revoke credentials or erase
copies in other clones, forks, or GitHub caches.

The unused API client dependencies, duplicate entry file, old renderer, generated
listing log, and nonworking packaging command/configuration have been removed.
This repository supports running from source with `npm start` and checking with
`npm test`; portable installer packaging is not configured.
