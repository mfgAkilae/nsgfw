import { sql, type RawBuilder } from "kysely";

const computePath = "/providers/microsoft.compute/virtualmachinescalesets/";

/** Whether a resource is the interface of a uniform scale set or an AKS node
 * pool. It belongs to its compute resource, so the tool never writes it and
 * counts none of its memberships as Deployed (ADR 0006). Interfaces of
 * Flexible scale sets are ordinary network interfaces. */
export const scaleSetNic = (id: string) =>
  id.toLowerCase().includes(computePath);

/** scaleSetNic of an SQL column. */
export const scaleSetNicRow = (id: RawBuilder<unknown>) =>
  sql<boolean>`(lower(${id}) like ${sql.lit("%" + computePath + "%")})`;
