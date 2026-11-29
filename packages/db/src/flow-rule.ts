import { randomUUID } from "node:crypto";
import {
  addressObjectSchema,
  transportProtocol,
  type Rule,
  type RuleBase,
  type TrafficFlow,
  type Zone,
} from "@nsgfw/model";

export function flowTuple(flow: TrafficFlow) {
  const protocol = transportProtocol(flow.protocol);
  const port = flow.port;
  if (
    !protocol ||
    port === null ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535
  )
    return;
  const address = (value: string) =>
    addressObjectSchema.safeParse({
      kind: "ip",
      id: "ip",
      name: "ip",
      address: value,
    }).success;
  if (!address(flow.source) || !address(flow.destination)) return;
  if (flow.source.includes(":") !== flow.destination.includes(":")) return;
  return {
    source: { address: flow.source },
    destination: { address: flow.destination },
    protocol,
    port,
  };
}

export function ruleFromFlow(
  base: Pick<RuleBase, "addresses" | "services">,
  zone: Zone,
  flow: TrafficFlow,
  authorId: string,
) {
  const tuple = flowTuple(flow);
  if (!tuple) return;
  const addresses: RuleBase["addresses"] = [];
  const services: RuleBase["services"] = [];
  function endpoint(address: string, here: boolean) {
    const binding = here ? [zone.vnetId] : [];
    const existing = [...base.addresses, ...addresses].find(
      (o) =>
        o.kind === "ip" &&
        o.address === address &&
        JSON.stringify(o.vnetBinding ?? []) === JSON.stringify(binding),
    );
    if (existing) return existing.id;
    const value = {
      kind: "ip" as const,
      id: randomUUID(),
      name: address,
      address,
      ...(here && { vnetBinding: binding }),
    };
    addresses.push(value);
    return value.id;
  }
  const source = endpoint(flow.source, flow.sourceHere);
  const destination = endpoint(flow.destination, flow.destinationHere);
  let service = base.services.find(
    (o) =>
      o.protocol === tuple.protocol &&
      "ports" in o &&
      o.ports.from === tuple.port &&
      o.ports.to === tuple.port,
  );
  const serviceName = tuple.protocol.toUpperCase() + " " + String(tuple.port);
  if (!service) {
    service = {
      id: randomUUID(),
      kind: "service",
      name: serviceName,
      protocol: tuple.protocol,
      ports: { from: tuple.port, to: tuple.port },
    };
    services.push(service);
  }
  const rule: Rule = {
    id: randomUUID(),
    name: "Allow " + serviceName,
    enabled: true,
    action: "allow",
    source: [source],
    destination: [destination],
    service: [service.id],
    owner: { kind: "user", id: authorId },
    ticketReference: "",
    comment:
      zone.name +
      " · " +
      flow.source +
      " → " +
      flow.destination +
      " · " +
      serviceName +
      " · " +
      flow.lastSeen,
  };
  return { rule, addresses, services };
}
