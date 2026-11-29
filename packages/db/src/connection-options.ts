import { ManagedIdentityCredential } from "@azure/identity";

export function connectionOptions(connectionString: string) {
  const clientId = process.env.DATABASE_MANAGED_IDENTITY_CLIENT_ID;
  if (!clientId) return { connectionString };
  const url = new URL(connectionString);
  if (url.protocol !== "postgresql:" || url.password || !url.username)
    throw new Error("Invalid managed identity PostgreSQL configuration.");
  const credential = new ManagedIdentityCredential({ clientId });
  return {
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    database: decodeURIComponent(url.pathname.slice(1)),
    ssl: { rejectUnauthorized: true },
    password: async () =>
      (
        await credential.getToken(
          "https://ossrdbms-aad.database.windows.net/.default",
        )
      ).token,
  };
}
