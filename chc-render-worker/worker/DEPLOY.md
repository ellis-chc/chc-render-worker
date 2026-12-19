# Deploying the render server without a terminal

The render server is the only part of Coffeehouse Cinema OS that cannot run inside the
app: it needs a machine with a large disk and hours of uninterrupted CPU. This guide sets
that machine up from web dashboards only. No SSH, no local terminal, no Linux commands.

You end up with:

- a render server that the app calls at `https://render.coffeehousecinemaos.com`
- automatic HTTPS, restarted automatically if it ever stops
- the original master MP4 in Cloudflare R2, the same file in Mux for streaming
- nothing to maintain day to day

Time: about 25 minutes. Cost: about €30 a month (see the end of this guide).

---

## What you need

- A GitHub account (free).
- A Cloudflare account (you have one).
- A Hetzner Cloud account (you have one).
- The app open on the Secrets page.

---

## Step 1. Put the worker code in its own repository

The server downloads the worker from GitHub, so the worker needs to live in a repository
of its own. It holds no secrets, so it can be public, which means no keys to manage.

> A ZIP of exactly these files, with the folder structure already correct, is served at
> `/chc-render-worker.zip` from the app. Unzip it and drag the `worker` and `src` folders
> into the repository page in your browser.

1. On github.com, click **New repository**.
2. Name it `chc-render-worker`. Choose **Public**. Do not add a README.
3. Click **Create repository**.
4. On the empty repository page, click **uploading an existing file**.
5. Drag the whole `worker` folder into the page, and commit.
6. Click **Add file → Create new file**. In the file name box type exactly
   `src/shared/renderPresets.js`. Paste the contents of that file from the app's code,
   then commit.

The repository should now contain `worker/` and `src/shared/renderPresets.js`. Both are
needed: the image is built from the repository root, so the encoding presets are the same
file the interface reads.

> Keep the folder names exactly as they are. The Dockerfile refers to them.

---

## Step 2. Create the storage bucket

1. In the Cloudflare dashboard, open **R2**.
2. **Create bucket**, name it `chc-screening-masters`, leave it private.
3. Open **Manage R2 API Tokens → Create API token**.
4. Permission **Object Read & Write**, scoped to that bucket.
5. Copy the **Access Key ID** and **Secret Access Key** now. They are shown once.
6. Note the **Account ID** from the R2 overview page.

---

## Step 3. Create the server

1. In the Hetzner console, click **Add Server**.
2. Location: **Hilversum (HEL1)** or the closest to you.
3. Image: **Ubuntu 24.04**.
4. Type: **CPX32** (4 vCPU, 8 GB RAM, 160 GB disk). The disk is the working space, so no
   separate volume is needed. Choose **CPX42** (8 vCPU, 16 GB, 320 GB) if you want
   renders to finish about twice as fast.
5. Scroll to **Cloud config** and paste the contents of `worker/cloud-init.yaml`,
   after replacing every `CHANGE_ME`. The repository address is already set to
   `ellis-chc/chc-render-worker`, so only these are left:
   - `CHANGE_ME_SHARED_SECRET` — a long random string. Make one by opening
     https://www.uuidgenerator.net and joining two of the results, or any password
     generator set to 50 characters. You will paste the same value into the app in Step 5.
   - `R2_ENDPOINT` — replace `CHANGE_ME_ACCOUNT_ID` with your Cloudflare account ID.
   - `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` — from Step 2.
6. Create the server, and note its IP address.

The server installs itself in the background, usually in three to five minutes.

---

## Step 4. Point a name at it

1. In Cloudflare, open your domain's **DNS → Records**.
2. **Add record**: Type `A`, Name `render`, content is the server's IP address.
3. Set the proxy status to **DNS only** (grey cloud, not orange). The certificate is
   issued to the server itself, and the proxy would hide it.
4. Save.

Caddy keeps asking for the certificate until this record exists, so creating it after the
server is running is fine. It usually appears within a minute of the record going live.

---

## Step 5. Tell the app where it is

In the app, open **Secrets** and add two:

| Name | Value |
|---|---|
| `RENDER_WORKER_URL` | `https://render.coffeehousecinemaos.com` |
| `RENDER_WORKER_SECRET` | the same random string from Step 3 |

---

## Step 6. Check it

Open `https://render.coffeehousecinemaos.com/health` in a browser. It should answer
something like:

```json
{"ok":true,"busy":false,"queued":0,"storage":true,"freeGb":150}
```

`storage:true` means R2 is connected. Then open any event in the app, go to
**Exhibition → Prepare Screening**, and the cloud renderer is offered instead of the
on-device one.

---

## What this costs

Checked December 2026, per month, and the render server is idle most of the time because
it only works when you prepare a screening.

| Option | Monthly | Notes |
|---|---|---|
| **Hetzner CPX32** (4 vCPU, 8 GB, 160 GB) | **€30.49** | Recommended. Includes 20 TB of traffic. No per-render charge. |
| Hetzner CPX42 (8 vCPU, 16 GB, 320 GB) | €59.49 | Renders roughly twice as fast. |
| Fly.io, `performance-4x` + 100 GB volume | about $147 | Cheapest managed option, but deploying needs the `flyctl` command line. |
| Railway, Pro plan, 4 vCPU / 8 GB + 100 GB volume | about $195 | Pro is required: Hobby volumes stop at 5 GB. Billed for every hour the container exists. |
| Render, 4 CPU / 16 GB background worker + 100 GB disk | about $250 | The 2 CPU / 4 GB tier is $110 but too slow for a full programme. |

Cloudflare R2 storage is separate and small: $0.015 per GB per month, first 10 GB free,
so a 20 GB master costs about 30 cents a month to keep.

**Why not a managed platform.** They all work technically, and the worker already accepts
a job and returns immediately, so none of their request timeouts get in the way. The
problem is cost and shape. A renderer needs a persistent disk and a process that is
listening when you press Prepare, so nothing can sleep between screenings, and you pay
for a 4 to 8 core machine around the clock to use it a few hours a month. That is five to
eight times the Hetzner price for the same work, and their shared CPUs are the weakest
part of the chain for sustained encoding. Hetzner plus the one-paste setup above keeps
the managed-platform simplicity without the bill.

---

## Updating the worker later

When the worker code in the app changes, copy the changed files to the GitHub repository.
Then open the Hetzner console, click **Console** on the server (a terminal in the browser,
nothing to install), and run:

```bash
cd /opt/chc/src && git pull
docker build -f worker/Dockerfile -t chc-render /opt/chc/src
docker rm -f chc-render
docker run -d --name chc-render --restart unless-stopped -p 127.0.0.1:8080:8080 \
  --env-file /opt/chc/.env -v /srv/render:/data chc-render
```

Renders already running finish first if you wait for `busy:false` on the health page.

---

## If something is wrong

| What you see | What it means |
|---|---|
| The health page does not load | The name does not point at the server yet, or Caddy is still getting its certificate. Wait a few minutes, then check the DNS record is grey-clouded. |
| `"storage":false` | An R2 value in `/opt/chc/.env` is wrong. Fix it in the Hetzner browser console and restart the container with the command above. |
| Prepare Screening says the renderer is not connected | `RENDER_WORKER_URL` or `RENDER_WORKER_SECRET` is missing or different from the server's value. |
| A render fails at the start | The film's source link has expired. Open the film and refresh its screening file, then prepare again. |
| The disk fills up | Failed jobs keep their scratch files so a retry can resume. Remove them in the browser console: `rm -rf /srv/render/segments/*`. |

The full server-side notes, including how to do this by hand with SSH instead, are in
`README.md`.
