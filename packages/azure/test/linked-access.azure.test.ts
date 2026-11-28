import { ClientAssertionCredential } from "@azure/identity";
import {
  NetworkManagementClient,
  type NetworkInterface,
  type Subnet,
} from "@azure/arm-network";
import { beforeAll, describe, expect, it } from "vitest";
import { subscriptionId } from "@nsgfw/model/environments";
import {
  azureEnvironmentAccess,
  checkScope,
} from "../src/environment-access.js";
import { azureRead } from "../src/read.js";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing nightly fixture setting " + name);
  return value;
}

function subnetLinks(subnet: Subnet) {
  return {
    routeTable: subnet.routeTable?.id,
    natGateway: subnet.natGateway?.id,
    serviceEndpoints: (subnet.serviceEndpoints ?? [])
      .map((s) => s.service)
      .sort(),
    policies: (subnet.serviceEndpointPolicies ?? []).map((p) => p.id).sort(),
  };
}

function nicLinks(nic: NetworkInterface) {
  return {
    nsg: nic.networkSecurityGroup?.id,
    configurations: (nic.ipConfigurations ?? []).map((c) => ({
      name: c.name,
      subnet: c.subnet?.id,
      publicIp: c.publicIPAddress?.id,
      pools: (c.loadBalancerBackendAddressPools ?? []).map((p) => p.id).sort(),
    })),
  };
}

