# Folio on iPhone and iPad

The iOS app runs **all of Folio on the device**: the extraction engine, source plugins
(including sandboxed scripts), the database, downloads, update checks, export and backup. No
computer or server is needed once it is installed, and downloaded chapters are readable offline.

It is built with [Capacitor](https://capacitorjs.com/), which wraps the same React interface
used in the browser in a native iOS app.

## No Mac?

GitHub can build, sign and upload the app for you: see [PUBLISHING.md](PUBLISHING.md).

## What you need

- A Mac with **Xcode 16** or newer (iOS apps can only be built and signed on a Mac).
- **Node.js 22.13+** on that Mac.
- An Apple ID. A free account can install the app on your own devices, but the install expires
  after 7 days and has to be redone. A paid Apple Developer membership ($99/year) is needed for
  TestFlight and the App Store, and builds signed with it last a year.
- An iPhone or iPad on iOS 15 or newer, or the iOS Simulator that comes with Xcode.

## Build and run

```bash
git clone https://github.com/goldenforex/folio.git && cd folio
```

```bash
npm install
```

```bash
npm run ios:build
```

```bash
npm run ios:open
```

`ios:build` builds the iOS bundle (`packages/web/dist-ios`) and copies it into the Xcode project
(`packages/mobile/ios`). `ios:open` opens the project in Xcode. Then:

1. Select the **App** target, open **Signing & Capabilities**, tick *Automatically manage
   signing* and choose your **Team** (your Apple ID).
2. Change the **Bundle Identifier** from `com.goldenforex.folio` to something unique to you, for
   example `com.yourname.folio`. Also put it in `packages/mobile/capacitor.config.ts` as `appId`.
3. Pick your iPhone (connected by cable or on the same Wi-Fi) or a simulator at the top, then
   press **Run** (⌘R).
4. First time on a real device: on the iPhone, open *Settings > General > VPN & Device
   Management*, trust your developer certificate, and enable *Developer Mode* if iOS asks.

After changing the code, run `npm run ios:build` again and press Run in Xcode.

## Trying it with the test site

The phone has no sources at first. To try everything with the local test site:

1. On the Mac, start the test site so the phone can reach it:

   ```bash
   FOLIO_TESTSITE_HOST=0.0.0.0 npm run testsite
   ```

   In the Simulator use `127.0.0.1`. On a real iPhone use the Mac's IP address (System Settings >
   Wi-Fi > Details), for example `192.168.1.20`.
2. In the app: **Settings > Network and privacy > Allowed private hosts**, add
   `192.168.1.20:4100` (or `127.0.0.1:4100` in the Simulator).
3. **Extensions > Repositories**, add `http://192.168.1.20:4100/folio-sources/index.json`, then
   install the three test sources from **Browse**.

For real websites, add sources the same ways as on desktop: from a repository, by pasting or
loading a definition file, or with **Discover > Add website**.

## How it works on the device

| Part | Desktop/server | iOS app |
| --- | --- | --- |
| HTML parsing | jsdom | WebKit's built-in `DOMParser` (same WHATWG parsing, CSS selectors and XPath) |
| Database | `node:sqlite` file | SQLite compiled to WebAssembly (sql.js), saved to the app's private data folder a moment after each change and immediately when the app goes to the background |
| Chapter text, cached pages, covers | SQLite `blobs` table | Individual files in the app's data folder, indexed in the database |
| HTTP | undici with DNS pinning | Capacitor's native HTTP (URLSession), so no browser CORS limits |
| API | Fastify server on 127.0.0.1 | The same router (`@folio/core/api`) called in-process |
| Plugin scripts | QuickJS (WebAssembly) | QuickJS (WebAssembly), unchanged |
| Notifications | Browser notifications | iOS local notifications |
| Export and backup | File download | iOS share sheet (save to Files, AirDrop, Books…) |

The core is shared code (`packages/core`); only the platform layer differs
(`packages/core/src/node.ts` on desktop, `packages/mobile/src` on iOS).

## Limitations

- **Background work.** iOS suspends apps shortly after they leave the screen. Update checks run
  while Folio is open and whenever you return to it (if the interval in Settings has passed).
  Downloads continue while the app is open. Folio does not yet use iOS background refresh.
- **Network protection.** URL checks (no private, loopback or link-local addresses unless you
  allow them), robots.txt, rate limits and timeouts work as on desktop. iOS performs DNS
  resolution itself, so the extra DNS-rebinding check of the desktop version is not available.
- **Plain HTTP sites.** The app allows `http://` sites (`NSAllowsArbitraryLoads`), because some
  novel sites still use it. Explain this when submitting to the App Store, or remove it from
  `packages/mobile/ios/App/App/Info.plist` if you only use HTTPS sites.
- **No bundled sources.** The app ships without any website sources, deliberately (see below).

## App Store considerations

- Apple's guideline 5.2 (intellectual property): apps that appear to help copy content can be
  rejected. Readers like Folio are accepted when they ship with **no sources for third-party
  sites** and let users add their own, which is how the iOS build is set up.
- Apple's guideline 2.5.2 limits apps that download code which changes how they work. Source
  scripts are downloaded code. They run sandboxed in an interpreter, which Apple often accepts,
  but approval is not guaranteed. If a review objects, only accept sources without a `script`
  in the App Store build.
- Keep the privacy answers simple: Folio collects no data and has no server. Everything stays on
  the device.

## Testing without a Mac

`npm run test:ios-browser` builds the iOS bundle and runs it in an iPhone-sized Chromium window.
Capacitor's plugins fall back to their web versions there (files go to IndexedDB, HTTP goes to
`fetch`). The test covers the on-device database, file storage, extraction on the browser's
`DOMParser`, installing sources from a repository, searching, reading, downloads, EPUB export,
data surviving a restart, and offline reading. `npm run test:sqljs` runs the core test suite on
the WebAssembly database. Neither replaces a run on a real device or in the Simulator.
