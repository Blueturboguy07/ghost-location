# Changelog

## Unreleased

- Fix: Wi-Fi pairing could stop working after the computer's hostname changed. The identity the phone paired with is now stored in its pairing record.
- Switch to Wi-Fi checks both the phone's identity and its tunnel before leaving USB, and explains the problem: the phone is not on this Wi-Fi, its pairing was refused, or it was not found.
- Wi-Fi reconnects try the phone's last working address before searching again. The Mac app declares the RemotePairing Bonjour service.
- New app icon: a white ghost with a glass ghost behind it, made with Icon Composer (`build/Ghost.icon`, compiled by `scripts/build-mac-icon.sh`).
- Mac menu bar icon: click the ghost for a small map, search or click a place, and set or stop the location of Ghost's browser window. A green dot shows while it is active. Closing the main window on a Mac now keeps Ghost in the menu bar; Quit Ghost still restores the phone.
- This Mac: open a separate Chrome, Edge or Brave window where websites see the selected pin. macOS does not let third-party apps change the system location, so other Mac apps are unaffected.
- iPhone unplugged mode. **Keep after unplugging** hands a fixed pin to the phone's own CoreDevice location simulation, so it stays after you unplug or quit Ghost, until you restore it. **Play on the iPhone so you can unplug** sends a planned route that the phone plays by itself at a steady speed.
- Phone-played routes are simplified to at most 3000 points while keeping corners.
- Dark mode, including a darkened map. It follows the system by default, and Settings → Appearance can force Light or Dark.
- The settings footer shows the current version.
- Choose Drive, Walk or Bus for routes. Walking routes use OpenStreetMap footpaths through the FOSSGIS OSRM foot router.
- Set any speed in mph (drive 1–150, bus 1–80, walk 0.5–15); a running route accepts speed changes live and eases to them.
- Natural stops: accelerate and brake gently, slow for corners based on road geometry, and stop at some lights, stop signs or crosswalks at real intersections from the routing service. Freeways are left free-flowing. Signal timing is simulated and seeded per route, so estimates match playback.
- Bus mode waits for the bus at the start and stops at spaced bus stops near corners. This simulates a bus on the road route; it does not use transit schedules.
- Optional waits at the start and at via stops, with meandering within an n-foot radius while waiting, and optional meandering at the destination.
- Fixed locations can meander around the pin within a chosen radius, with irregular pauses.
- Fix: Set location and Update location were disabled whenever the phone was connected over Wi-Fi.
- Route time estimates include stops and waits.

## 0.1.14

- "Set location" now works over Wi-Fi.
- After a route ends, you can set a new location, clear the route or plan a new one.
- Windows: an Android phone on USB now shows when the Android tools do not name its USB port.

## 0.1.13

- Newer iPhones work: an iPhone that Apple's developer disk image does not list yet (seen on iOS 27.2.1 as "KeyError: 'ApBoardID'") now gets the Cryptex1 developer image, so Ghost can set its location.

## 0.1.12

After you sign in with publik, Ghost opens at once. Ghost uses no AI, so it never asks you to get a plan.

- No change in what you see: Ghost 0.1.11 also opened at once after the sign-in. This release updates Ghost's copy of the publik sign-in module.

## 0.1.11

No change in the app. Ghost 0.1.11 is the same app as 0.1.10.

- This is the first version that reaches you through the self-updater.
- It is the first release made with one command (`scripts/publik-release.sh`).

## 0.1.10

- Ghost updates itself on macOS (Apple chip and Intel) and Windows. It checks publik's signed update feed at launch, every 24 hours and from **Check for Updates…** (macOS: the Ghost menu). It verifies the feed signature and the sha512 of the download before it installs anything, then asks "Restart now?" or **Later**. Ghost never restarts by itself. `PUBLIK_UPDATES=0` turns the automatic checks off. See [docs/updates.md](docs/updates.md).
- Ghost 0.1.9 and older have no updater: install 0.1.10 by hand one time. Later versions install themselves.
- No other change to the app.

## 0.1.9

- Ghost opens with Sign in with publik. The sign-in window comes first; the setup wizard, the phone scan and the macOS Local Network prompt start only after you sign in. Ghost uses no AI, so there is no plan step. A run from source skips the sign-in.
- One publik module (`electron/publik.mjs`) now does the sign-in and the usage counts. The counts start after the sign-in and carry this computer's publik key, so publik counts a signed-in person once. `DO_NOT_TRACK=1` or `PUBLIK_TELEMETRY=0` still turns them off.
- CI checks the gate, the self-test line and the usage count in the packaged Mac and Windows apps against a local fake publik.

