# Deploy CloudKart to Oracle Cloud with one command (free tier)

What this builds: VCN + subnet + internet gateway + security list, **2 Ubuntu VMs** running Docker,
a **load balancer** (round robin, health-checked), a **private Object Storage bucket** for images,
a PostgreSQL database (private, port 5432 open only inside the VCN), and a **CPU alarm that emails you**.
All sizes are Always Free eligible.

## Steps
1. Create an Oracle Cloud Free account (https://signup.oraclecloud.com). Never click "Upgrade".
2. In the console click the **Cloud Shell** icon (top right, `>_`). It is free and already has Terraform.
3. Upload the project zip (Cloud Shell menu -> Upload), then:
   ```
   unzip cloudkart.zip && cd cloudkart/terraform
   terraform init
   terraform apply -var="alert_email=YOUR_EMAIL" -var="user_ocid=PASTE_USER_OCID"
   ```
   * `user_ocid`: Profile icon -> My profile -> OCID -> Copy.
   * If it asks for `tenancy_ocid` or `region`, paste them (Profile -> Tenancy; region shown top right, e.g. `ap-mumbai-1`).
   * Type `yes`. It takes about 5 minutes.
4. Terraform prints `website_url`. **Wait about 5 more minutes** while the VMs install Docker and build the app, then open it.
5. Confirm the subscription email Oracle sends you, or alarms will not reach you.
6. Delete everything afterwards: `terraform destroy`.

## Demo script
* **Infrastructure as code:** show `main.tf` and the resources it created in the console.
* **Load balancing:** open the Monitor tab and refresh several times; the *Host* value alternates between web1 and web2.
* **High availability:** Compute -> stop `cloudkart-web2` -> site still works -> start it again.
* **Storage:** admin login -> Add product with image -> show the object in the `cloudkart-images` bucket.
* **Database:** place an order, SSH to web1, run `sudo docker compose -f docker-compose.cloud-db.yml exec db psql -U kart cloudkart -c "select * from orders;"` (in `/opt/cloudkart`).
* **Security:** DB reachable only inside the VCN, bucket private, JWT auth, admin-only routes.
* **Monitoring:** Monitor tab + OCI Compute metrics + the CPU alarm.
* **Scalability:** add another `oci_core_instance` and backend in Terraform (explain; Always Free allows 2 micro VMs).

## If something fails
* "Out of host capacity" / shape unavailable: change `availability_domains[0]` to `[1]` or `[2]` in `main.tf`.
* Site not loading after 10 min: SSH to a VM and run `sudo tail -50 /var/log/cloud-init-output.log`.
* Paste any Terraform error to me.
