import type { ManagedIdentityCredential } from "@azure/identity";

export function connectionOptions(connectionString: string) {
  const clientId = process.env.DATABASE_MANAGED_IDENTITY_CLIENT_ID;
  if (!clientId) return { connectionString };
  const url = new URL(connectionString);
  if (url.protocol !== "postgresql:" || url.password || !url.username)
    throw new Error("Invalid managed identity PostgreSQL configuration.");
  let credential: ManagedIdentityCredential | undefined;
  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    database: decodeURIComponent(url.pathname.slice(1)),
    ssl: { rejectUnauthorized: true },
    password: async () => {
      const { ManagedIdentityCredential } = await import("@azure/identity");
      credential ??= new ManagedIdentityCredential({ clientId });
      return (
        await credential.getToken(
          "https://ossrdbms-aad.database.windows.net/.default",
        )
      ).token;
    },
  };
}
