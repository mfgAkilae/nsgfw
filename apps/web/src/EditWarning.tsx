import { useQuery } from "@tanstack/react-query";
import { useText } from "./messages.js";

export function EditWarning({
  kind,
  id,
}: {
  kind: "rule" | "object" | "zone";
  id: string;
}) {
  const t = useText();
  const status = useQuery({
    queryKey: ["edit-overlap", kind, id],
    gcTime: 0,
    refetchInterval: 5000,
    queryFn: async ({ signal }) => {
      const response = await fetch(
        "/api/change-sets/overlap?" +
          new URLSearchParams({ kind, id }).toString(),
        { signal, cache: "no-store" },
      );
      if (!response.ok) throw new Error("Edit warning unavailable");
      return response.json() as Promise<{ touched: boolean }>;
    },
  });
  return status.data?.touched ? (
    <p className="feedback" role="status">
      {t("otherSetWarning")}
    </p>
  ) : null;
}
