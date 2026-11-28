import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";

export async function readSignInCertificate(path: string) {
  const pem = await readFile(path, "utf8");
  const certificate = new X509Certificate(pem);
  const privateKey = createPrivateKey(pem);
  if (!certificate.checkPrivateKey(privateKey))
    throw new Error("Sign-in certificate and key do not match.");
  return { certificate, privateKey };
}
