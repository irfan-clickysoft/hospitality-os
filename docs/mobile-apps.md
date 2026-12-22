# Stay360 on phones: where we are, and the way to store apps

*Written 20 December 2026. Updates decision D-12 in [`phase-0/08-decision-register.md`](phase-0/08-decision-register.md). Effort figures are rough, for choosing; they are not quotes.*

## Where we are

**No native iOS or Android app has been started.** There is no app project in this repository or in any other repository of ours, and no Apple or Google developer account set up for Stay360.

What staff and guests use on phones today is the web app:

- **Staff:** `apps/staff-web` is built to work on a phone and to install like an app.
  - It works in English and Urdu.
  - Housekeeping keeps working with no signal: work is queued on the phone and sent later.
  - #195 made every screen usable on an iPhone.
  - The installed-app change adds:
    - proper home-screen icons for iPhone and Android;
    - **Install the app** in the profile menu, with the steps in Help;
    - a **Reload** offer when a new version is deployed.
  - Installed, it opens full screen from its own icon. There is nothing to download from a store.
- **Guests:** web pages reached from their booking link:
  - confirmation and prices;
  - hotel information (Wi-Fi, meal times, house rules);
  - pre-check-in with ID;
  - room service;
  - "all your stays", after signing in with an email code;
  - reporting a problem, still in review in #203.

  This is the "guest web app first" path the plan chose.

## What the original plan said, and what happened

- **Staff:** D-12 planned an Expo (React Native) app, `apps/mobile-staff`, starting with housekeeping and maintenance. It would keep its own offline store and send push notifications, and management would be a module in the same app.

  The staff app was built on the web instead. It now goes well past the planned first version: it also covers the front desk, cashier, finance, reports and administration, in about 80 screens.
- **Guests:** web first, which is done. A native, white-label guest app is planned for release R4 (`09` §6).

## What only a store app would add

| Need | Installed web app today | Store app |
|---|---|---|
| Push notifications (new task, room ready, guest request, audit due) | Not built yet. Web push works on Android (Chrome) and, since iOS 16.4, on iPhone for apps added to the home screen | Yes (APNs / FCM) |
| Found in the App Store / Play Store; managed company phones | No | Yes |
| Camera: photos of rooms, IDs, payment slips | Photos work (file input with camera) | Yes, plus scanning ID cards and passports on the phone |
| Sending queued work while the app is closed | Sent when the app is next opened | Yes |
| Bluetooth: door locks (R4), receipt printers | Android Chrome only; not on iPhone | Yes |
| Updates | Instant, every deploy | Store review for each release, unless the app loads the live site |

## The options

### A. Keep the installed web app and add web push (smallest)

Rough effort: about a week. Nothing to set up with Apple or Google.

- **What it gives:** notifications to staff phones through the browser.
  - On Android, from Chrome.
  - On iPhone, only once Stay360 is on the home screen, and after the person allows notifications from inside the app.
- **What it needs:**
  - a key pair for web push;
  - a table of each person's phones;
  - a sender in the API;
  - choosing which events notify whom;
  - a permission prompt in the app.
- **What stays the same:** one codebase, and every deploy reaches every phone at once.

### B. Wrap the same app for the stores (Capacitor)

Rough effort: 2–4 weeks, plus account verification and Apple's review.

- **What it is:** the same screens inside a native shell. Through plugins it adds native push, the camera, Face ID or fingerprint, and background tasks.
- **Accounts:**
  - Apple Developer Program: USD 99 a year.
  - Google Play Console: USD 25 once.
  - Both should be in the company's name. Apple and Google both verify an organisation with a D-U-N-S number, which can take a few weeks, so start early whatever is chosen.
- **iPhone builds:** a Mac with Xcode, or a cloud build service. App signing, a store listing, privacy details and review.
- **Apple's risk:** Apple can refuse an app that is "just a website" (App Review guideline 4.2). For a staff app the usual route is private distribution:
  - TestFlight (builds expire after 90 days);
  - an unlisted app;
  - a Custom App through Apple Business Manager.

  Android can use Play's internal testing or managed Google Play.
- **Live site or bundled screens:**
  - If the shell loads the live site, updates stay instant, but the 4.2 risk is higher.
  - If the shell bundles the screens, each change needs a store release.

### C. Build the planned Expo apps (largest)

Rough effort: months for the whole staff app; weeks for one narrow role app.

- **What it is:** new native screens on the same API. It has the best phone feel and the best offline work.
- **The cost:** every screen is built a second time, in a second codebase that must keep pace with the web app, and translated again.
- **When it makes sense:** a focused app for one kind of work (housekeeping, maintenance, gate). That is exactly what D-12 first planned.

## Recommendation

1. **Now:** staff install the web app from the profile menu, using the installed-app change. After two or three weeks of use, ask what they miss.
2. **Most likely next:** if notifications are what is missing, choose **A (web push)**. It is days of work, with no stores involved.
3. **If the hotel wants Stay360 in the stores,** or needs ID scanning, sending work in the background on iPhone, or managed company phones: choose **B**. It is the same app in a native shell, given out privately. Start the Apple and Google organisation accounts as soon as this is likely, because of the verification wait.
4. **Keep C** for a focused housekeeping or maintenance app, only if B proves too slow on low-end Android phones or offline needs outgrow the web app's queue.

The guest side stays on the web: the booking link and "all your stays". A native guest app stays in R4.

**Guests installing a guest page (fixed).** Guest pages are on the staff app's site. They used to share its manifest, so a guest who picked "Install app" in Chrome, or "Add to Home Screen" on an iPhone, got the staff sign-in. Each guest page now names its own manifest, served by the API:
- **A booking page** installs that booking (`/#/b/…`), named after the hotel.
- **"All your stays"** installs that page for the business (`/#/my/<code>`).

The icon is Stay360's for now; the hotel's logo could replace it later.

## Decisions needed from Sunset

- **Notifications:** which events should notify which staff, and should they come with sound after hours?
- **Accounts:** whose name should the Apple and Google developer accounts be in, Sunset BnB or ClickySoft? This decides who owns the store listing.
- **Phones:** are staff on their own phones or on company phones? Company phones point to B with managed distribution.
