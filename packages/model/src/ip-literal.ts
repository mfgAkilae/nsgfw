import ipaddr from "ipaddr.js";

// ipaddr.js treats ::192.0.2.1 as shorthand for ::ffff:192.0.2.1.
// An explicit leading zero preserves the original 128 bits in both hosts and CIDRs.
function literal(value: string) {
  return /^::\d+\./.test(value) ? "0" + value : value;
}

export function parseAddress(value: string) {
  return ipaddr.parse(literal(value));
}

export function parseCidr(value: string) {
  return ipaddr.parseCIDR(literal(value));
}

export function networkAddress(prefix: string) {
  const family = prefix.includes(":") ? ipaddr.IPv6 : ipaddr.IPv4;
  return family.networkAddressFromCIDR(literal(prefix));
}

// Works for validated host literals and network prefixes, including dotted IPv6.
export function sameIpFamily(left: string, right: string) {
  return left.includes(":") === right.includes(":");
}
