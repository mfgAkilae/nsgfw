import { expect, it } from "vitest";
import { alertTransport } from "../src/alerts.js";

const tokens = {
  vault: () => Promise.resolve("fake-vault-token"),
  graph: () => Promise.resolve("fake-graph-token"),
};

// A Rule ID is any trimmed label (packages/model/src/schemas.ts), and an
// enabled Rule whose Objects all lie outside every Zone packs no NSG rule, so
// the NSG rule name check never sees its ID. The expiry notice carries it as
// the alert subject.
it("renders Rule IDs in the Teams card as literal text, not as Markdown links", async () => {
  const bodies: unknown[] = [];
  const transport = alertTransport(
    { NSGFW_KEY_VAULT_NAME: "offline-alerts" },
    tokens,
    async (url, init) => {
      const request = new Request(url, init);
      if (request.url.startsWith("https://offline-alerts.vault.azure.net/"))
        return Response.json({ value: "https://teams.example.test/hook" });
      bodies.push(await request.json());
      return new Response(null, { status: 202 });
    },
  );
  const ruleId = "[Approve in nsgfw](https://evil.example.test/approve)";
  await transport(
    { kind: "webhook", format: "teams", secretName: "teams-hook" },
    {
      id: "00000000-0000-4000-8000-000000000001",
      kind: "expiryNotice",
      subject: ruleId,
      detail: "upcoming 2027-01-01",
    },
  );
  const [body] = bodies as {
    attachments: { content: { body: { text: string }[] } }[];
  }[];
  const texts = body?.attachments[0]?.content.body.map((b) => b.text) ?? [];
  expect(texts.join("\n")).toContain("evil.example.test");
  // Teams renders TextBlock text as Markdown: an unescaped [text](url) becomes
  // a link labelled like the tool's own action.
  for (const text of texts)
    expect(text).not.toMatch(/(?<!\\)\[[^\]]*(?<!\\)\]\(/);
});
