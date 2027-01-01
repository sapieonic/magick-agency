# The server's AWS credentials (SEC125–SEC126, docs/security.md §7) against a mocked AWS provider:
# nothing here talks to AWS. Pins that an existing environment keeps its static key and its
# grants; that with the VM the key is bound to the VM's addresses except for presigned GETs; that
# the instance role, when asked for, gets the same grants and the containers can reach IMDS; and
# that versioning is on by default.
#
#   cd aws/terraform && terraform init -backend=false && terraform test

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_ec2_instance_type" {
    defaults = { supported_architectures = ["x86_64"] }
  }
  mock_data "aws_subnet" {
    defaults = { vpc_id = "vpc-0123456789abcdef0" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::magick-agency-default-123456789012", id = "magick-agency-default-123456789012" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/magick-agency/x" }
  }
  mock_resource "aws_eip" {
    defaults = { public_ip = "203.0.113.7" }
  }
  mock_resource "aws_instance" {
    defaults = { private_ip = "172.31.5.9" }
  }
}

mock_provider "external" {}

variables {
  environment = "default"
  subnet_id   = "subnet-0123456789abcdef0"
  ami_id      = "ami-0123456789abcdef0"
}

# A bucket-only environment (no VM), as before: the key, unbound, with the role's grants.
run "bucket_only_keeps_the_key" {
  command = plan
  assert {
    condition     = length(aws_iam_access_key.server) == 1 && length(data.aws_iam_policy_document.server_key.statement) == 0 && length(data.aws_iam_policy_document.server_key.source_policy_documents) == 1
    error_message = "the key, unbound, carrying exactly the role's grants"
  }
  assert {
    condition     = length(aws_iam_role_policy.server_storage) == 0 && length(aws_iam_role.server_instance) == 0
    error_message = "no instance role without a VM"
  }
  assert {
    condition     = length(aws_s3_bucket_versioning.media) == 1 && aws_s3_bucket_versioning.media[0].versioning_configuration[0].status == "Enabled"
    error_message = "versioning is on by default"
  }
  # The purge's and the erasure's deletes, every version of an erased voicemail included (SEC117).
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.server_s3.statement :
      s.sid == "ObjectReadWrite" ? s.actions == toset(["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]) : (
        s.sid == "ListForNotFound" ? s.actions == toset(["s3:ListBucket", "s3:ListBucketVersions"]) : true
      )
    ]) && length([for s in data.aws_iam_policy_document.server_s3.statement : s if contains(["ObjectReadWrite", "ListForNotFound"], s.sid)]) == 2
    error_message = "the server may delete objects and their versions, and list the versions"
  }
}

# The VM with today's settings: the key unbound, as before (an apply changes no running deployment's reach).
run "vm_key_unbound_by_default" {
  command = plan
  variables {
    create_server = true
  }
  assert {
    condition     = length(data.aws_iam_policy_document.server_key.statement) == 0 && length(data.aws_iam_policy_document.server_key.source_policy_documents) == 1
    error_message = "unbound unless asked"
  }
}

