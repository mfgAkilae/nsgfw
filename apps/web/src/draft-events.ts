export const draftChanged = "nsgfw:draft-changed";
export function afterDraftWrite(response: Response) {
  if (response.ok) window.dispatchEvent(new Event(draftChanged));
  return response;
}
