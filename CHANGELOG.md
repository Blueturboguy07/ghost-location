# Changelog

## 0.1.17

- One new page after the setup shows where to send a bug or an idea. People who have Ghost already see it one time.
- Report a Bug: leave your email, and we will respond to you within 24 hours.

## 0.1.16

- When a folder of the iPhone tools belongs to the admin user, Ghost now says which folder it is and gives you the command that repairs it. Before, you only saw "PermissionError".

## 0.1.15

**New** - Report a Bug: the button at the top right and on the app's icon opens a page that goes to the people who build the app.

- The button is on the sign-in page too. Report a Bug is also in the Help menu, in the Dock menu (Mac) and in the taskbar menu (Windows).
- The page shows everything that goes with your report. You can add up to 3 screenshots.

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