## 0.1.8

- Same app as 0.1.7, plus anonymous usage counts: installed builds tell Publik that the app opened and, every 30 minutes, that it still runs. No locations, device identifiers or other content are sent. `DO_NOT_TRACK=1` turns it off. See README, "Usage counts".

## 0.1.7

- Offer Switch to Wi-Fi after a working USB session when the computer has an active Wi-Fi interface.
- Replace the active-session connection lock with a same-phone handoff that carries the current point and resumes a running route.
- Keep USB active during wireless discovery; try USB recovery if the new Wi-Fi session fails.
- Add USB-assisted Android Wi-Fi setup and keep manual Android 11+ pairing available.
- Add handoff, recovery, host-network and renderer regression coverage. Physical Wi-Fi handoff still needs device validation.

## 0.1.6

- Add explicit USB and same-network Wi-Fi connection modes on Mac and Windows.
- Enable trusted iPhone Wi-Fi connections after a one-time USB setup; iOS 17.4+ required.
- Pair Android 11+ using Wireless debugging, with separate pairing and connection ports.
- Preserve Android phone identity across changed Wi-Fi ports and reject reused addresses belonging to another phone.
- Keep fixed-location refreshes and one-second route updates over Wi-Fi; pause routes on connection loss.
- Add guided setup, pairing-code cleanup, transport and UI tests. Physical Wi-Fi validation remains pending.

## 0.1.5

- Plan driving routes through 2–12 ordered map/search stops using OSRM and OpenStreetMap roads.
- Move along the full road geometry at 45 mph, sending a coordinate update every second from the Electron main process.
- Add a route line, moving location dot, distance, remaining time, Pause, Resume, and destination hold.
- Pause motion on disconnect, sleep, or delayed USB writes. Same-phone reconnect holds the last attempted point until explicit Resume; Restore cancels playback.
- Reuse the live iPhone connection and Android helper for moving targets without repeating setup every second.
- Add route geometry, timer, lifecycle, adapter, renderer, and real routing-service checks. These do not establish physical phone behavior.

## 0.1.4

- Add a first-run survey for Mac/Windows and iPhone/Android, with a focused USB
  setup checklist for each of the four combinations.
- Save the selected setup locally and make it available again from Setup and Settings.
- Replace the dense green studio interface with a larger, neutral map-first layout,
  restrained glass controls, standard icons, system typography, and clearer status text.
- Exercise all four setup guides in the isolated native smoke test without sending
  phone location commands.

## 0.1.3

- Accept Android 14's nonzero `am stopservice` result only after `dumpsys`
  confirms that both location services stopped.
- Allow Google's official 32-bit Windows `adb.exe` on Windows x64 while keeping
  the bundled Windows iPhone sidecar check strictly x64.
- Verify the real Android adapter and Appium Settings helper on an Android 14
  emulator with two location targets, helper readback, and cleanup. This is
  component coverage; physical USB acceptance still requires an Android phone.

## 0.1.2

- Automatically discard an unresolved `unknown`, `waiting`, or `error` recovery
  record when a different usable USB phone is discovered, allowing the new phone
  to be prepared and have a location set without manual journal cleanup.
- Cancel pending retries and reset the old adapter transport when that record is
  discarded. Ghost does not send Restore to the absent old phone, which may retain
  its simulated location until it is restarted or restored separately.
- Keep `active`, `applying`, `reconnecting`, and `stopping` sessions protected from
  automatic replacement.

## 0.1.1

- Reassert the fixed iPhone location on a one-second loop with awaited DVT command acknowledgements; show acknowledgement time and count without claiming a phone-app GPS measurement.
- Preserve a healthy iPhone connection during discovery polling while fresh acknowledgements continue. Android's helper emits timestamped fixes every two seconds; desktop status identifies helper readback separately.
- Recover the same device and applied target after USB replug within the same running Ghost process. Allow same-phone retry and target updates after a connection failure; application restart still requires manual Retry or Restore.
- Make Restore cancel automatic reconnection, including while offline or recovery is pending, and preserve focused controls during state updates.

These are implementation changes validated with software checks and controlled
transports. They do not establish physical Set/Update/Restore behavior or
phone-app compatibility; see `docs/hardware-test-matrix.md`.
