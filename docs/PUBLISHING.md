# Publishing Folio to the App Store without a Mac

GitHub builds, signs and uploads the iOS app on its own macOS machines
(`.github/workflows/ios.yml`). Everything you do yourself happens in a web browser or on your
iPhone.

**Costs:** the Apple Developer Program is $99 per year. GitHub Actions on a private repository
includes free monthly minutes. macOS minutes count 10× (one upload uses roughly 15–25 of the
free allowance's macOS minutes), which is enough for several builds a month.

## 1. Join the Apple Developer Program (once)

1. On your iPhone, install the **Apple Developer** app and choose *Account > Enroll*, or go to
   <https://developer.apple.com/programs/enroll/>. Enroll as an **Individual**. You need an Apple
   ID with two-factor authentication.
2. Approval can take up to 48 hours. Afterwards, open <https://developer.apple.com/account>,
   then *Membership details*, and note your **Team ID** (10 characters, e.g. `A1B2C3D4E5`).

## 2. Register the app's identifier (once)

<https://developer.apple.com/account/resources/identifiers/list> → **+** → *App IDs* → *App*:

- Description: `Folio`
- Bundle ID: **Explicit**, `com.goldenforex.folio` (or your own; if you change it, also set a
  GitHub *variable* named `APP_BUNDLE_ID` to the same value in step 5)
- No extra capabilities are needed. Click *Register*.

## 3. Create the app in App Store Connect (once)

<https://appstoreconnect.apple.com/apps> → **+** → *New App*:

- Platform **iOS**, Name: the name shown on the App Store. It must be unique; "Folio" is
  probably taken, so try for example **Folio – Novel Reader**.
- Primary language, Bundle ID from step 2, SKU: `folio-ios`, User access: Full access.

## 4. Create an App Store Connect API key (once)

<https://appstoreconnect.apple.com/access/integrations/api> → *Team Keys* → **+**:

- Name `GitHub Actions`, Access **Admin**. Admin is required so Apple can create the
  distribution certificate in the cloud for you; that replaces the Keychain steps that normally
  need a Mac.
- Download the `.p8` file (it can be downloaded only once) and note the **Key ID** and the
  **Issuer ID** shown above the list.

## 5. Add the secrets to GitHub (once)

On <https://github.com/goldenforex/folio/settings/secrets/actions>, click *New repository
secret* four times:

| Name | Value |
| --- | --- |
| `APPLE_TEAM_ID` | Team ID from step 1 |
| `ASC_KEY_ID` | Key ID from step 4 |
| `ASC_ISSUER_ID` | Issuer ID from step 4 |
| `ASC_KEY_P8` | The whole contents of the `.p8` file, including the `BEGIN`/`END` lines (open it in any text editor and copy everything) |

Optional, under the *Variables* tab: `APP_BUNDLE_ID` if you chose a different bundle ID.

## 6. Build and upload (every release)

1. <https://github.com/goldenforex/folio/actions/workflows/ios.yml> → **Run workflow**.
2. Choose the branch (`main` once the iOS work is merged), keep *Sign and upload* ticked, and
   enter the version, e.g. `1.0.0`. Each run gets a new build number automatically.
3. After about 15–25 minutes the run turns green. Apple then processes the build for 5–30
   minutes; you receive an email when it's ready.

If the run fails, open it and look at the red step. The most common causes are a missing or
mistyped secret, a bundle ID that doesn't match step 2, or an API key without the Admin role.

## 7. Try it on your iPhone with TestFlight

1. App Store Connect → your app → **TestFlight** → *Internal Testing* → **+** → add yourself.
2. Install **TestFlight** from the App Store on your iPhone and accept the invitation; Folio
   appears there. TestFlight builds last 90 days.

## 8. Submit for review

In App Store Connect → your app → the version under *iOS App*:

- **Screenshots**: upload the six images from `store/screenshots/` (1290 × 2796, accepted for
  the 6.9" display size). Only iPhone screenshots are needed: the app is iPhone-only.
- **Text**: copy the description, keywords, promotional text and so on from
  `store/listing.md`.
- **Support URL** and **Privacy Policy URL**: both are required and must be public web pages.
  The repository is private, so publish `store/privacy-policy.md` somewhere public, such as a
  public GitHub Gist, Google Sites or Notion, and use the same page or an email contact page as
  the support URL.
- **App Privacy** → *Get Started* → **"No, we do not collect data from this app"**.
- **Age rating**: answer the questionnaire. Choose "Unrestricted web access: Yes", because users
  can read any website, which results in a 17+ rating.
- **Category**: Books. **Price**: Free (or your choice).
- **Build**: pick the build uploaded in step 6.
- **App Review Information**: paste the review notes from `store/listing.md`, filled in with a
  public page the reviewer can open. Without one, a reviewer only sees an empty app and may
  reject it.
- Click **Add for Review**, then **Submit**. Reviews usually take 1–3 days.

## Things that can lead to rejection, and what to do

- **Guideline 5.2 (intellectual property)**: keep the app free of bundled sources for
  third-party sites, which it already is, and don't mention specific piracy sites in the listing
  or screenshots.
- **Guideline 4.2 (minimum functionality)**: a reviewer needs something to read. Give them a URL
  of public-domain or your own content in the review notes.
- **Guideline 2.5.2 (downloaded code)**: if a reviewer objects to source scripts, ask me to make
  the App Store build accept only script-free sources.
- **`NSAllowsArbitraryLoads`** (plain-http sites): explain in the notes that users add their own
  websites and some still use HTTP.
