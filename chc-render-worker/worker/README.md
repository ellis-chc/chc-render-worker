# Screening render worker

This is the machine that renders a whole screening programme into one continuous
exhibition master. It runs one job at a time, keeps working after the browser is closed,
and stores the original MP4 in object storage while sending the same file to Mux for
streaming.

You do not need to have deployed a container before. Follow the steps in order.

> **The simplest way to set this up is `DEPLOY.md`.** It does everything below from web
> dashboards alone, with no terminal on your own computer, using `cloud-init.yaml`.
> The steps here are the same setup done by hand, and are still the reference for what
> the server is doing and how to look after it.

---

## What you need before you start

- A Hetzner Cloud account (or any Linux server with Docker).
- A Cloudflare account, for R2 storage.
- The app's Secrets page open in another tab.

Nothing here needs to be built on your own computer. The server builds it.

---

## Step 1. Create the server

1. Sign in at https://console.hetzner.cloud
2. Create a project, then **Add Server**.
3. Location: the one closest to you.
4. Image: **Ubuntu 24.04**.
5. Type: **CX22** (2 vCPU, 4 GB RAM, 40 GB disk). This is enough for the first tests.
6. SSH key: add one, or choose a root password and keep it safe.
7. Create the server and note its IP address.

## Step 2. Create the storage volume

Rendering needs scratch space larger than the server's own disk.

1. In the same project, open **Volumes** and **Create Volume**.
2. Size: **100 GB**. Location must match the server.
3. Attach it to the server you just created.
4. Note the device name it shows (usually `/dev/sdb`).

## Step 3. Connect and prepare the server

On your computer, open a terminal and run the commands below, replacing the IP address.

```bash
ssh root@YOUR_SERVER_IP
```

Then, on the server:

```bash
# Mount the volume at /mnt/render
mkfs.ext4 /dev/sdb
mkdir -p /mnt/render
echo '/dev/sdb /mnt/render ext4 defaults 0 2' >> /etc/fstab
mount -a
df -h /mnt/render          # should show about 100G

# Install Docker
apt-get update
apt-get install -y docker.io
systemctl enable --now docker

# Install git, so the server can fetch this repository
apt-get install -y git
```

## Step 4. Create the storage bucket

1. In the Cloudflare dashboard, open **R2**.
2. **Create bucket**, name it `chc-screening-masters`. Leave it private.
3. Open **Manage R2 API Tokens**, then **Create API token**.
4. Permission: **Object Read & Write**, scoped to that bucket.
5. Copy the **Access Key ID** and **Secret Access Key** now. They are shown once.
6. Note your **Account ID** from the R2 overview page. The endpoint is
   `https://<account-id>.r2.cloudflarestorage.com`.

## Step 5. Put the code on the server

The repository must be reachable from the server. If it is in a private repository,
clone it with a deploy key.

```bash
cd /root
git clone YOUR_REPOSITORY_URL chc
cd chc
```

## Step 6. Write the settings file

```bash
cp worker/.env.example worker/.env
openssl rand -hex 32          # copy this output, it is the shared secret
nano worker/.env
```

Fill in:

- `APP_BASE_URL` — already set to `https://coffeehousecinemaos.com`
- `RENDER_WORKER_SECRET` — the value from `openssl rand -hex 32`
- `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` — from Step 4
- `DATA_DIR` — leave as `/data`; it is mounted below

Save with `Ctrl+O`, `Enter`, then `Ctrl+X`.

## Step 7. Build and start

```bash
cd /root/chc
docker build -f worker/Dockerfile -t chc-render .

docker run -d \
  --name chc-render \
  --restart unless-stopped \
  -p 8080:8080 \
  --env-file worker/.env \
  -v /mnt/render:/data \
  chc-render
```

Check it started:

```bash
docker logs --tail 30 chc-render
curl http://127.0.0.1:8080/health
```

`/health` should answer `{"ok":true,...}` with `"storage":true`.

## Step 8. Make the worker reachable by the app

The app must be able to reach the worker over HTTPS. Put it behind Caddy, which gets a
certificate automatically.

```bash
apt-get install -y caddy
```

Edit `/etc/caddy/Caddyfile` so it contains only:

```
render.yourdomain.com {
    reverse_proxy 127.0.0.1:8080
}
```

Then:

```bash
systemctl reload caddy
```

Point a DNS `A` record for `render.yourdomain.com` at the server IP first. Once
`https://render.yourdomain.com/health` answers in a browser, the worker is reachable.

## Step 9. Tell the app where it is

In the app, open **Secrets** and add:

| Name | Value |
|---|---|
| `RENDER_WORKER_URL` | `https://render.yourdomain.com` |
| `RENDER_WORKER_SECRET` | the same secret from Step 6 |

Until both exist, Prepare Screening says the cloud renderer is not connected yet and
offers the on-device renderer instead.

---

## Day to day

```bash
docker logs -f chc-render        # watch a render
docker restart chc-render        # restart
docker stats chc-render          # CPU and memory during a render
df -h /mnt/render                # free space
```

Scratch files are deleted after each successful job. If a job fails, its scratch folder
is kept so a retry can resume instead of starting over.

## Updating the worker

```bash
cd /root/chc
git pull
docker build -f worker/Dockerfile -t chc-render .
docker rm -f chc-render
docker run -d --name chc-render --restart unless-stopped -p 8080:8080 \
  --env-file worker/.env -v /mnt/render:/data chc-render
```

## Security notes

- The bucket stays private. Downloads are short-lived signed links minted on request.
- The worker holds the storage credentials; the app never does.
- The worker holds no Mux token and no filmmaker links. It receives one job id, then asks
  the app for short-lived addresses that expire within hours.
- Only port 443 (through Caddy) and 22 are needed. Close everything else in the Hetzner
  firewall.
