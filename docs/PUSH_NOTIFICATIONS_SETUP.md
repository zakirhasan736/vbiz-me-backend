# Push Notifications Setup — vBiz Me

**Date:** 2026-12-04  
**Status:** Code is complete. This is the operational checklist.

## Sample VAPID keys (EXAMPLE ONLY — generate your own for production)

```env
# EXAMPLE ONLY — do not use in production
VAPID_PUBLIC_KEY=BJwA3OvLgJCTN47N1W1G19v1IUvZnIcxwdGo3KMSM8mo1KfgJQEtUS131-rFhqo2bofC6i8lSGJZduvuKTuY05w
VAPID_PRIVATE_KEY=KiKm9POuH0ZSI5LqJtjsDpwtE94e_iB9vEMCoIFUO6g
VAPID_SUBJECT=mailto:support@vbiz.me
```

**Generate your own real keys:**

```bash
npx web-push generate-vapid-keys
```

or

```bash
node -e "const c=require('crypto');const e=c.createECDH('prime256v1');e.generateKeys();console.log('PUBLIC:',e.getPublicKey('base64url'));console.log('PRIVATE:',e.getPrivateKey('base64url'));"
```

## What you must do (one-time)

### 1. Backend environment (`vbiz-me-backend/.env`)

```env
VAPID_PUBLIC_KEY=YOUR_PUBLIC_KEY_HERE
VAPID_PRIVATE_KEY=YOUR_PRIVATE_KEY_HERE
VAPID_SUBJECT=mailto:admin@vbizme.com
```

Restart the API after saving.

### 2. Frontend environment (`vbiz-me-administration/.env.local`)

```env
NEXT_PUBLIC_VAPID_PUBLIC_KEY=YOUR_PUBLIC_KEY_HERE
```

Must be the **exact same** public key. Restart Next.js.

### 3. Verify

```bash
curl -s https://YOUR-API/api/v1/public/push/vapid-public-key
```

Should return the public key.

### 4. User must subscribe

- Open a public vCard.
- Allow notifications (or use the follow modal).
- On iOS: Add to Home Screen first (see detailed steps below).
- Saving the contact does **not** auto-subscribe.

### 5. Test

1. Subscribe from a real device.
2. Update the card (photo, contact, event, etc.).
3. Notification should appear (lock screen if OS allows).

## iOS: Add to Home Screen (required for push)

On iPhone and iPad, Safari (and Chrome) only allow Web Push after the site is installed as a Home Screen web app. Without this step, the subscribe button will fail or show guidance to add to Home Screen.

### Steps for the user

1. Open the public vCard in **Safari** (recommended). Chrome on iOS also works but Safari is more reliable.
2. Tap the **Share** button (square with arrow pointing up) at the bottom of the screen.
3. Scroll down and tap **Add to Home Screen**.
4. Optionally edit the name, then tap **Add**.
5. The vCard icon now appears on the Home Screen.
6. **Open the card from that Home Screen icon** (not from the browser tab).
7. Tap the follow / enable notifications button and choose **Allow** when the system prompt appears.
8. Notifications will now arrive for that device (including lock screen when the OS allows).

### Important iOS notes

- The site must be served over HTTPS.
- The user must open the installed Home Screen version before granting permission.
- If they previously denied permission, they must go to **Settings → Notifications → [App Name]** and enable it, or remove the Home Screen icon and re-add it.
- iOS does not support notification actions (buttons) as reliably as Android/desktop; the body tap still opens the card.

## Security

- Private key never leaves the backend.
- Do not rotate keys after users subscribe (causes delivery gaps until re-subscribe).
- Store production keys in a secrets manager.

## Troubleshooting

- 503 missing VAPID → env not loaded / not restarted.
- Subscribe fails → public key mismatch.
- No notification → user never subscribed or preferences off.
- iOS subscribe fails or shows Home Screen message → user did not add to Home Screen and open from the icon first.

---

**Code is ready.** Set the keys, restart, and have users subscribe (with the iOS Home Screen step on Apple devices). Push notifications (including lock-screen) will work without a native app.
