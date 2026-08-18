# Storage — Deploy Guide

Frontend aur backend dono kaise deploy karne hain, aur kyun.

---

## Deploy hota kaise hai (architecture)

Koi cloud host nahi hai. **Yeh machine hi server hai.** Public traffic Oracle Cloud
VPS pe aata hai aur **rathole tunnel** se yahan aata hai:

```
Browser
   |
   v
storage.lackoff.com / api.storage.lackoff.com   (VPS nginx + SSL)
   |
   v  rathole tunnel (control port 2333)
   |
Yeh machine
   |-- 127.0.0.1:3002   storage-frontend   (serve -s dist)   <- static build
   `-- 127.0.0.1:4002   storage-backend    (nodemon server.js)
```

| Domain | Kahan jaata hai | Kaise chalta hai |
|---|---|---|
| `storage.lackoff.com` | `127.0.0.1:3002` | `serve -s dist` — **static build, rebuild chahiye** |
| `api.storage.lackoff.com` | `127.0.0.1:4002` | `nodemon server.js` — **auto-reload** |

Sab kuch ek tmux session `lackoff-services` me chalta hai, har service apni window me.

**Iska seedha matlab:**

- **Backend deploy = kuch nahi karna.** Nodemon `.js` file badalte hi khud restart
  kar deta hai. (Exception: `.env` badla ho to manual restart chahiye — neeche dekho.)
- **Frontend deploy = rebuild zaroori hai.** `serve` sirf `dist/` folder parosta
  hai. Source badalne se kuch nahi hota jab tak `npm run build` na chale.

---

## Backend deploy

```bash
cd "/media/rajnish/Local Disk/Website_Projects/storage/storage-backend"
git pull
npm install            # sirf jab package.json badla ho
```

Ab nodemon khud restart ho jayega. Confirm karo:

```bash
curl -s http://localhost:4002/api/health
# {"status":"ok","message":"Cloud Storage API is running"}
```

Logs:

```bash
tmux attach -t lackoff-services      # Ctrl+B then 5  -> storage-be window
                                     # Ctrl+B then D  -> detach
```

### `.env` badla ho to

Nodemon `.env` ko watch nahi karta. Restart force karo:

```bash
touch "/media/rajnish/Local Disk/Website_Projects/storage/storage-backend/server.js"
```

Ya tmux window me `Ctrl+C` phir up-arrow + Enter.

### Central auth backend (lackoff)

Storage login/signup ke liye lackoff backend pe depend karta hai
(`EXTERNAL_AUTH_API`). Usme change kiya ho to wahi tarika:

```bash
cd "/media/rajnish/Local Disk/Website_Projects/lackoff/backend"
git pull && npm install
touch server.js        # sirf agar .env badla ho
```

> `INTERNAL_API_KEY` **dono backends me byte-by-byte same hona chahiye.** Match na
> ho to admin se banaye gaye users unverified reh jaayenge aur login pe
> "Please verify your email" 403 milega.

---

## Frontend deploy

`serve` sirf `dist/` parosta hai, isliye **build kiye bina koi change live nahi hoga.**

### Aasan tarika (recommended)

```bash
bash "/media/rajnish/Local Disk/Website_Projects/website_and_samba_startup/redeploy.sh" storage
```

Yeh build karta hai aur uski tmux window me `serve` restart kar deta hai. Build
fail ho jaye to purana server chalta rehta hai — site down nahi hoti.

Saari sites ek saath: `redeploy.sh all`
Valid names: `lackoff | habit | storage | family | portfolio | prama | all`

### Manual tarika

```bash
cd "/media/rajnish/Local Disk/Website_Projects/storage/storage-frontend"
git pull
npm install                  # sirf jab package.json badla ho
npm run build                # dist/ banata hai
tmux send-keys -t lackoff-services:storage-fe C-c
tmux send-keys -t lackoff-services:storage-fe \
  "cd \"$PWD\" && serve -s dist -l tcp://127.0.0.1:3002" C-m
```

### Confirm karo naya build live hai

```bash
curl -s http://localhost:3002/ | grep -o 'assets/index-[A-Za-z0-9]*\.js'
```

Hash har build pe badalta hai. Browser me purana dikhe to hard-reload
(Ctrl+Shift+R) — `index.html` cache ho jata hai.

> `VITE_*` variables **build ke waqt** bundle me bake ho jaate hain. `.env` badla
> to `npm run build` dobara chalana **zaroori** hai — restart kaafi nahi.

---

## Poora deploy — copy-paste

```bash
BASE="/media/rajnish/Local Disk/Website_Projects"

# 1. Backend
cd "$BASE/storage/storage-backend" && git pull && npm install
touch server.js                                  # .env badla ho tab

# 2. Central auth (agar usme change kiya ho)
cd "$BASE/lackoff/backend" && git pull && npm install
touch server.js

# 3. Frontend
cd "$BASE/storage/storage-frontend" && git pull && npm install
bash "$BASE/website_and_samba_startup/redeploy.sh" storage

