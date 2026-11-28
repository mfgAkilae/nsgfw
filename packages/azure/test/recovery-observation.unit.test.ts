import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { recoveryObservation } from "../src/recovery-observation.js";

it("requests a single tenant-wide NSG/ASG aggregate and checks scope witnesses before accepting zero", async () => {
  const oid = randomUUID(),
    tid = randomUUID(),
    instance = randomUUID(),
    sub = randomUUID();
  const getToken = () =>
    Promise.resolve({
      token:
        "header." +
        Buffer.from(JSON.stringify({ oid, tid })).toString("base64url") +
        ".signature",
      expiresOnTimestamp: Date.now() + 60000,
    });
  const result = {
    resultTruncated: "false",
    count: 2,
    totalRecords: 2,
    data: [
      { highest: 37, invalid: 0, witnesses: [] },
      { highest: 0, invalid: 0, witnesses: [sub] },
    ],
  };
  const read = vi
    .fn<(url: URL, query?: object) => Promise<Record<string, unknown>>>()
    .mockResolvedValue(result);
  const observe = recoveryObservation({ getToken }, read, tid);
  expect(await observe(instance, [sub])).toEqual({
    objectId: oid,
    highest: 37,
  });
  expect(read).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(read.mock.calls[0]?.[1])).toContain(instance);
  expect(JSON.stringify(read.mock.calls[0]?.[1])).toContain(
    "applicationsecuritygroups",
  );
  await expect(observe(instance, [randomUUID()])).rejects.toThrow();
  for (const incomplete of [
    { resultTruncated: true },
    { data: [] },
    { data: [{ highest: null, invalid: 1, witnesses: [] }, result.data[1]] },
  ]) {
    read.mockResolvedValueOnce({ ...result, ...incomplete });
    await expect(observe(instance, [sub])).rejects.toThrow();
  }
});
