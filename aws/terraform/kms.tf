# The master key for tenants' carrier credentials and MagickVoice keys, in KMS (SEC128,
# docs/security.md §7). Off unless enable_credential_kms_key: the server's default is still the
# env keyring (TELEPHONY_CREDENTIAL_KEYS). With it, set the server's TELEPHONY_CREDENTIAL_KMS_KEY_ID
# to the `credential_kms_key_arn` output and follow docs/operations.md "Moving the credential key
# to KMS"; the key never leaves KMS, and every unwrap is a call CloudTrail records.
#
# The key policy is the whole grant: the account (so IAM administrators can manage the key and
# no apply can lock it out), and Encrypt/Decrypt for whichever identity the server uses: the
# instance role (server_storage_via_instance_role) and the static key's user (create_access_key;
# bound to the VM's addresses like its other grants, SEC126). Each use must carry the server's
# encryption context, so the key wraps nothing else.

data "aws_partition" "current" {}

locals {
  credential_kms_context_key = "magick-agency:aad"
  credential_kms_principals = merge(
    var.create_server && var.server_storage_via_instance_role ? { InstanceRole = { arn = aws_iam_role.server_instance[0].arn, origins = { Anywhere = null } } } : {},
    var.create_access_key ? { AccessKeyUser = { arn = aws_iam_user.server.arn, origins = local.bind_access_key_to_server ? local.server_key_origins : { Anywhere = null } } } : {},
  )
  credential_kms_grants = merge([
    for who, p in local.credential_kms_principals : {
      for where, origin in p.origins : "${who}${where == "Anywhere" ? "" : where}" => { arn = p.arn, origin = origin }
    }
  ]...)
}

data "aws_iam_policy_document" "credential_kms" {
  count = var.enable_credential_kms_key ? 1 : 0

  statement {
    sid       = "AccountAdministers"
    effect    = "Allow"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root"]
    }
  }

  dynamic "statement" {
    for_each = local.credential_kms_grants
    content {
      sid       = "ServerWrapsDataKeys${statement.key}"
      effect    = "Allow"
      actions   = ["kms:Encrypt", "kms:Decrypt"]
      resources = ["*"]
      principals {
        type        = "AWS"
        identifiers = [statement.value.arn]
      }
      condition {
        test     = "ForAllValues:StringEquals"
        variable = "kms:EncryptionContextKeys"
        values   = [local.credential_kms_context_key]
      }
      condition {
        test     = "Null"
        variable = "kms:EncryptionContextKeys"
        values   = ["false"]
      }
      dynamic "condition" {
        for_each = statement.value.origin == null ? [] : [statement.value.origin]
        content {
          test     = "IpAddress"
          variable = condition.value.key
          values   = [condition.value.value]
        }
      }
    }
  }
}

resource "aws_kms_key" "credentials" {
  count                   = var.enable_credential_kms_key ? 1 : 0
  description             = "${var.name_prefix}-${var.environment}: master key for tenants' carrier credentials (TELEPHONY_CREDENTIAL_KMS_KEY_ID)"
  key_usage               = "ENCRYPT_DECRYPT"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.credential_kms[0].json

  lifecycle {
    # Every sealed secret needs this key: deleting it makes them all unreadable for good.
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "credentials" {
  count         = var.enable_credential_kms_key ? 1 : 0
  name          = "alias/${var.name_prefix}-${var.environment}-credentials"
  target_key_id = aws_kms_key.credentials[0].key_id
}
