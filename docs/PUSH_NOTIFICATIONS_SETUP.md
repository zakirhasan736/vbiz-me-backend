# Push Notifications Setup — vBiz Me

**Date:** 2026-12-02  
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
- On iOS: Add to Home Screen first.
- Saving the contact does **not** auto-subscribe.

### 5. Test

1. Subscribe from a real device.
2. Update the card (photo, contact, event, etc.).
3. Notification should appear (lock screen if OS allows).

## Security

- Private key never leaves the backend.
- Do not rotate keys after users subscribe (causes delivery gaps until re-subscribe).
- Store production keys in a secrets manager.

## Troubleshooting

- 503 missing VAPID → env not loaded / not restarted.
- Subscribe fails → public key mismatch.
- No notification → user never subscribed or preferences off.

---

**Code is ready.** Set the keys, restart, and have users subscribe. Push notifications (including lock-screen) will work.
