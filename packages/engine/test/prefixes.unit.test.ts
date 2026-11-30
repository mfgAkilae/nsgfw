import { expect, it } from "vitest";
import { parseAddress, parseCidr } from "@nsgfw/model";
import { addressRange } from "../src/prefixes.js";

// The parser and byte arithmetic used by addressRange before the decimal path.
function originalRange(prefix: string) {
  const [address, length] = prefix.includes("/")
    ? parseCidr(prefix)
    : [parseAddress(prefix), undefined];
  const family = address.kind();
  const bits = family === "ipv4" ? 32 : 128;
  const hostBits = BigInt(bits - (length ?? bits));
  const value = address
    .toByteArray()
    .reduce((n, byte) => (n << 8n) + BigInt(byte), 0n);
  const first = (value >> hostBits) << hostBits;
  return { family, first, last: first + (1n << hostBits) - 1n };
}

it("matches the original range at every IPv4 width and across byte boundaries", () => {
  for (let byte = 0; byte <= 255; byte++) {
    const host = [byte, 255 - byte, (byte * 37) % 256, (byte * 71) % 256].join(
      ".",
    );
    expect(addressRange(host)).toEqual(originalRange(host));
    for (let width = 0; width <= 32; width++) {
      const cidr = host + "/" + String(width);
      expect(addressRange(cidr), cidr).toEqual(originalRange(cidr));
    }
  }
});

function outcome(read: typeof addressRange, prefix: string) {
  try {
    return read(prefix);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { type: error.constructor, message: error.message };
  }
}

it("preserves parser results and errors for other spellings and malformed input", () => {
  const hosts = [
    "",
    "0.0.0.0",
    "255.255.255.255",
    "1.2.3.4",
    "10.20.30.040",
    "010.0.0.1",
    "00.00.00.00",
    "08.1.2.3",
    "0xff.0.0.1",
    "0xc0000201",
    "127.1",
    "192.0.513",
    "3232235777",
    "4294967296",
    "256.2.3.4",
    "1..3.4",
    "1.2.3.4.",
    "+1.2.3.4",
    "１.2.3.4",
    "::",
    "::1",
    "::192.0.2.1",
    "::ffff:192.0.2.1",
    "2001:db8::abcd",
    "fe80::1%eth0",
    " 1.2.3.4",
    "1.2.3.4 ",
    "1.2.3.4\n",
    "1.2.3.4\u0000",
  ];
  const suffixes = [
    "",
    "/0",
    "/00",
    "/08",
    "/24",
    "/031",
    "/31",
    "/32",
    "/33",
    "/96",
    "/128",
    "/129",
    "/",
    "//",
    "/2/4",
    "/-1",
    "/+1",
    "/ 1",
    "/2.0",
    "/24 ",
    "/24\n",
    "/24\r",
    "/24\r\n",
    "/24\u2028",
    "/24\u2029",
    "/2\u00004",
  ];
  for (const host of hosts) {
    for (const suffix of suffixes) {
      const prefix = host + suffix;
      expect(outcome(addressRange, prefix), JSON.stringify(prefix)).toEqual(
        outcome(originalRange, prefix),
      );
    }
  }
});