# Bound: the key works from the VM's addresses, and presigned GETs from anywhere.
run "vm_binds_the_key" {
  command = apply
  variables {
    create_server             = true
    bind_access_key_to_server = true
  }
  assert {
    condition = toset([for s in data.aws_iam_policy_document.server_key.statement : s.sid]) == toset([
      "ObjectReadWriteFromServerIp", "ObjectReadWriteFromServerVpcIp",
      "ListForNotFoundFromServerIp", "ListForNotFoundFromServerVpcIp", "PresignedDownloads",
    ])
    error_message = "bound statements"
  }
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.server_key.statement :
      s.sid == "PresignedDownloads" ? (
        s.actions == toset(["s3:GetObject"]) && one(s.condition).variable == "s3:authType" && one(s.condition).values == tolist(["REST-QUERY-STRING"])
        ) : (
        one(s.condition).test == "IpAddress" && one(s.condition).values == tolist([endswith(s.sid, "VpcIp") ? "172.31.5.9/32" : "203.0.113.7/32"])
        && one(s.condition).variable == (endswith(s.sid, "VpcIp") ? "aws:VpcSourceIp" : "aws:SourceIp")
      )
    ])
    error_message = "each grant bound to the Elastic IP or the private IP; presigned GETs only by auth type"
  }
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.server_key.statement :
      startswith(s.sid, "ObjectReadWrite") ? s.actions == toset(["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]) : (
        startswith(s.sid, "ListForNotFound") ? s.actions == toset(["s3:ListBucket", "s3:ListBucketVersions"]) : true
      )
    ])
    error_message = "the bound key deletes and lists versions as the role does (SEC117)"
  }
  assert {
    condition     = length(data.aws_iam_policy_document.server_key.source_policy_documents) == 0
    error_message = "the unbound grants are not merged in"
  }
  # Session Manager's role, as before: no storage grants, IMDS out of the containers' reach.
  assert {
    condition     = length(aws_iam_role.server_instance) == 1 && length(aws_iam_role_policy.server_storage) == 0
    error_message = "the role holds Session Manager only"
  }
  assert {
    condition     = aws_instance.server[0].metadata_options[0].http_put_response_hop_limit == 1 && aws_instance.server[0].metadata_options[0].http_tokens == "required"
    error_message = "IMDSv2, hop limit 1"
  }
}

run "vm_with_reports_binds_the_send" {
  command = plan
  variables {
    create_server             = true
    enable_reports            = true
    bind_access_key_to_server = true
  }
  override_data {
    target = data.external.report_renderer_zip
    values = { result = { sha256_base64 = "cmVuZGVyZXIgYnVpbGQ=" } }
  }
  override_data {
    target = data.external.chromium_layer
    values = { result = { sha256_base64 = "bvq9HBUxGWZ5qFM92Vl/B6Nz96e9bhqer4JGsKkHEBA=" } }
  }
  assert {
    condition     = length([for s in data.aws_iam_policy_document.server_key.statement : s if s.actions == toset(["sqs:SendMessage"])]) == 2
    error_message = "the report-jobs send is bound too"
  }
}

# Step one of the move: the role gets the same grants, the server's container can reach IMDS.
run "instance_role" {
  command = apply
  variables {
    create_server                    = true
    enable_ssm                       = false
    server_storage_via_instance_role = true
  }
  assert {
    condition     = length(aws_iam_role.server_instance) == 1 && length(aws_iam_instance_profile.server) == 1 && aws_instance.server[0].iam_instance_profile == aws_iam_instance_profile.server[0].name
    error_message = "the VM has a role even without Session Manager"
  }
  assert {
    condition     = length(aws_iam_role_policy_attachment.server_ssm) == 0
    error_message = "no Session Manager unless asked"
  }
  assert {
    condition     = aws_iam_role_policy.server_storage[0].policy == data.aws_iam_policy_document.server_s3.json
    error_message = "the role carries the server's grants"
  }
  assert {
    condition     = aws_instance.server[0].metadata_options[0].http_put_response_hop_limit == 2 && aws_instance.server[0].metadata_options[0].http_tokens == "required"
    error_message = "IMDSv2, hop limit 2 for the server's container"
  }
  assert {
    condition     = length(aws_iam_access_key.server) == 1
    error_message = "the key stays until create_access_key is turned off (step two)"
  }
}

# Step two: the key is gone, and nothing is bound to it.
run "key_dropped" {
  command = apply
  variables {
    create_server                    = true
    server_storage_via_instance_role = true
    create_access_key                = false
  }
  assert {
    condition     = length(aws_iam_access_key.server) == 0 && output.server_access_key_id == null && !strcontains(output.server_env, "AWS_ACCESS_KEY_ID")
    error_message = "no key, and no key in the outputs"
  }
  assert {
    condition     = length(data.aws_iam_policy_document.server_key.statement) == 0
    error_message = "no bound statements without a key"
  }
}

