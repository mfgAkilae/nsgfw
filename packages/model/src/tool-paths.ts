import { z } from "zod";

const endpoint = z
  .strictObject({
    address: z.ipv4().or(z.ipv6()),
    managedNsgId: z.string().min(1).optional(),
    asgIds: z.array(z.string().min(1)).optional(),
  })
  .transform(({ address, managedNsgId, asgIds }) => ({
    address,
    ...(managedNsgId && { managedNsgId }),
    ...(asgIds && { asgIds }),
  }));
export const toolPathsSchema = z
  .array(
    z.strictObject({
      source: endpoint,
      destination: endpoint,
      protocol: z.enum(["tcp", "udp", "icmp", "esp", "ah"]),
      port: z.int().min(0).max(65535),
    }),
  )
  .min(1);
