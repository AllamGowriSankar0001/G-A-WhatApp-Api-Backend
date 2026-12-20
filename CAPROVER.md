# CapRover deployment — TrizenDialog

## Important: env vars live in CapRover UI, not in `captain-definition`

`captain-definition` only points CapRover at the Dockerfile. **Do not put secrets or runtime config there** — CapRover reapplies that file on every git deploy and can overwrite values you set in the dashboard.

## First-time setup

1. Create the app in CapRover (HTTP port: backend **4010**, frontend **80**).
2. Open **App Configs → Environment Variables**.
3. Copy variables from `.env.example` and set real values in the CapRover UI.
4. Deploy once from git.

### Backend (required in production)

| Variable | Notes |
|----------|--------|
| `NODE_ENV` | `production` |
| `PORT` | `4010` |
| `MONGODB_URI` | Newly rotated URI for the shared G&A MongoDB cluster (server-side only) |
| `JWT_SECRET` | min 16 chars |
| `ENCRYPTION_KEY` | 64-char hex (AES-256-GCM) |
| `CORS_ORIGIN` | Exact frontend origin(s), comma-separated, no trailing slash |
| `REDIS_URL` | Optional but needed for queues |

`FRONTEND_URL` is an optional alias merged into the CORS allowlist.

### Frontend

| Variable | Notes |
|----------|--------|
| `VITE_API_URL` | `https://wa-dialog-backend.backend.extrahand.in/api/v1` |

Read at **container start** (entrypoint writes `runtime-config.js`). No image rebuild needed.

## Changing config after deploy (CORS, API URL, secrets)

1. CapRover → your app → **App Configs → Environment Variables**
2. Edit the value (e.g. add another origin: `https://a.com,https://b.com`)
3. Click **Save & Restart** (or Save then Restart)

**Do not** redeploy from git just to change env vars.

- **Restart** = new container, reads updated env → enough for CORS, `VITE_API_URL`, DB URLs, etc.
- **Rebuild / git deploy** = only when **code** or Dockerfile changed

## CORS checklist

Production console: [trizen-dialog.extrahand.in](https://trizen-dialog.extrahand.in)  
Use the **origin only** (no `/login` or other paths):

```env
CORS_ORIGIN=https://trizen-dialog.extrahand.in
```

Multiple origins (custom domain + legacy CapRover URL + local dev):

```env
CORS_ORIGIN=https://trizen-dialog.extrahand.in,https://wa-dialog-frontend.backend.extrahand.in,http://localhost:5173
```

After saving, **restart the backend app**. Check logs for `corsOrigins: [...]` on startup.

## MongoDB indexes & seed (one-off)

Dialog uses namespaced `dialog_*` collections in the shared G&A MongoDB database.
Collections and their query indexes are created by the native MongoDB driver on
backend startup. No existing data migration or collection drops are performed;
existing external database data must be left untouched.

```bash
npm run seed:admin
```
