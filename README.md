# Ghost

A small Electron app for setting a fixed phone location or following a road route over USB or Wi-Fi. Search for a
place, drop a pin, or enter coordinates, then explicitly apply it to your selected
phone. Windows and macOS share one interface and use the appropriate iPhone or
Android adapter.

Current version: **0.1.14**. See [CHANGELOG.md](CHANGELOG.md) for the self-updater, sign-in, onboarding,
interface, Android cleanup, Windows packaging, recovery-record, and reconnection changes.

![Ghost following an example road route in Chicago](docs/images/ghost-route.png)

*Route mode in the actual interface, using an example phone and sample Chicago route.*

## Download and install

Get [Ghost 0.1.14 for Mac or Windows](https://github.com/Blueturboguy07/ghost-location/releases/tag/v0.1.14).
Follow the [setup guide](SETUP.md) for Mac → iPhone, Windows → iPhone, Mac → Android, or Windows → Android, or use [Publik's guided install](https://publikhq.com/ghost/install).

The downloads include the phone runtimes. No programming tools or Ghost account are needed. Ghost opens with
**Sign in with publik**, so you need a publik account (see [Sign in with publik](#sign-in-with-publik)). The Mac
downloads are signed with a Developer ID and notarized by Apple; the Windows installer is unsigned. The guide explains
opening them and the limits of current device testing.

## Features


- Drive, walk or bus routes through up to 12 stops, any mph, natural acceleration, corners and stops at real intersections, one-second updates, Pause and Resume.
- Waits at the start or via stops, and meandering within an n-foot radius while waiting, at the destination, or around a fixed pin.
- iPhone **unplugged mode**: the phone keeps a pin, or drives a whole route by itself, after you unplug or quit Ghost.
- **This Mac**: a separate Chrome, Edge or Brave window where websites see the selected pin. Other Mac apps keep the real location.
- Light and dark appearance, following the system or set in Settings.
- Interactive map, manual place search, draggable pin, and latitude/longitude input.
- First-run Mac/Windows and iPhone/Android survey with a checklist tailored to all four USB configurations.
- Saved places and recent selections stored locally.
- A one-click USB → Wi-Fi handoff keeps the current location and resumes routes. Ghost offers it after a working USB session when the computer has Wi-Fi. Android 11+ also supports cable-free pairing.
- iPhone location simulation through a bundled pymobiledevice3 sidecar.
- Android location simulation through bundled ADB and Appium Settings.
- Ongoing fixed-location updates and same-phone reconnection while Ghost stays open.
- Automatic stale recovery-record cleanup when a different usable USB phone appears.
- Explicit restoration, normal-quit cleanup, and a persisted recovery journal.
- Honest disconnected/error states: lost connectivity never means “restored”.
- No Ghost account and no cloud location history. Ghost opens with Sign in with publik. The only telemetry is a usage count that you can turn off (see [Usage counts](#usage-counts)).

## Development

Use Node.js 24 LTS and npm. Python 3.13+ is needed only to **build** the iPhone
runtime (older versions build a sidecar whose Wi-Fi tunnel cannot connect). End users of a complete packaged release do not install Python, Node.js,
Android Studio, or Appium Server.

```sh
npm ci
npm run runtime:prepare
npm run dev
```

`GHOST_BUILD_PYTHON` can point to a specific Python executable. A runtime build can
download public Python packages, Apple-device support dependencies, Google's
platform tools, and the Android helper. Driver installation and changes to phone
settings are performed through the setup flow, not by the build scripts.

For a browser-only interface preview: `npm run preview`. Hardware controls are only
available inside Electron. For a production renderer inside Electron: `npm start`.

## Device setup

On first launch, choose the computer and phone you use. Ghost saves that choice
locally and shows only the relevant setup checklist. Open **Setup** in the toolbar
or **Change** in Settings to review or switch configurations later.

**iPhone (initial target: iOS 17.4+):** connect with a USB data cable, unlock and
trust the computer, enable Developer Mode in Settings → Privacy & Security, and
restart when requested. Use Ghost's Prepare action to mount the developer support
image. Initial preparation requires internet and can take a few minutes. Windows
also needs Apple's USB services/drivers (upstream recommends Microsoft Store
iTunes). The application does not remove passcodes or change Find My settings.

**Android (8.0+):** enable Developer options and USB debugging, connect a USB data
cable, and approve the computer's RSA prompt. Ghost's explicit Prepare action
installs Appium Settings, grants location access, and selects it as the mock-location
provider. Follow any additional device-specific prompts. Some Windows phones need
the manufacturer's ADB USB driver. No root is required by this approach.

## Session behavior

Selecting a map pin only changes the preview. **Set location** starts or updates a
fixed location on the selected phone. Only one unresolved phone session is
kept at a time. When an unknown, waiting, or error recovery record belongs to a
different phone and Ghost discovers another usable USB phone, Ghost automatically
discards the old record so the newly connected phone can be prepared or have a
location set.
Active, applying, reconnecting, and stopping sessions remain protected from this
automatic cleanup.

On iPhone, the sidecar reasserts the selected coordinates on a one-second loop.
Each DVT location command is awaited before Ghost records its acknowledgement.
Fresh acknowledgements also keep the selected USB connection ready during
discovery polling, so a transient discovery miss does not gray out a healthy
session. On Android, the on-phone helper emits timestamped mock fixes every two
seconds; the desktop checks the helper's reported coordinates.

The interface distinguishes command acknowledgements from helper readbacks.
An iOS acknowledgement confirms the developer command, and an Android readback
confirms the helper's coordinates. Neither proves a fresh GPS reading in a phone
app. The Android receiver does not expose the fix timestamp to the desktop.
Verify the result in the intended phone app.

**Restore** stops the Android mock service or sends the iOS clear-location command.
The iOS clear API does not return an independent real-GPS measurement; cached
locations in other apps can take time to update. Normal quit attempts restoration
by default. If that fails, Ghost offers to keep the app open or quit with an
unresolved session saved for recovery.

If the phone disconnects during a live session, Ghost waits and automatically reconnects
the **same phone and applied target** when it becomes available again, while the
same Ghost process remains open. Selecting another pin still changes only the
preview; use **Update location** to apply that target. You can also use **Retry
location** or **Reconnect & set location** on the same phone after a connection
failure. While the previous session is active, applying, reconnecting, or stopping,
a different phone remains blocked.

If that previous session is already unresolved as unknown, waiting, or error,
connecting a different usable USB phone automatically removes the old recovery
record instead. This does not send **Restore** to the old phone. Because the old
phone is absent or cannot be verified, it may retain its last simulated location
until it is restarted or restored separately.

**Restore** cancels automatic reconnection, including while the cable is absent.
If reconnection is already in progress, Ghost waits for that bounded operation
before clearing the simulation. An unplugged phone must reconnect before Ghost
can send the clear command.

USB unplug, laptop sleep, force-quit, and a crashed helper cannot guarantee immediate
restoration. Android's upstream helper can keep supplying its last coordinates
without the cable. After Ghost restarts, continuing or clearing a saved session on
the same phone requires a manual **Retry location** or **Restore**; it is never
automatically resumed on startup. A different usable phone instead triggers the
unresolved-record cleanup described above.
An iPhone restart is a further recovery step if its developer simulation becomes
stuck.

## Unplugged mode (iPhone)

Normally Ghost streams the location to the phone every second, so the phone must stay
connected by USB or Wi-Fi. On an iPhone, **Keep after unplugging** (Fixed location) and
**Play on the iPhone so you can unplug** (Route) instead hand the work to the phone. They use
Apple's CoreDevice location simulation, the same service as `xcrun devicectl device
simulate location`. Ghost sends one command and then disconnects:

- A pinned location stays until you **Restore** it. To restore, connect the phone again
  over USB or Wi-Fi. Quitting Ghost leaves the pin in place, even with Restore on quit
  turned on.
- A route plays on the phone at one steady speed and then stays at the destination.
  Natural stops, waits, meandering and live speed changes need the streamed mode.
  Ghost simplifies the route to at most 3000 points, keeping its corners.
- Setting a streamed location, or restoring, first clears the phone's own simulation.

The location stayed in place after disconnecting when tested on iOS 26 (USB). It has
not been tested whether a pin survives an iPhone restart. Android already keeps its
pin without the cable through Appium Settings.

## Route playback

Choose **Route**, select a start using search, coordinates, or a map pin, and click
**Add selected pin to route**. Repeat for the destination and any intermediate
stops, in order. **Plan road route** previews the driving route. **Start route**
moves the selected phone to the first road point and begins playback.

Ghost uses the open-source [OSRM](https://github.com/Project-OSRM/osrm-backend)
routing service with OpenStreetMap roads (Drive and Bus) or footpaths (Walk, via the
FOSSGIS foot router). Pins snap to the network within 1 km; if no connected route
exists, planning fails instead of drawing a straight line.

**Movement** settings apply to the next route start; speed can also be changed while
a route runs.

- **Speed** in mph. Without natural stops the phone moves at exactly this speed.
- **Natural stops** accelerate and brake at comfortable rates, slow for corners from
  the road geometry (a 90° city corner is taken at about 12 mph), and stop at some
  lights, stop signs or crosswalks. Stops are placed only at real intersections
  reported by the router; freeways stay free-flowing. Which ones stop, and for how
  long, is simulated and seeded per planned route, so the time estimate matches playback.
- **Bus** waits for the bus at the start, then stops every few hundred feet (adjustable)
  near corners with the doors open for a set time. It is not based on transit schedules.
- **Wait at start / via stops**, with **Meander while waiting**: the phone ambles to
  random points within the radius with irregular pauses, then returns to the route
  before moving on. **Meander at the destination** keeps ambling after arrival.

In Fixed location mode, **Meander around the pin** does the same around a single pin
until you update or restore. Location commands run every second in the desktop
backend, including while the window is minimized. The blue dot shows the last
sent point, not an independently measured phone position. Android reuses Appium
Settings' immediate update on each new target; its idle heartbeat remains two seconds.

**Pause** holds the last point. **Resume** continues from there. Arrival holds the
exact destination; **Restore real location** stops simulation. Disconnect and sleep
pause motion. Reconnection holds the last attempted point on the same phone until
you press Resume. Slow commands or scheduling stalls pause rather than building a
backlog or jumping ahead. Timings depend on the operating system and connection latency;
the app does not guarantee that every phone app consumes each fix.

Route geometry and progress stay in memory. Restarting Ghost does not resume a
route; it keeps the existing recovery record for Retry or Restore. Restore before
editing an active route or changing phones.

## Maps, search, and privacy

Search sends your submitted text to the configured Photon provider. Viewing the map
requests tiles from OpenStreetMap. Device identifiers and saved/session coordinates
stay in the local application settings file. Planning a route sends the chosen
stop coordinates (without device identifiers) to the public OSRM service. Route
playback itself makes no routing-service requests. Search is rate-limited and cached for
the running app; there is no autocomplete, background geocoding, or offline tile
download. Pin and coordinate selection remain available if search fails.

The default Photon public demo is appropriate only for moderate use and has no
availability guarantee. Change the HTTPS Photon API endpoint in Settings for a
larger public deployment. See THIRD_PARTY_NOTICES.md.

The OSRM demo service is for reasonable noncommercial use, capped at one request
per second, with no uptime guarantee. Ghost requests it only on **Plan road route**.
See [OSRM's demo policy](https://github.com/Project-OSRM/osrm-backend/wiki/Demo-server).
A larger public deployment needs its own routing service instead of relying on the demo.

## Sign in with publik

Since 0.1.9, an installed Ghost build opens with a small **Sign in with publik** window. It comes first: the setup
wizard, the phone scan and the macOS Local Network prompt start only after you sign in. Click **Sign in with publik**
and sign in in your browser; the window continues by itself. If publik is not reachable, the window says so and shows
**Retry**. Closing the window quits Ghost. Ghost uses no AI, so there is no plan or key step.

To set up the sign-in, Ghost asks publik for a key for this computer once. It sends the app name and version, the
operating system, the processor type and the computer name. The key is kept in the `publik` folder of your user
account (`apps/ghost.json`; macOS: `~/Library/Application Support/publik`, Windows: `%LOCALAPPDATA%\publik`). At each start Ghost
checks this key with publik and does not ask again while you stay signed in. One module, `electron/publik.mjs`, does the sign-in and the usage counts. A run
from source (`npm run dev`, `npm start`) skips the sign-in.

## Usage counts

Since 0.1.8, an installed Ghost build tells Publik that it was opened and, every 30 minutes, that it still runs.
Since 0.1.9, it does this after the sign-in, with this computer's publik key, so publik counts a signed-in person once.
Each message holds the app name (`ghost`), the app version, the operating system, the processor type and a random
install ID kept in the `publik` folder of your user account. It holds no location, no phone or device identifier and
no other content. Turn it off with the environment variable `DO_NOT_TRACK=1`, with `PUBLIK_TELEMETRY=0`, or with
`"usage": false` in `consent.json` in the `publik` folder. A run from source (`npm run dev`, `npm start`) sends
nothing. Details: <https://publikhq.com/skills/telemetry.md>.

## Updates

An installed Ghost checks publik's signed update feed (`https://publikhq.com/api/updates/ghost/`) at launch,
every 24 hours and from **Check for Updates…** in the Ghost menu on macOS. It verifies the feed signature,
downloads the update for this computer in the background, checks its sha512, and asks you to restart. The update
replaces the whole app, phone runtimes included. Mac updates need releases signed with the same Developer ID.
Details, the release steps, the feed contract, key rotation and roll back: [docs/updates.md](docs/updates.md).

## Build installers

```sh
npm test
npm run build
npm run runtime:prepare
npm run pack
npm run dist
```

Build on each target operating system. macOS Apple Silicon, macOS Intel and Windows
x64 use matching Python sidecars and ADB resources. Windows ARM is not a supported
release target yet. The packaging check refuses to produce an app with missing
device runtimes. Release installers are unsigned. Signing/notarization credentials are required
for a trusted macOS launch and a recognized Windows publisher.
No publishing or repository upload is performed by these commands.

A build that can sign in needs the publik app token of the `ghost` listing. Set `PUBLIK_APP_TOKEN` and run
`node scripts/publik-app-token.mjs` before `npm run pack` or `npm run dist`: it writes
`electron/publik-app-token.txt` (ignored by git), which the build packs into the app. Without it, the installed app
shows "This build has no publik app token." `.github/workflows/publik-build.yml` does this with the repository secret
`PUBLIK_APP_TOKEN`, then checks the sign-in gate, the `PUBLIK_SELF_TEST=1` line and the usage count of each packaged
app against a fake publik on the runner.

For v0.1.7, a macOS arm64 build produces `Ghost-0.1.7-mac-arm64.dmg` and
`Ghost-0.1.7-mac-arm64.zip` in `release/`.

### Native CI builds

`.github/workflows/build.yml` defines separate native jobs for Windows x64
(`windows-2025`), macOS Apple Silicon (`macos-15`), and macOS Intel
(`macos-15-intel`). Each uses pinned Node.js 24.18.0 and Python 3.13.16, installs
the npm lockfile with `npm ci`, builds both phone runtimes, runs tests, and produces
unsigned installers. Action implementations are pinned to commit hashes.
The Python pin is a 3.13 build available for these macOS/Windows targets in GitHub's
`actions/python-versions` manifest; 3.13+ provides the TLS-PSK support the iPhone Wi-Fi tunnel needs.

The prepack check verifies executable CPU types, the actual iOS executable and
Python bundle, Android helper version/checksum, ADB files/checksums, license notices,
and device-free launch smoke checks. Native target matching is required because
electron-builder's `${platform}` resource macro resolves to `darwin` or `win32`
from its build host. Cross-platform packaging and Windows ARM are excluded.

CI uploads installers and provenance as workflow artifacts. On a `v*` tag it also
puts the Windows installer on a DRAFT release for the tag with the signed update feed
(`update-feed.yml`, see [docs/updates.md](docs/updates.md)); it never publishes a
release, uploads to a store, or uses code-signing credentials. Passing
CI does not verify real phones. Complete the hardware test matrix before claiming
phone/OS compatibility.

## Validation

`npm test` checks USB filtering, exact-device targeting, argument handling,
adapter failures, acknowledgement handling, fixed-target refresh, same-process
reconnection, cancellation, persisted crash recovery, concurrency,
search validation, saved settings, route interpolation, one-second scheduling,
pause/resume, arrival, slow transport, and cancellation during an in-flight update. Sidecar-specific Python tests are in
`sidecar/` where applicable. See docs/hardware-test-matrix.md for on-device checks.

`npm run test:ios-stream` runs a hardware-free stress harness through the real
Node adapter, JSONL bridge loop, Python bridge, and pinned upstream location API.
It replaces only the USB/tunnel/DVT peer, then checks repeated acknowledgements,
an in-place target update, concurrent discovery, and post-Restore silence.

`npm run test:native` launches Electron with isolated settings and exercises map
search, live OSRM road planning, coordinates, saved-place create/rename/delete, setup, preferences, and a
compact window. It performs read-only USB discovery but never invokes phone
preparation, Set, or Restore. Screenshots are written to `artifacts/`. It requires
a graphical desktop; live search and map tiles need internet access.

`npm run test:renderer-session` runs a separate, bounded Electron fixture with no
device adapters and all external requests blocked. Ten real-time heartbeats span
more than eight seconds, checking that Update stays enabled, the pending pin and
selected phone persist, focus is retained, recovery restores the controls, and
only an explicit Update submits the new target. It also checks route stop selection,
plan/start/pause/resume controls, and a moving map dot with fake device state. It uses existing Electron and
Playwright dependencies, temporary settings, and a 45-second deadline; no phone
runtime or network access is needed.

To check an already packaged app, set `GHOST_SMOKE_EXECUTABLE` to its executable and
run `node scripts/smoke-electron.mjs`. The check also requires both bundled runtimes
to report available. See docs/validation.md for the recorded local build results.

Automated transport tests use controlled doubles; they are not evidence of phone
compatibility. The project must be tested on actual target phone/OS combinations
before claiming all four connections are verified.

## License

GPL-3.0-or-later. See LICENSE and THIRD_PARTY_NOTICES.md.

For wireless setup, see [the Wi-Fi guide](SETUP.md#connect-over-the-same-wi-fi-network-017). Wi-Fi support is implemented and covered by automated tests; physical phone validation is still needed.