// Only the dedicated nightly project enables these writes to marked fixture resources.
describe.skipIf(process.env.NSGFW_AZURE_LINKED_ACCESS !== "1")(
  "environment-access linked resources",
  () => {
    let client: NetworkManagementClient,
      group: string,
      outside: string,
      root: string;
    const marker = "nsgfw-nightly-fixture";
    const vnet = "linked-vnet",
      subnet = "linked-subnet",
      nic = "linked-nic";

    beforeAll(async () => {
      const sub = subscriptionId.parse(required("NSGFW_TEST_SUBSCRIPTION_ID"));
      const tenant = subscriptionId.parse(required("AZURE_TENANT_ID"));
      const expectedClient = subscriptionId.parse(
        required("NSGFW_TEST_TOOL_CLIENT_ID"),
      );
      group = required("NSGFW_LINKED_TEST_GROUP");
      if (!/^nsgfw-nightly-[a-z0-9-]{1,50}$/.test(group))
        throw new Error("Unexpected nightly group");
      outside = group + "-nojoin";
      root = "/subscriptions/" + sub + "/resourceGroups/";
      const credential = new ClientAssertionCredential(
        tenant,
        expectedClient,
        async () => {
          const url = new URL(required("ACTIONS_ID_TOKEN_REQUEST_URL"));
          if (url.protocol !== "https:")
            throw new Error("GitHub OIDC requires HTTPS");
          url.searchParams.set("audience", "api://AzureADTokenExchange");
          const response = await fetch(url, {
            headers: {
              Authorization:
                "Bearer " + required("ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
            },
            redirect: "error",
            signal: AbortSignal.timeout(15000),
          });
          if (!response.ok) throw new Error("GitHub OIDC token request failed");
          const body = (await response.json()) as { value?: unknown };
          if (typeof body.value !== "string" || !body.value)
            throw new Error("Missing GitHub OIDC assertion");
          return body.value;
        },
      );
      client = new NetworkManagementClient(credential, sub);
      const reader = azureEnvironmentAccess(
        tenant,
        azureRead(credential, {
          run: async (_scope, send) => (await send()).value,
        }),
      );
      const granted = await checkScope(reader, root + group, [
        "Reader",
        "Writer",
        "ASG Writer",
      ]);
      for (const report of granted) {
        expect(report.missing, report.role).toEqual([]);
        expect(report.unverified, report.role).toEqual([]);
      }
      const [writer, asg] = await checkScope(reader, root + outside, [
        "Writer",
        "ASG Writer",
      ]);
      expect(writer?.missing).toContain(
        "Microsoft.Network/networkSecurityGroups/join/action",
      );
      expect(asg?.missing).toContain(
        "Microsoft.Network/applicationSecurityGroups/joinIpConfiguration/action",
      );
      const network = await client.virtualNetworks.get(group, vnet);
      const iface = await client.networkInterfaces.get(group, nic);
      expect(network.tags?.[marker]).toBe("linked-access");
      expect(iface.tags?.[marker]).toBe("linked-access");
      for (const rg of [group, outside]) {
        const [nsg, candidateAsg] = await Promise.all([
          client.networkSecurityGroups.get(rg, "linked-candidate"),
          client.applicationSecurityGroups.get(rg, "linked-candidate"),
        ]);
        expect(nsg.tags?.[marker]).toBe("linked-access");
        expect(candidateAsg.tags?.[marker]).toBe("linked-access");
      }
    }, 120000);

    it("swaps the subnet NSG with existing linked resources and preserves the working association when join is missing", async () => {
      const get = () => client.subnets.get(group, vnet, subnet);
      const initial = await get();
      const original = initial.networkSecurityGroup?.id;
      const links = subnetLinks(initial);
      expect(original?.toLowerCase()).toBe(
        (
          root +
          group +
          "/providers/Microsoft.Network/networkSecurityGroups/linked-original"
        ).toLowerCase(),
      );
      expect(links.routeTable).toBeTruthy();
      expect(links.natGateway).toBeTruthy();
      expect(links.serviceEndpoints.length).toBeGreaterThan(0);
      const id = (rg: string) =>
        root +
        rg +
        "/providers/Microsoft.Network/networkSecurityGroups/linked-candidate";
      const put = async (target: string) =>
        client.subnets.createOrUpdate(group, vnet, subnet, {
          ...(await get()),
          networkSecurityGroup: { id: target },
        });
      if (!original) throw new Error("Missing original association");
      try {
        await put(id(group));
        expect((await get()).networkSecurityGroup?.id?.toLowerCase()).toBe(
          id(group).toLowerCase(),
        );
        expect(subnetLinks(await get())).toEqual(links);
        await expect(put(id(outside))).rejects.toMatchObject({
          statusCode: 403,
          code: "LinkedAuthorizationFailed",
        });
        expect((await get()).networkSecurityGroup?.id?.toLowerCase()).toBe(
          id(group).toLowerCase(),
        );
      } finally {
        const current = (await get()).networkSecurityGroup?.id?.toLowerCase();
        if (
          [id(group).toLowerCase(), id(outside).toLowerCase()].some(
            (candidate) => candidate === current,
          )
        )
          await put(original);
      }
      const restored = await get();
      expect(restored.networkSecurityGroup?.id?.toLowerCase()).toBe(
        original.toLowerCase(),
      );
      expect(subnetLinks(restored)).toEqual(links);
    }, 600000);

    it("changes NIC membership with its NSG, public IP and backend pool attached", async () => {
      const get = () => client.networkInterfaces.get(group, nic);
      const initial = await get();
      const links = nicLinks(initial);
      expect(links.nsg).toBeTruthy();
      expect(links.configurations.some((c) => c.publicIp)).toBe(true);
      expect(links.configurations.some((c) => c.pools.length)).toBe(true);
      const members = (iface: NetworkInterface) =>
        (iface.ipConfigurations ?? []).map((c) =>
          (c.applicationSecurityGroups ?? []).map((g) => g.id?.toLowerCase()),
        );
      const empty = members(initial);
      expect(empty.length).toBeGreaterThan(0);
      expect(empty.every((ids) => ids.length === 0)).toBe(true);
      const id = (rg: string) =>
        root +
        rg +
        "/providers/Microsoft.Network/applicationSecurityGroups/linked-candidate";
      const candidates = new Set([
        id(group).toLowerCase(),
        id(outside).toLowerCase(),
      ]);
      const put = async (target: string | null) => {
        const current = await get();
        return client.networkInterfaces.createOrUpdate(group, nic, {
          ...current,
          ipConfigurations: (current.ipConfigurations ?? []).map((c) => ({
            ...c,
            applicationSecurityGroups: [
              ...(c.applicationSecurityGroups ?? []).filter(
                (ref) => !candidates.has(ref.id?.toLowerCase() ?? ""),
              ),
              ...(target ? [{ id: target }] : []),
            ],
          })),
        });
      };
      try {
        await put(id(group));
        const expected = empty.map(() => [id(group).toLowerCase()]);
        expect(members(await get())).toEqual(expected);
        expect(nicLinks(await get())).toEqual(links);
        await expect(put(id(outside))).rejects.toMatchObject({
          statusCode: 403,
          code: "LinkedAuthorizationFailed",
        });
        expect(members(await get())).toEqual(expected);
      } finally {
        if (
          members(await get())
            .flat()
            .some((member) => member && candidates.has(member))
        )
          await put(null);
      }
      const restored = await get();
      expect(members(restored)).toEqual(empty);
      expect(nicLinks(restored)).toEqual(links);
    }, 600000);
  },
);
