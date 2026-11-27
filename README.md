# CloudKart: Cloud-Based E-Commerce Platform

React + Node.js shopping site running as Docker containers on a cloud VM, with a relational database,
object storage for images, JWT security with admin roles, and a live monitoring page.
Everything runs on **free** resources (Oracle Cloud "Always Free"; local run needs only Docker).

## Architecture
Browser -> Internet Gateway + VCN (security list: ports 22, 80) -> Compute VM (Docker) ->
  * `app` container: Node.js API + React frontend
  * `db` container: PostgreSQL (users, products, orders)
  * Object Storage bucket: product images (MinIO locally, OCI Object Storage in the cloud, same S3 API)

## Step 1: Run on your laptop (free, 5 minutes)
1. Install Docker Desktop.
2. In this folder run: `docker compose up --build`
3. Open http://localhost (shop). MinIO console: http://localhost:9001 (minioadmin / minioadmin123).
4. Admin login: `admin@cloudkart.com` / `Admin@123` (change in `.env`).

## Step 2: Deploy to Oracle Cloud Always Free (no charges if you stay inside Always Free)
1. Sign up at https://signup.oraclecloud.com (a card is needed for verification only). Pick a home region and **never click "Upgrade"**.
2. Console -> Compute -> Instances -> Create instance. Image: Ubuntu 22.04. Shape: **VM.Standard.E2.1.Micro** (Always Free eligible; or Ampere A1 if available). Tick "Assign a public IPv4 address", download the SSH key.
3. Networking -> your VCN -> Security List -> Add Ingress Rule: source `0.0.0.0/0`, TCP, destination port **80**.
4. SSH in and install Docker:
   ```
   ssh -i key.pem ubuntu@<PUBLIC_IP>
   curl -fsSL https://get.docker.com | sudo sh
   sudo iptables -I INPUT -p tcp --dport 80 -j ACCEPT      # Ubuntu on OCI blocks 80 by default
   ```
5. Copy the project (`scp -i key.pem -r cloudkart ubuntu@<PUBLIC_IP>:~`) then run `cd cloudkart && sudo docker compose up -d --build`.
   Visit `http://<PUBLIC_IP>`. Change `JWT_SECRET` and `ADMIN_PASSWORD` in `.env` first.
6. **Use real OCI Object Storage (optional, recommended for marks):**
   * Storage -> Buckets -> Create `cloudkart-images` (Standard tier).
   * Profile icon -> My profile -> Customer secret keys -> Generate: this gives an Access key and Secret key.
   * Profile -> Tenancy shows your **namespace**. Edit `.env`:
     ```
     S3_ENDPOINT=https://<NAMESPACE>.compat.objectstorage.<REGION>.oraclecloud.com
     S3_REGION=<REGION>        # e.g. ap-mumbai-1
     S3_ACCESS_KEY=<access key>
     S3_SECRET_KEY=<secret key>
     ```
   * Restart: `sudo docker compose up -d`. Uploaded product images now appear in your OCI bucket.
   * Keep total storage under 20 GB (Always Free limit).

## Step 3: Presentation demo script (maps to your ChatGPT outline)
1. **Compute:** show the running instance in the OCI console, then the site at its public IP.
2. **Networking:** show VCN, subnet, internet gateway and the security list rule for port 80.
3. **Storage:** log in as admin -> Add product with an image -> show the file in the OCI bucket.
4. **Database:** place an order as a customer -> on the VM run
   `sudo docker compose exec db psql -U kart cloudkart -c "select * from orders;"`
5. **Security:** explain JWT login, bcrypt-hashed passwords, admin-only product upload, only port 80/22 open.
6. **Monitoring:** open the site's Monitor tab (live CPU, memory, health of API/DB/storage) and the OCI Compute Monitoring graphs.
7. **Why cloud:** on-demand VM, managed object storage, pay-as-you-go (here Always Free), scalable by resizing or adding VMs behind a load balancer.

## Notes
* Never commit `.env` to GitHub. Set an OCI **budget alert of 1 INR** (Billing -> Budgets) as a safety net.
* Always Free VMs can be reclaimed if idle for long periods; keep the site visited or run light activity.
* Product images are served through the API (`/api/img/<key>`), so the bucket can stay private.
* The frontend loads React from a CDN, so the browser needs internet access. No build step.
