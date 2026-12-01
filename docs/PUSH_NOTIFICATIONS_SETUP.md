# Push Notifications Setup — vBiz Me
**Date:** 2026-12-02  
**Status:** Code is complete. This document is the only remaining operational checklist.

## What already works in code
- Full Web Push (VAPID + ECDH/AES-GCM encryption).
- Public card subscribe / preferences / unsubscribe / rotate endpoints.
- Service worker handles `push`, lock-screen high-urgency, and self-healing on endpoint change.
- Owner and follower audiences with per-type preferences.
- Triggers already fire `pushService.notifyProfileUpdate(...)` (and related methods) when contact info, photos, videos, events, announcements, theme, etc. change.
- Dead subscriptions are cleaned up automatically (`VapidPkHashMismatch`, 410, etc.).

## What you must do (one-time)

### 1. Generate VAPID keys (once, keep forever)
```bash
npx web-push generate-vapid-keys
```
You will get a **Public Key** and a **Private Key**.

**Never commit the private key.** Treat it like a database password.

### 2. Backend environment (`vbiz-me-backend/.env` or secrets manager)
```env
VAPID_PUBLIC_KEY=BEl6...paste-public-key-here...
VAPID_PRIVATE_KEY=UUxI...paste-private-key-here...
VAPID_SUBJECT=mailto:admin@vbizme.com
```
Restart the API after changing these.

### 3. Frontend environment (`vbiz-me-administration/.env` or `.env.local`)
```env
NEXT_PUBLIC_VAPID_PUBLIC_KEY=BEl6...exact-same-public-key-as-backend...
```
The public key **must be identical**. Restart the Next.js app.

The frontend prefers the live endpoint `GET /api/v1/public/push/vapid-public-key` and falls back to this env var.

### 4. Verify keys are live
```bash
curl -s https://YOUR-API/api/v1/public/push/vapid-public-key
```
Expected: `{ "success": true, "data": { "publicKey": "BEl6..." } }`

### 5. User subscription (required for delivery)
- Open a public vCard.
- Allow notifications when the prompt appears (or use the follow / notification modal).
- On iOS the user must add the PWA to the home screen before push works reliably.
- Saving a contact to the phone does **not** automatically subscribe them.

### 6. What triggers a notification
When the card owner updates contact info, adds a photo/video, posts an event flyer, changes theme, etc., the existing code already calls the push service for active followers (respecting their preference toggles). High urgency is set so locked/idle devices can show it on the lock screen (OS permitting).

## Security rules
- Private VAPID key stays only on the backend.
- Do not rotate keys after users have subscribed (causes `VapidPkHashMismatch` until they re-subscribe). The code handles rotation, but delivery gaps until re-subscribe.
- Store production keys in a secrets manager, not plain text in shared places.

## Quick test
1. Subscribe on a public card from a real device (Chrome/Edge desktop or Android, or iOS PWA on home screen).
2. From the back office or API, update something on that card (contact, photo, event).
3. The subscribed device should receive the notification (lock screen if the OS allows).

## Troubleshooting
- 503 “missing VAPID keys” → backend env not loaded / not restarted.
- Subscribe fails → public key missing or mismatched; check live endpoint.
- Apple silent failures → key mismatch after rotation; force re-subscribe.
- No notification after update → user never subscribed, preferences off, or endpoint deactivated.

---
**Code is ready.** Complete the env steps above and push notifications will work end-to-end, including lock-screen delivery where the OS permits.
