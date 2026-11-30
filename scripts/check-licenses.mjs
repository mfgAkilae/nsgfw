import { readFileSync } from "node:fs";

const allowed = new Set([
  "MIT",
  "(MIT OR CC0-1.0)", // type-fest ships both licenses. Use its MIT grant.
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "BlueOak-1.0.0",
  "Python-2.0",
  "Unlicense",
]);

const licenses = Object.entries(JSON.parse(readFileSync(0, "utf8")));
if (!licenses.length) throw new Error("pnpm reported no dependencies");
for (const [license, packages] of licenses) {
  // Review unfamiliar SPDX expressions before extending the allowlist.
  if (allowed.has(license)) continue;
  const rejected = packages.filter(
    (pkg) =>
      !(
        (license === "MIT-0" && pkg.name === "nodemailer") ||
        (license === "OFL-1.1" &&
          pkg.name === "@fontsource-variable/atkinson-hyperlegible-next")
      ),
  );
  if (rejected.length) {
    process.exitCode = 1;
    console.error(license, rejected.map((pkg) => pkg.name).join(", "));
  }
}
