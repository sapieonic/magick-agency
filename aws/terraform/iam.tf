# The server's identity for S3 and SQS (SEC125–SEC126, docs/security.md §7). Two ways, the same
# grants (`server_s3` below):
#
# - An IAM user with a long-lived access key (create_access_key, on by default: what every
#   deployment used before). The server reads it from AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY.
#   With the VM in this module and bind_access_key_to_server (off by default), the key works only
#   from the VM's addresses, except for presigned GETs, which browsers fetch.
# - The VM's instance role (server_storage_via_instance_role): short-lived credentials from IMDSv2,
#   used when the server has no static key (apps/server/src/storage/s3.ts, `staticAwsCredentials`).
#
# Moving a running deployment from the key to the role is two applies (aws/README.md, "Server
# credentials"): turn the role on, drop the key from docker/.env and restart; then
# create_access_key = false, which deletes the key (and its secret in this state).

resource "aws_iam_user" "server" {
  name = "${var.name_prefix}-${var.environment}-server"
  path = "/${var.name_prefix}/"
}

# Only what the server calls: PutObject (uploadFile), GetObject (getFile,
# getFileStream, presigned GETs; it also authorises HeadObject for headFile),
# DeleteObject (deleteFile, and the batch DeleteObjects of deleteByPrefix: the retention
# purge's roster uploads and voicemails), DeleteObjectVersion and ListBucketVersions
# (deleteAllVersions: an erased voicemail goes with every version the bucket keeps,
# docs/security.md SEC117), and ListBucket, without which a missing object reads as 403
# instead of 404.
#
# Reports need no new S3 grant: the bucket-wide PutObject covers the datasets the server
# writes under report-datasets/, and GetObject covers the 5-minute presigned downloads of
# reports/ and the tick's HeadObject check for rendered files (RP13). Expiry is S3's
# lifecycle (s3.tf), not the server's deletes. With enable_reports, the server also sends the
# render jobs: sqs:SendMessage on report-jobs, and nothing else on SQS.
locals {
  # The same actions on the role, the unbound key and each bound statement.
  server_object_actions = ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]
  server_list_actions   = ["s3:ListBucket", "s3:ListBucketVersions"]

  # The recordings of calls on our SIP edge (docs/gossip.md GS11): the edge's own bucket, where the
  # server reads each file and deletes it with its call. Only our part of it, and never a write.
  gossip_recording_actions   = ["s3:GetObject", "s3:DeleteObject"]
  gossip_recording_resources = var.gossip_recordings == null ? [] : ["arn:aws:s3:::${var.gossip_recordings.bucket}/${var.gossip_recordings.prefix}*"]
}

data "aws_iam_policy_document" "server_s3" {
  statement {
    sid       = "ObjectReadWrite"
    effect    = "Allow"
    actions   = local.server_object_actions
    resources = ["${aws_s3_bucket.media.arn}/*"]
  }

  statement {
    sid       = "ListForNotFound"
    effect    = "Allow"
    actions   = local.server_list_actions
    resources = [aws_s3_bucket.media.arn]
  }

  dynamic "statement" {
    for_each = var.enable_reports ? [aws_sqs_queue.report_jobs[0].arn] : []
    content {
      sid       = "SendReportJobs"
      effect    = "Allow"
      actions   = ["sqs:SendMessage"]
      resources = [statement.value]
    }
  }

  dynamic "statement" {
    for_each = local.gossip_recording_resources
    content {
      sid       = "GossipRecordings"
      effect    = "Allow"
      actions   = local.gossip_recording_actions
      resources = [statement.value]
    }
  }
}

# ── The static key, bound to the VM (SEC126) ─────────────────────────────────────────
# With the VM in this module, each grant holds only for a request from its Elastic IP (the
# public path to S3 and SQS) or, through a VPC endpoint, its private IP. A presigned GET is the
# exception: a browser fetches it from anywhere, signed with this key, so header-signed GETs are
# bound and query-string-signed ones (`s3:authType`) are not. A leaked key can still mint its
# own presigned GETs: only the instance role (credentials that expire) closes that.
locals {
  bind_access_key_to_server = var.create_server && var.create_access_key && var.bind_access_key_to_server
  server_key_origins = local.bind_access_key_to_server ? {
    FromServerIp    = { key = "aws:SourceIp", value = "${aws_eip.server[0].public_ip}/32" }
    FromServerVpcIp = { key = "aws:VpcSourceIp", value = "${aws_instance.server[0].private_ip}/32" }
  } : {}
}

data "aws_iam_policy_document" "server_key" {
  # Unbound: exactly the role's grants.
  source_policy_documents = local.bind_access_key_to_server ? [] : [data.aws_iam_policy_document.server_s3.json]

  dynamic "statement" {
    for_each = local.server_key_origins
    content {
      sid       = "ObjectReadWrite${statement.key}"
      effect    = "Allow"
      actions   = local.server_object_actions
      resources = ["${aws_s3_bucket.media.arn}/*"]
      condition {
        test     = "IpAddress"
        variable = statement.value.key
        values   = [statement.value.value]
      }
    }
  }

  dynamic "statement" {
    for_each = local.server_key_origins
    content {
      sid       = "ListForNotFound${statement.key}"
      effect    = "Allow"
      actions   = local.server_list_actions
      resources = [aws_s3_bucket.media.arn]
      condition {
        test     = "IpAddress"
        variable = statement.value.key
        values   = [statement.value.value]
      }
    }
  }

  dynamic "statement" {
    for_each = var.enable_reports ? local.server_key_origins : {}
    content {
      sid       = "SendReportJobs${statement.key}"
      effect    = "Allow"
      actions   = ["sqs:SendMessage"]
      resources = [aws_sqs_queue.report_jobs[0].arn]
      condition {
        test     = "IpAddress"
        variable = statement.value.key
        values   = [statement.value.value]
      }
    }
  }

  # Fetched by the server itself, so bound like the rest.
  dynamic "statement" {
    for_each = var.gossip_recordings == null ? {} : local.server_key_origins
    content {
      sid       = "GossipRecordings${statement.key}"
      effect    = "Allow"
      actions   = local.gossip_recording_actions
      resources = local.gossip_recording_resources
      condition {
        test     = "IpAddress"
        variable = statement.value.key
        values   = [statement.value.value]
      }
    }
  }

  # The report downloads: presigned GETs (5 minutes) the console navigates to.
  dynamic "statement" {
    for_each = local.bind_access_key_to_server ? [1] : []
    content {
      sid       = "PresignedDownloads"
      effect    = "Allow"
      actions   = ["s3:GetObject"]
      resources = ["${aws_s3_bucket.media.arn}/*"]
      condition {
        test     = "StringEquals"
        variable = "s3:authType"
        values   = ["REST-QUERY-STRING"]
      }
    }
  }
}

resource "aws_iam_user_policy" "server_s3" {
  name   = "s3-media"
  user   = aws_iam_user.server.name
  policy = data.aws_iam_policy_document.server_key.json
}

# ── The instance role (SEC125) ───────────────────────────────────────────────────────
resource "aws_iam_role_policy" "server_storage" {
  count  = var.create_server && var.server_storage_via_instance_role ? 1 : 0
  name   = "s3-media"
  role   = aws_iam_role.server_instance[0].name
  policy = data.aws_iam_policy_document.server_s3.json
}

resource "aws_iam_access_key" "server" {
  count = var.create_access_key ? 1 : 0
  user  = aws_iam_user.server.name
}
