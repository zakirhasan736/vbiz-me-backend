# vBiz Me PWA + VAPID Push — Deploy Checklist

**Date:** 2026-12-17  
**Goal:** Make lock-screen push notifications work on the PWA (no native app).

## 1. Generate VAPID keys (one time)

Run this once on any machine that has Node:

```bash
npx web-push generate-vapid-keys
```

You will get:

- Public Key (starts with `B...`, ~87 characters)
- Private Key (shorter)

**Keep the private key secret.** Never commit it.

## 2. Place secrets — Backend (`vbiz-me-backend`)

Edit production `.env` (or your secrets manager):

```env
VAPID_PUBLIC_KEY=Bxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
VAPID_PRIVATE_KEY=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
VAPID_SUBJECT=mailto:admin@vbizme.com
```

- `VAPID_SUBJECT` must be a real `mailto:` address you control.
- Restart the backend API after saving.

## 3. Place the same public key — Frontend (`vbiz-me-administration`)

In production build env / `.env.local` / hosting secrets:

```env
NEXT_PUBLIC_VAPID_PUBLIC_KEY=Bxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

**Must be exactly the same public key** as the backend.

Rebuild and redeploy the Next.js app so the public key is baked in (or the app fetches it from `/api/.../vapid-public-key`).

## 4. Verify keys are live

```bash
curl -s https://YOUR-API-HOST/api/v1/public/push/vapid-public-key
```

Should return the same public key string.

## 5. Deploy the restored service worker

Confirm `public/sw.js` on the deployed site is the full version (~765 lines, contains `showNotification`, `timestamp`, `requireInteraction`).

After deploy, on each test phone:

1. Hard-refresh or close the PWA completely and reopen it.
2. Confirm the new service worker is active (DevTools → Application → Service Workers).

## 6. User steps (must be done on the real device)

**Android / Desktop Chrome / Edge / Firefox:**

1. Open the public vCard over HTTPS.
2. Tap Follow / Enable notifications.
3. Tap **Allow** on the browser prompt.

**iPhone / iPad (required):**

1. Open the vCard in **Safari**.
2. Tap Share → **Add to Home Screen**.
3. Open the card from the new Home Screen icon (not the browser tab).
4. Tap Follow / Enable notifications and tap **Allow**.

Saving a contact alone does **not** subscribe the device.

## 7. Test

1. From a subscribed device, note that the subscription was saved (no error in the UI).
2. Update the card (photo, contact info, event flyer) or trigger an owner alert.
3. Lock the phone.
4. Notification should appear on the lock screen using the phone’s current time.

## 8. If it still fails

- Check backend logs for `VapidPkHashMismatch` or 503 “Push notifications are not configured”.
- Confirm the subscription row exists in the database for that endpoint.
- On iOS, confirm the site was opened from the Home Screen icon after Add to Home Screen.
- Re-subscribe after any VAPID key change (old subscriptions become invalid).

## What this PR does not change

- No native mobile app is required.
- Urgency is already set to `high` on every send.
- Service worker already forces device timestamp and `requireInteraction` for owner alerts.