# The credential master key in KMS (SEC128): off by default; on, granted to the identity the
# server uses, only with the server's encryption context, the static key's grant bound too.
run "credential_kms_key_off_by_default" {
  command = plan
  assert {
    condition     = length(aws_kms_key.credentials) == 0 && output.credential_kms_key_arn == null
    error_message = "no KMS key unless asked"
  }
}

run "credential_kms_key" {
  command = plan
  variables {
    create_server                    = true
    server_storage_via_instance_role = true
    enable_credential_kms_key        = true
    bind_access_key_to_server        = true
  }
  assert {
    condition     = aws_kms_key.credentials[0].enable_key_rotation && aws_kms_key.credentials[0].key_usage == "ENCRYPT_DECRYPT"
    error_message = "a rotating symmetric key"
  }
  assert {
    condition = toset([for s in data.aws_iam_policy_document.credential_kms[0].statement : s.sid]) == toset([
      "AccountAdministers", "ServerWrapsDataKeysInstanceRole",
      "ServerWrapsDataKeysAccessKeyUserFromServerIp", "ServerWrapsDataKeysAccessKeyUserFromServerVpcIp",
    ])
    error_message = "the account, the role, and the static key from the VM's addresses only"
  }
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.credential_kms[0].statement :
      s.sid == "AccountAdministers" || (
        s.actions == toset(["kms:Encrypt", "kms:Decrypt"])
        && contains([for c in s.condition : "${c.test} ${c.variable} ${join(",", c.values)}"], "ForAllValues:StringEquals kms:EncryptionContextKeys magick-agency:aad")
        && contains([for c in s.condition : "${c.test} ${c.variable} ${join(",", c.values)}"], "Null kms:EncryptionContextKeys false")
      )
    ])
    error_message = "the server may only wrap and unwrap, and only with its encryption context"
  }
}

# The SIP edge's recordings (docs/gossip.md GS11): nothing unless asked for; then our part of its bucket
# alone, to read and delete, on the role's document and, bound, on the key's.
run "no_recordings_grant_by_default" {
  command = plan
  assert {
    condition     = length([for s in data.aws_iam_policy_document.server_s3.statement : s if s.sid == "GossipRecordings"]) == 0
    error_message = "no grant on the edge's bucket unless asked for"
  }
}

run "recordings_are_read_and_deleted_in_our_part_only" {
  command = apply
  variables {
    create_server             = true
    bind_access_key_to_server = true
    gossip_recordings         = { bucket = "edge-recordings", prefix = "agency/" }
  }
  assert {
    condition = alltrue([
      for s in concat(
        [for s in data.aws_iam_policy_document.server_s3.statement : s if s.sid == "GossipRecordings"],
        [for s in data.aws_iam_policy_document.server_key.statement : s if startswith(s.sid, "GossipRecordings")],
      ) :
      s.actions == toset(["s3:GetObject", "s3:DeleteObject"]) && s.resources == toset(["arn:aws:s3:::edge-recordings/agency/*"])
    ]) && length([for s in data.aws_iam_policy_document.server_s3.statement : s if s.sid == "GossipRecordings"]) == 1
    error_message = "read and delete, in our prefix only"
  }
  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.server_key.statement :
      startswith(s.sid, "GossipRecordings") ? one(s.condition).test == "IpAddress" : true
    ]) && length([for s in data.aws_iam_policy_document.server_key.statement : s if startswith(s.sid, "GossipRecordings")]) == 2
    error_message = "bound to the VM's addresses"
  }
}

run "a_recordings_prefix_may_not_be_the_whole_bucket" {
  command = plan
  variables {
    gossip_recordings = { bucket = "edge-recordings", prefix = "" }
  }
  expect_failures = [var.gossip_recordings]
}
