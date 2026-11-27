terraform {
  required_providers {
    oci = { source = "oracle/oci" }
    tls = { source = "hashicorp/tls" }
  }
}
variable "tenancy_ocid" {}
variable "region" {}
variable "user_ocid" {}
variable "alert_email" {}
variable "jwt_secret" { default = "change-me-to-a-long-random-string" }
variable "admin_password" { default = "Admin@123" }
provider "oci" { region = var.region }

locals { c = var.tenancy_ocid }
data "oci_identity_availability_domains" "ads" { compartment_id = local.c }
data "oci_objectstorage_namespace" "ns" { compartment_id = local.c }
data "oci_core_images" "ubuntu" {
  compartment_id           = local.c
  operating_system         = "Canonical Ubuntu"
  operating_system_version = "22.04"
  shape                    = "VM.Standard.E2.1.Micro"
  sort_by                  = "TIMECREATED"
  sort_order               = "DESC"
}
resource "tls_private_key" "ssh" {
  algorithm = "RSA"
  rsa_bits  = 2048
}

# ---------- Networking ----------
resource "oci_core_vcn" "vcn" {
  compartment_id = local.c
  cidr_block     = "10.0.0.0/16"
  display_name   = "cloudkart-vcn"
}
resource "oci_core_internet_gateway" "igw" {
  compartment_id = local.c
  vcn_id         = oci_core_vcn.vcn.id
  display_name   = "cloudkart-igw"
}
resource "oci_core_route_table" "rt" {
  compartment_id = local.c
  vcn_id         = oci_core_vcn.vcn.id
  route_rules {
    destination       = "0.0.0.0/0"
    network_entity_id = oci_core_internet_gateway.igw.id
  }
}
resource "oci_core_security_list" "sl" {
  compartment_id = local.c
  vcn_id         = oci_core_vcn.vcn.id
  display_name   = "cloudkart-security-list"
  egress_security_rules {
    destination = "0.0.0.0/0"
    protocol    = "all"
  }
  ingress_security_rules {
    source   = "0.0.0.0/0"
    protocol = "6"
    tcp_options {
      min = 80
      max = 80
    }
  }
  ingress_security_rules {
    source   = "0.0.0.0/0"
    protocol = "6"
    tcp_options {
      min = 22
      max = 22
    }
  }
  ingress_security_rules {   # database reachable only from inside the VCN
    source   = "10.0.0.0/16"
    protocol = "6"
    tcp_options {
      min = 5432
      max = 5432
    }
  }
}
resource "oci_core_subnet" "public" {
  compartment_id    = local.c
  vcn_id            = oci_core_vcn.vcn.id
  cidr_block        = "10.0.1.0/24"
  display_name      = "cloudkart-public-subnet"
  route_table_id    = oci_core_route_table.rt.id
  security_list_ids = [oci_core_security_list.sl.id]
}

# ---------- Object storage + access keys ----------
resource "oci_objectstorage_bucket" "images" {
  compartment_id = local.c
  namespace      = data.oci_objectstorage_namespace.ns.namespace
  name           = "cloudkart-images"
  access_type    = "NoPublicAccess"
}
resource "oci_identity_customer_secret_key" "s3" {
  display_name = "cloudkart-s3"
  user_id      = var.user_ocid
}
locals {
  s3_endpoint = "https://${data.oci_objectstorage_namespace.ns.namespace}.compat.objectstorage.${var.region}.oraclecloud.com"
  common = {
    app_tgz        = filebase64("${path.module}/app.tgz")
    jwt_secret     = var.jwt_secret
    admin_password = var.admin_password
    s3_endpoint    = local.s3_endpoint
    region         = var.region
    bucket         = oci_objectstorage_bucket.images.name
    s3_access      = oci_identity_customer_secret_key.s3.id
    s3_secret      = oci_identity_customer_secret_key.s3.key
  }
}

