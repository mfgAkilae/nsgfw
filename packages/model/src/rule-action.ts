export type TableAction = { ids: string[] } & (
  | { verb: "clone" | "enable" | "disable" | "delete" }
  | { verb: "move"; target: string; side: "before" | "after" }
);
