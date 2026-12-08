import nodemailer, {
  type SMTPTransportOptions,
  type SendMailOptions,
} from "nodemailer";
import type { AlertMessage, DeliverAlert } from "@nsgfw/db";

const titles = {
  deploymentFailed: "Deployment failed",
  newDrift: "New Drift detected",
  waitingChangeSet: "Change set waiting for review or commit",
  expiryNotice: "Rule expiry notice",
  test: "Alert channel test",
};
const limits = { redirect: "error" as const, cache: "no-store" as const };
const unavailable = () => new Error("Alert delivery unavailable");

export function alertTransport(
  env: NodeJS.ProcessEnv,
  tokens: { vault: () => Promise<string>; graph: () => Promise<string> },
  request: (
    url: URL | string,
    options: RequestInit,
  ) => Promise<Response> = fetch,
  smtp: (config: SMTPTransportOptions) => {
    sendMail(message: SendMailOptions): Promise<unknown>;
    close(): void;
  } = nodemailer.createTransport,
): DeliverAlert {
  const secrets = new Map<string, { value: string; until: number }>();
  async function secret(name: string) {
    const cached = secrets.get(name);
    if (cached && Date.now() < cached.until) return cached.value;
    const vault = env.NSGFW_KEY_VAULT_NAME;
    if (
      !vault ||
      !/^[a-z0-9-]{3,24}$/i.test(vault) ||
      !/^[a-z0-9-]{1,127}$/i.test(name)
    )
      throw unavailable();
    const response = await request(
      `https://${vault}.vault.azure.net/secrets/${name}?api-version=2025-07-01`,
      {
        ...limits,
        signal: AbortSignal.timeout(10000),
        headers: { Authorization: "Bearer " + (await tokens.vault()) },
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    const data = (await response.json()) as { value?: unknown };
    if (typeof data.value !== "string" || !data.value) throw unavailable();
    for (const [key, record] of secrets)
      if (record.until <= Date.now()) secrets.delete(key);
    secrets.set(name, { value: data.value, until: Date.now() + 1800000 });
    return data.value;
  }
  async function post(
    url: URL | string,
    body: unknown,
    headers: Record<string, string>,
  ) {
    const response = await request(url, {
      ...limits,
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    await response.body?.cancel();
    if (!response.ok) throw unavailable();
  }
  return async (channel, event: AlertMessage) => {
    let secretName: string | undefined;
    try {
      const title = titles[event.kind];
      const text = [title, event.subject, event.detail]
        .filter(Boolean)
        .join("\n");
      if (channel.kind === "webhook") {
        secretName = channel.secretName;
        const url = new URL(await secret(secretName));
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.hash
        )
          throw unavailable();
        const body =
          channel.format === "json"
            ? { ...event, title }
            : {
                type: "message",
                attachments: [
                  {
                    contentType: "application/vnd.microsoft.card.adaptive",
                    contentUrl: null,
                    content: {
                      type: "AdaptiveCard",
                      version: "1.2",
                      body: [
                        {
                          type: "TextBlock",
                          text: title,
                          weight: "Bolder",
                          wrap: true,
                        },
                        {
                          type: "TextBlock",
                          // Teams renders TextBlock text as Markdown, and a
                          // subject can be an Editor's Rule ID.
                          text: [event.subject, event.detail]
                            .filter(Boolean)
                            .join(" · ")
                            .replace(/[\\`*_[\]()<>]/g, "\\$&"),
                          wrap: true,
                        },
                      ],
                    },
                  },
                ],
              };
        await post(url, body, { "Idempotency-Key": event.id });
        return;
      }
      const sender = env.NSGFW_MAIL_SENDER;
      if (!sender || !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(sender))
        throw unavailable();
      if (env.NSGFW_SMTP_HOST) {
        const port = Number(env.NSGFW_SMTP_PORT || 587);
        if (!Number.isInteger(port) || port < 1 || port > 65535)
          throw unavailable();
        const user = env.NSGFW_SMTP_USER;
        secretName = env.NSGFW_SMTP_PASSWORD_SECRET;
        if (Boolean(user) !== Boolean(secretName)) throw unavailable();
        const mail = smtp({
          host: env.NSGFW_SMTP_HOST,
          port,
          secure: port === 465,
          requireTLS: true,
          connectionTimeout: 10000,
          greetingTimeout: 10000,
          socketTimeout: 10000,
          ...(user &&
            secretName && { auth: { user, pass: await secret(secretName) } }),
        });
        try {
          await mail.sendMail({
            from: sender,
            to: channel.address,
            subject: title,
            text,
            messageId: "<" + event.id + "@nsgfw>",
            disableFileAccess: true,
            disableUrlAccess: true,
          });
        } finally {
          mail.close();
        }
      } else {
        await post(
          "https://graph.microsoft.com/v1.0/users/" +
            encodeURIComponent(sender) +
            "/sendMail",
          {
            message: {
              subject: title,
              body: { contentType: "Text", content: text },
              toRecipients: [{ emailAddress: { address: channel.address } }],
              internetMessageHeaders: [
                { name: "x-nsgfw-event-id", value: event.id },
              ],
            },
          },
          { Authorization: "Bearer " + (await tokens.graph()) },
        );
      }
    } catch {
      if (secretName) secrets.delete(secretName);
      throw unavailable();
    }
  };
}
