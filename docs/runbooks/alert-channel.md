# Alert channel

An Instance admin chooses the outbound destination in **Admin → Alert channel**. Save the setting, select **Send test alert**, then check **Recent deliveries**. The worker checks the queue at startup and every minute. A sent delivery means the transport accepted the message.

## Webhook

Store the HTTPS callback URL in the Instance Key Vault. Enter the secret name in the Console. The installation module supplies the vault name to the worker. With Compose, set `NSGFW_KEY_VAULT_NAME`. The Tool identity needs permission to read the secret. The worker caches the value in memory for up to 30 minutes and evicts it after a delivery error.

Choose **JSON** for an integration that reads `id`, `kind`, `subject`, `detail` and `title`. Choose **Teams Workflows** for the “When a Teams webhook request is received” trigger with an anonymous signed callback. The message carries an Adaptive Card in `attachments`. Assign a co-owner so that the workflow continues when its original owner leaves.

## E-mail

Set the recipient address in the Console. For Azure installations, set the Terraform input `alert_mail.sender` and the optional SMTP fields below. With Compose, set the corresponding environment variables for the worker.

| Terraform field | Worker setting | Use |
| --- | --- | --- |
| `sender` | `NSGFW_MAIL_SENDER` | Sender mailbox for Graph or SMTP |
| `smtp_host` | `NSGFW_SMTP_HOST` | SMTP relay hostname. An empty value selects Graph. |
| `smtp_port` | `NSGFW_SMTP_PORT` | Defaults to 587 with mandatory STARTTLS. Port 465 uses implicit TLS. |
| `smtp_user` | `NSGFW_SMTP_USER` | Login for an authenticated relay |
| `smtp_password_secret` | `NSGFW_SMTP_PASSWORD_SECRET` | Key Vault secret name for the SMTP password |

For Graph, the operator scopes the application's `Application Mail.Send` role to the sender mailbox using Exchange Online RBAC for Applications. The worker uses the configured Entra application identity. For SMTP, configure the login and password secret together or use a trusted relay that accepts the sender without authentication. [Microsoft Graph sendMail](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0) · [SMTP transport](https://nodemailer.com/smtp)

## Events and retries

| Event | Personal Inbox |
| --- | --- |
| Failed Deployment | Committer, Change set owner and admins with access to that Deployment |
| New Drift | Admins and approvers of the affected Zones, including inherited Roles |
| Waiting Change set | The existing personal Inbox applies the current Approval requirements, authorship, participation and tool-proposal rules |
| Rule expiry notice | The current Rule owner (user or group) and the editors of the Rule's current destination Zones for advance notices. Held notices go to Instance admins. When the expiry worker holds the Rule before it prepares a Change set (Tool path or missing translation), the current owner gets the held notice too. A held notice for a Policy denial shows while the tool's Submit stays blocked. Only people who can read the Rule see the notice. |

Each event goes once into the outbound queue for the configured Instance destination. A Drift whose differences change at the same checkpoint is a new detection. Reconfirming the same Drift or adding an expiry notice for another recipient does not create another delivery. A Change set is announced once per Submission. A rebase alone does not announce it again. A new Submission does, including the tool's resubmission after a repeated Policy check. A proven closing Adopt that the tool commits on its own is not announced. The Inbox works with the outbound channel disabled. The worker cancels pending messages for an obsolete destination or a Change set that has left review. Saving another channel waits up to 2 seconds for a delivery in progress. If that delivery is still running, the save fails with HTTP 409 (`alertDeliveryRunning`) and the console asks the admin to try again. Sign-ins and other settings do not wait for a delivery.

Delivery pauses while the Recovery check is pending or the Instance is in Recovery. The worker retries failed attempts with backoff up to one hour. If the receiver accepts a message and the worker stops before PostgreSQL records the acknowledgement, the next attempt uses the same event ID. JSON and Teams use the `Idempotency-Key` header, Graph includes `x-nsgfw-event-id`, and SMTP uses a stable `Message-ID`. A receiver can use these values to deduplicate.
