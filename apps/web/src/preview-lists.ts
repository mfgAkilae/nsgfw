import type { AddressList } from "@nsgfw/engine";

/** The addresses of a Preview row, or undefined when the row names a list
 * the Preview does not hold. The Preview stores an address list that several
 * rows repeat once and lets the rows name it by index. */
export function previewAddresses(
  list: AddressList,
  lists: readonly (readonly string[])[] | undefined,
): readonly string[] | undefined {
  return "list" in list ? lists?.[list.list] : list;
}
