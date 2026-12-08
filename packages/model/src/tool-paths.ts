import { z } from "zod";
import { sameIpFamily } from "./ip-literal.js";
import { ipv6 } from "./ipv6-pattern.js";
import { networkPrefix } from "./schemas.js";

const host = z.ipv4().or(ipv6());
const endpoint = (address: z.ZodType<string>) =>
  z
    .strictObject({
      address,
      managedNsgId: z.string().trim().min(1).optional(),
      asgIds: z.array(z.string().trim().min(1)).optional(),
    })
    .transform(({ address, managedNsgId, asgIds }) => ({
      address,
      ...(managedNsgId && { managedNsgId }),
      ...(asgIds && { asgIds }),
    }));
export const toolPathSchema = z
  .strictObject({
    source: endpoint(host.or(networkPrefix)),
    destination: endpoint(host),
    protocol: z.enum(["tcp", "udp", "icmp", "esp", "ah"]),
    port: z.int().min(0).max(65535),
  })
  .refine(
    ({ source, destination }) =>
      sameIpFamily(source.address, destination.address),
    {
      path: ["destination", "address"],
      error: "Tool path endpoints must use the same IP family",
    },
  );
export type ToolPath = z.output<typeof toolPathSchema>;
export const toolPathsSchema = z.array(toolPathSchema).min(1);
export const adminToolPathsSchema = z.strictObject({
  revision: z.int().nonnegative(),
  additions: z.array(toolPathSchema),
});
