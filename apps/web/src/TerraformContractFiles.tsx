import { useQuery } from "@tanstack/react-query";
import { useIntl } from "react-intl";
import { terraformContractFileSchema } from "@nsgfw/model/deployments";
import { useText } from "./messages.js";
import { request, shownData } from "./session.js";

/** Data contract files of a Terraform Environment, for its readers. */
export function TerraformContractFiles({
  environmentId,
}: {
  environmentId: string;
}) {
  const t = useText(),
    intl = useIntl();
  const files = useQuery({
    queryKey: ["terraform-contract", environmentId],
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const res = await request(
        `/api/environments/${encodeURIComponent(environmentId)}/terraform-contract`,
        { signal },
      );
      return terraformContractFileSchema.array().parse(await res.json());
    },
  });
  const shown = shownData(files);
  const time = (value: string | null) =>
    value ? (
      <time dateTime={value}>
        {intl.formatDate(new Date(value), {
          dateStyle: "medium",
          timeStyle: "short",
        })}
      </time>
    ) : (
      "—"
    );
  return (
    <section aria-label={t("driftContractTitle")}>
      <h3>{t("driftContractTitle")}</h3>
      {files.isError && <p role="alert">{t("envContractFailure")}</p>}
      {!shown ? (
        !files.isError && <p role="status">{t("envContractLoading")}</p>
      ) : !shown.length ? (
        <p>{t("envContractNone")}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">{t("envContractFile")}</th>
              <th scope="col">{t("envContractRevision")}</th>
              <th scope="col">{t("envContractWritten")}</th>
              <th scope="col">{t("envContractObserved")}</th>
              <th scope="col">{t("envContractHandEdit")}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((file) => (
              <tr key={file.path}>
                <th scope="row">
                  <code>{file.path}</code>
                </th>
                <td>{file.revision ?? "—"}</td>
                <td>{time(file.writtenAt)}</td>
                <td>{time(file.observedAt)}</td>
                <td>
                  {!file.handEdit
                    ? "—"
                    : file.handEdit.missing
                      ? t("driftHandEditMissing")
                      : file.handEdit.commit
                        ? t("driftHandEdit", {
                            commit: file.handEdit.commit.slice(0, 12),
                            author: file.handEdit.author ?? "—",
                            time: file.handEdit.committedAt
                              ? intl.formatDate(
                                  new Date(file.handEdit.committedAt),
                                  { dateStyle: "medium", timeStyle: "short" },
                                )
                              : "—",
                          })
                        : t("driftHandEditUnknown")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
