import { useIntl } from "react-intl";

export function ImportNote({
  note,
}: {
  note: { severity: string; code: string; origin?: { name: string } };
}) {
  const intl = useIntl();
  return (
    <details>
      <summary>
        {note.origin && <strong>{note.origin.name} · </strong>}
        {intl.formatMessage({ id: "severity_" + note.severity })} ·{" "}
        {intl.formatMessage({
          id: "note_" + note.code,
          defaultMessage: note.code,
        })}
      </summary>
      <pre>{JSON.stringify(note, null, 2)}</pre>
    </details>
  );
}