# 4. Check
curl -s http://localhost:4002/api/health; echo
curl -s http://localhost:3002/ | grep -o 'assets/index-[A-Za-z0-9]*\.js'
```

---

## Thumbnails

Original file sirf download pe jaati hai. Dekhne ke liye do chhote size
banaye jaate hain, dono `.thumbnails/` me cache hote hain:

| Kahan | Size | Endpoint |
|---|---|---|
| Grid tile | 400px, q60 | `/api/files/thumbnail/:id` |
| Full-screen viewer | 1920px, q78 | `/api/files/preview/:id` |
| **Download** | **original, chheda nahi** | `/api/files/download/:id` |

Video ka `preview` nahi banta — playback file ko hi byte-range se stream
karta hai (`Accept-Ranges`), to player utna hi kheenchta hai jitna chal raha
hai. 2 GB clip kholne pe poori file download nahi hoti.

- **Images** — sharp se. HEIC (iPhone) sharp se decode nahi hota, wo ffmpeg
  se banta hai (apne aap fallback ho jaata hai).
- **Videos** — ffmpeg se, 1 second wala frame (0s pe aksar black frame hota
  hai). 1s se chhoti clip ho to pehla frame.
- ffmpeg `ffmpeg-static` npm package se aata hai — system pe install karne ki
  zaroorat nahi.
- Ek waqt me zyada se zyada `cpus-2` thumbnails banti hain, baaki queue me.

### Bade import ke baad pre-warm karo

Warna pehli baar browse karte waqt tiles ek-ek karke bharenge:

```bash
cd "/media/rajnish/Local Disk/Website_Projects/storage/storage-backend"
node scripts/warmThumbnails.js                       # grid tiles (sab)
node scripts/warmThumbnails.js --type image          # sirf photos
node scripts/warmThumbnails.js --variant preview     # viewer-size copies
node scripts/warmThumbnails.js --email a@b.com       # ek user
```

Rafta: ~15 photos/second (thumb), ~3/second (preview), ~2 videos/second.

### Cache reset karna ho

```bash
rm -rf "/media/rajnish/Local Disk/Website_Projects/storage/storage-backend/.thumbnails"
```

Dobara maangne pe apne aap ban jaayengi. `.thumbnails/` gitignored hai aur
`UPLOAD_PATH` se alag hai, to user ki files me kuch add nahi hota.

---

## Sab kuch band / chalu

```bash
BASE="/media/rajnish/Local Disk/Website_Projects/website_and_samba_startup"
bash "$BASE/start_all.sh"      # rathole + samba + saari sites
bash "$BASE/stop_all.sh"
tmux attach -t lackoff-services
```

tmux windows: `0 rathole · 1 lackoff-be · 2 lackoff-fe · 3 habit-be · 4 habit-fe ·
5 storage-be · 6 storage-fe · 7 family-be · 8 family-fe · 9 portfolio-be ·
10 portfolio-fe · 11 prama-be · 12 prama-fe`

---

## Naye machine pe setup

`.env` git me **nahi** hai (usme secrets hote hain). Har backend ke liye
`.env.example` copy karke values bharni padengi:

```bash
cd storage-backend && cp .env.example .env && $EDITOR .env
cd lackoff/backend && cp .env.example .env && $EDITOR .env
cd storage-frontend && cp .env.example .env && $EDITOR .env
```

Zaroori baatein:

- `INTERNAL_API_KEY` dono backends me **same**. Generate:
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
- `EXTERNAL_AUTH_API` lackoff backend ko point kare (`http://localhost:4000`)
- Frontend ka `VITE_API_URL` **build se pehle** sahi hona chahiye
- MongoDB chal raha ho: `systemctl status mongod`

---

## Deploy ke baad kya check karein

```bash
# API zinda hai
curl -s http://localhost:4002/api/health

# Auth chain kaam kar rahi hai (token milna chahiye)
curl -s -X POST http://localhost:4000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"<super-admin-email>","password":"<password>"}'

# Frontend naya bundle de raha hai
curl -s http://localhost:3002/ | grep -o 'assets/index-[A-Za-z0-9]*\.js'
```

Browser me:

1. Login karke Dashboard khulta hai
2. Upload → **Choose Files** aur **Choose Folder** dono dikhte hain
3. Admin Panel → Users me har row pe 🔄 **Scan** button hai
4. Admin se naya user banao → wo turant login kar paaye (verification email ka
   intezaar na kare)

---

## Common problems

| Dikh raha hai | Wajah | Fix |
|---|---|---|
| Frontend me purana code | `dist/` rebuild nahi hua | `redeploy.sh storage` |
| Frontend me purana code, build ke baad bhi | Browser cache | Ctrl+Shift+R |
| Backend me purana behaviour | `.env` badla, nodemon ne nahi dekha | `touch server.js` |
| Naya user login pe 403 "verify your email" | `INTERNAL_API_KEY` mismatch | Dono `.env` me same karo, dono restart |
| Upload 500 deta hai | Storage path missing / read-only | Admin Panel me path check karo, `ls -ld` se permissions |
| `CORS blocked: <origin>` | Origin allowlist me nahi | `server.js` ka `allowedOrigins`, ya `CORS_ORIGINS` env |
| Site bahar se nahi khulti, localhost pe chalti hai | Rathole tunnel down | tmux window 0 dekho, `rathole ~/rathole/client.toml` |
| `npm run build` fail | Dependency mismatch | `rm -rf node_modules && npm install` |
| Grid me photo ki jagah khali tile | Thumbnail nahi ban paayi (corrupt file) | backend log dekho: `Image thumbnail failed for <id>` |
| Pehli baar folder kholne pe tiles dhire bhar rahi hain | Cache khali hai | `node scripts/warmThumbnails.js` chalao |

---

## Rollback

```bash
cd "/media/rajnish/Local Disk/Website_Projects/storage/storage-backend"
git log --oneline -5
git checkout <achhe-commit-ka-hash>
touch server.js
```

Frontend ke liye wahi, phir `redeploy.sh storage`.

Migration script (`scripts/migrateDedicatedPaths.js`) **files disk pe move karti
hai** — wo `git checkout` se wapas nahi hoti. Chalane se pehle hamesha bina
`--apply` ke dry run karo.