# ---------- Two compute VMs (web1 also hosts the database) ----------
resource "oci_core_instance" "web1" {
  compartment_id      = local.c
  availability_domain = data.oci_identity_availability_domains.ads.availability_domains[0].name
  display_name        = "cloudkart-web1"
  shape               = "VM.Standard.E2.1.Micro"
  source_details {
    source_type = "image"
    source_id   = data.oci_core_images.ubuntu.images[0].id
  }
  create_vnic_details { subnet_id = oci_core_subnet.public.id }
  metadata = {
    ssh_authorized_keys = tls_private_key.ssh.public_key_openssh
    user_data           = base64encode(templatefile("${path.module}/cloud-init.sh.tftpl", merge(local.common, { role = "db", db_host = "db" })))
  }
}
resource "oci_core_instance" "web2" {
  compartment_id      = local.c
  availability_domain = data.oci_identity_availability_domains.ads.availability_domains[0].name
  display_name        = "cloudkart-web2"
  shape               = "VM.Standard.E2.1.Micro"
  source_details {
    source_type = "image"
    source_id   = data.oci_core_images.ubuntu.images[0].id
  }
  create_vnic_details { subnet_id = oci_core_subnet.public.id }
  metadata = {
    ssh_authorized_keys = tls_private_key.ssh.public_key_openssh
    user_data           = base64encode(templatefile("${path.module}/cloud-init.sh.tftpl", merge(local.common, { role = "app", db_host = oci_core_instance.web1.private_ip })))
  }
}

# ---------- Load balancer (free flexible 10 Mbps) ----------
resource "oci_load_balancer_load_balancer" "lb" {
  compartment_id = local.c
  display_name   = "cloudkart-lb"
  shape          = "flexible"
  subnet_ids     = [oci_core_subnet.public.id]
  shape_details {
    minimum_bandwidth_in_mbps = 10
    maximum_bandwidth_in_mbps = 10
  }
}
resource "oci_load_balancer_backend_set" "web" {
  load_balancer_id = oci_load_balancer_load_balancer.lb.id
  name             = "web"
  policy           = "ROUND_ROBIN"
  health_checker {
    protocol    = "HTTP"
    port        = 80
    url_path    = "/api/health"
    return_code = 200
    interval_ms = 10000
  }
}
resource "oci_load_balancer_backend" "b1" {
  load_balancer_id = oci_load_balancer_load_balancer.lb.id
  backendset_name  = oci_load_balancer_backend_set.web.name
  ip_address       = oci_core_instance.web1.private_ip
  port             = 80
}
resource "oci_load_balancer_backend" "b2" {
  load_balancer_id = oci_load_balancer_load_balancer.lb.id
  backendset_name  = oci_load_balancer_backend_set.web.name
  ip_address       = oci_core_instance.web2.private_ip
  port             = 80
}
resource "oci_load_balancer_listener" "http" {
  load_balancer_id         = oci_load_balancer_load_balancer.lb.id
  name                     = "http"
  default_backend_set_name = oci_load_balancer_backend_set.web.name
  port                     = 80
  protocol                 = "HTTP"
}

# ---------- Monitoring alarm -> email ----------
resource "oci_ons_notification_topic" "alerts" {
  compartment_id = local.c
  name           = "cloudkart-alerts"
}
resource "oci_ons_subscription" "email" {
  compartment_id = local.c
  topic_id       = oci_ons_notification_topic.alerts.id
  protocol       = "EMAIL"
  endpoint       = var.alert_email
}
resource "oci_monitoring_alarm" "cpu" {
  compartment_id        = local.c
  metric_compartment_id = local.c
  display_name          = "cloudkart-high-cpu"
  namespace             = "oci_computeagent"
  query                 = "CpuUtilization[1m].mean() > 80"
  severity              = "CRITICAL"
  pending_duration      = "PT5M"
  destinations          = [oci_ons_notification_topic.alerts.id]
  is_enabled            = true
}

output "website_url" { value = "http://${oci_load_balancer_load_balancer.lb.ip_address_details[0].ip_address}" }
output "web1_ip" { value = oci_core_instance.web1.public_ip }
output "web2_ip" { value = oci_core_instance.web2.public_ip }
output "ssh_private_key" {
  value     = tls_private_key.ssh.private_key_pem
  sensitive = true
}
