import type { Repository, RepositoryReader } from "@nsgfw/git";
import type {
  ReadWriterEvidence,
  WriterFinding,
  WriterObservation,
  WriterTarget,
} from "@nsgfw/model";
import type { openDatabase } from "@nsgfw/db";

interface Block {
  header: string[];
  body: string[][];
}

function blocks(statements: string[][]): Block[] {
  return statements.flatMap((statement) => {
    const open = statement.indexOf("{");
    if (open < 1 || (statement.includes("=") && statement.indexOf("=") < open))
      return [];
    return [
      {
        header: statement.slice(0, open),
        body: lines(statement.slice(open + 1, -1)),
      },
    ];
  });
}

function lines(tokens: string[]) {
  const statements: string[][] = [];
  let statement: string[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (token === "\n" && depth === 0) {
      if (statement.length) statements.push(statement);
      statement = [];
      continue;
    }
    if (["{", "[", "("].includes(token)) depth++;
    if (["}", "]", ")"].includes(token)) depth--;
    statement.push(token);
  }
  if (statement.length) statements.push(statement);
  return statements;
}

function literal(token: string | undefined): string | undefined {
  if (!token?.startsWith('"')) return;
  try {
    return JSON.parse(token) as string;
  } catch {
    return;
  }
}

function declarations(source: string) {
  const lexer =
    /[ \t\r]+|\n|#[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\r\n]|\\[^\r\n])*"|[\p{L}_][\p{L}\p{N}_-]*|(?!(?:<<|\/\*|"))[^\s]/uy;
  const tokens: string[] = [];
  const brackets: string[] = [];
  while (lexer.lastIndex < source.length) {
    const token = lexer.exec(source)?.[0];
    // Template strings and heredocs can contain nested quotes or apparent blocks.
    if (!token || (token.startsWith('"') && /\$\{|%\{/.test(token))) return;
    if (/^(?:[ \t\r]|#|\/\/)/.test(token)) continue;
    if (token.startsWith("/*")) continue;
    if (token === "{") brackets.push("}");
    if (token === "[") brackets.push("]");
    if (token === "(") brackets.push(")");
    if (["}", "]", ")"].includes(token) && brackets.pop() !== token) return;
    tokens.push(token);
    // HCL permits adjacent top-level blocks without a line break.
    if (token === "}" && brackets.length === 0) tokens.push("\n");
  }
  if (brackets.length) return;
  const statements = lines(tokens);
  const parsed = blocks(statements);
  return parsed.length === statements.length ? parsed : undefined;
}

function attribute(block: Block, name: string) {
  const matches = block.body.filter(
    ([key, equals]) => key === name && equals === "=",
  );
  return matches.length === 1 ? matches[0]?.slice(2) : undefined;
}

function stringAttribute(block: Block, name: string) {
  const tokens = attribute(block, name);
  return tokens?.length === 1 ? literal(tokens[0]) : undefined;
}

const resourcePaths = new Map([
  ["azurerm_network_security_group", "networksecuritygroups"],
  ["azurerm_network_security_rule", "securityrules"],
  ["azurerm_virtual_network", "virtualnetworks"],
  ["azurerm_subnet", "subnets"],
]);

function azurermId(
  block: Block,
  collection: string,
  providers: ReadonlyMap<string, Block[]>,
) {
  const selection = attribute(block, "provider") ?? ["azurerm"];
  if (
    selection[0] !== "azurerm" ||
    (selection.length !== 1 && (selection.length !== 3 || selection[1] !== "."))
  )
    return;
  const matches = providers.get(selection.join(""));
  const configured = matches?.length === 1 ? matches[0] : undefined;
  const subscription =
    configured && stringAttribute(configured, "subscription_id");
  const group = stringAttribute(block, "resource_group_name");
  const name = stringAttribute(block, "name");
  if (
    !subscription ||
    !/^[a-f0-9-]{36}$/i.test(subscription) ||
    !group ||
    group.includes("/") ||
    !name ||
    name.includes("/")
  )
    return;
  const base =
    "/subscriptions/" +
    subscription +
    "/resourceGroups/" +
    group +
    "/providers/Microsoft.Network/";
  const parent =
    collection === "subnets"
      ? stringAttribute(block, "virtual_network_name")
      : collection === "securityrules"
        ? stringAttribute(block, "network_security_group_name")
        : undefined;
  if (collection === "subnets" || collection === "securityrules") {
    if (!parent || parent.includes("/")) return;
    return (
      base +
      (collection === "subnets"
        ? "virtualNetworks/"
        : "networkSecurityGroups/") +
      parent +
      "/" +
      collection +
      "/" +
      name
    );
  }
  return base + collection + "/" + name;
}

function inspectModule(
  entries: { path: string; block: Block }[],
  target: WriterTarget,
  revision: string,
  findings: WriterFinding[],
) {
  const imports = new Map<string, string[]>();
  const resourceCounts = new Map<string, number>();
  const providers = new Map<string, Block[]>();
  let complete = true;
  for (const { block } of entries) {
    if (
      block.header[0] === "provider" &&
      literal(block.header[1]) === "azurerm"
    ) {
      const alias = stringAttribute(block, "alias");
      if (alias || !block.body.some(([name]) => name === "alias")) {
        const key = alias ? "azurerm." + alias : "azurerm";
        const matching = providers.get(key) ?? [];
        matching.push(block);
        providers.set(key, matching);
      }
    }
    if (block.header[0] === "resource") {
      const type = literal(block.header[1]);
      const label = literal(block.header[2]);
      if (type && label) {
        const key = type + "." + label;
        resourceCounts.set(key, (resourceCounts.get(key) ?? 0) + 1);
      }
    }
    if (block.header[0] !== "import") continue;
    const address = attribute(block, "to") ?? [];
    const id = stringAttribute(block, "id");
    if (
      address.length !== 3 ||
      address[1] !== "." ||
      !id ||
      attribute(block, "for_each")
    ) {
      complete = false;
      continue;
    }
    const key = address.join("");
    imports.set(key, [...(imports.get(key) ?? []), id]);
  }

  const nsg = target.nsgId?.toLowerCase();
  const subnet = target.subnetId.toLowerCase();
  const vnet = subnet.split("/subnets/")[0];
  function report(id: string, path: string, operation: string) {
    if (
      id === subnet ||
      (nsg && (id === nsg || id.startsWith(nsg + "/securityrules/")))
    )
      findings.push({
        resourceId: id,
        value: path,
        operation,
        recordId: revision,
      });
  }

  for (const { path, block } of entries) {
    const [kind, typeToken, labelToken] = block.header;
    if (kind === "module") complete = false;
    if (kind !== "resource") continue;
    const type = literal(typeToken);
    const label = literal(labelToken);
    if (!type || !label || block.header.length !== 3) {
      complete = false;
      continue;
    }
    // ARM deployments can declare writers inside inline, linked or generated templates.
    if (
      /^azurerm_(?:(?:resource_group|subscription|management_group|tenant)_)?template_deployment$/.test(
        type,
      ) ||
      /^azurerm_(?:resource_group|subscription|management_group|tenant)_deployment_stack$/.test(
        type,
      )
    ) {
      complete = false;
      continue;
    }
    const collection = resourcePaths.get(type);
    const azapi = type === "azapi_resource" || type === "azapi_update_resource";
    const association =
      type === "azurerm_subnet_network_security_group_association";
    if (!collection && !azapi && !association) continue;
    if (block.body.some(([name]) => name === "count" || name === "for_each")) {
      complete = false;
      continue;
    }

    const address = type + "." + label;
    const imported = imports.get(address);
    let id = imported?.length === 1 ? imported[0] : undefined;
    if (
      resourceCounts.get(address) !== 1 ||
      (imported && imported.length !== 1)
    ) {
      complete = false;
      continue;
    }
    if (collection) {
      const explicit = azurermId(block, collection, providers);
      if (id && explicit && id.toLowerCase() !== explicit.toLowerCase()) {
        complete = false;
        continue;
      }
      id ??= explicit;
    }
    if (association) id = stringAttribute(block, "subnet_id");
    if (azapi) {
      const armType = stringAttribute(block, "type")
        ?.split("@")[0]
        ?.toLowerCase();
      if (
        !armType ||
        /^microsoft\.resources\/(?:deployments|deploymentstacks|deploymentscripts)$/.test(
          armType,
        )
      ) {
        complete = false;
        continue;
      }
      if (
        ![
          "microsoft.network/networksecuritygroups",
          "microsoft.network/networksecuritygroups/securityrules",
          "microsoft.network/virtualnetworks",
          "microsoft.network/virtualnetworks/subnets",
        ].includes(armType)
      )
        continue;
      const parent = stringAttribute(block, "parent_id");
      const name = stringAttribute(block, "name");
      const leaf = armType.split("/").at(-1);
      const explicit =
        stringAttribute(block, "resource_id") ??
        (parent && leaf && name && !name.includes("/")
          ? parent + "/" + leaf + "/" + name
          : undefined);
      if (id && explicit && id.toLowerCase() !== explicit.toLowerCase()) {
        complete = false;
        continue;
      }
      id ??= explicit;
      const segments = id?.toLowerCase().split("/") ?? [];
      const actualType = segments
        .filter((_, index) => index >= 6 && index % 2 === 0)
        .join("/");
      if (actualType !== armType) {
        complete = false;
        continue;
      }
    }
    if (
      !id ||
      !/^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/providers\/microsoft\.network\//i.test(
        id,
      )
    ) {
      complete = false;
      continue;
    }
    id = id.toLowerCase();
    if (collection && id.split("/").at(-2) !== collection) {
      complete = false;
      continue;
    }
    if (id === vnet && type === "azurerm_virtual_network") {
      if (
        block.body.some(
          ([first, second]) =>
            first === "dynamic" && literal(second) === "subnet",
        )
      )
        complete = false;
      for (const inline of blocks(block.body)) {
        if (inline.header.length !== 1 || inline.header[0] !== "subnet")
          continue;
        const name = stringAttribute(inline, "name");
        if (name && !name.includes("/"))
          report(
            id + "/subnets/" + name.toLowerCase(),
            path,
            "Terraform inline subnet",
          );
        else complete = false;
      }
    } else if (id === vnet && azapi) {
      complete = false;
    } else {
      report(id, path, "Terraform " + type);
    }
  }
  return complete;
}

const unknown: WriterObservation = {
  source: "repository",
  status: "unknown",
  findings: [],
};

async function scan(
  git: RepositoryReader,
  repository: Repository,
  target: WriterTarget,
): Promise<WriterObservation> {
  if (!git.baseRevision) return unknown;
  const revision = await git.baseRevision(repository);
  const baseRevision = git.baseRevision.bind(git);
  async function observation(
    complete: boolean,
    findings: WriterFinding[] = [],
  ): Promise<WriterObservation> {
    if ((await baseRevision(repository)) !== revision) return unknown;
    return {
      source: "repository",
      status: complete ? "complete" : "unknown",
      ...(!complete && { repositoryRevision: revision }),
      findings,
    };
  }
  const listing = await git
    .listFiles(repository, revision)
    .catch(() => undefined);
  if (!listing) return observation(false);
  const paths = listing.filter((path) => /\.tf(?:\.json)?$/.test(path));
  const modules = new Map<string, { path: string; block: Block }[]>();
  const incomplete = new Set<string>();
  // Cap work per review. A larger repository still requires independent verification.
  if (paths.length > 200 || new Set(paths).size !== paths.length)
    return observation(false);
  const deadline = Date.now() + 15_000;
  for (const path of paths) {
    if (Date.now() >= deadline) return observation(false);
    const slash = path.lastIndexOf("/");
    const module = path.slice(0, slash + 1);
    const name = path.slice(slash + 1);
    if (/(?:^|\/)\.terraform\//.test(path)) continue;
    if (name.endsWith(".json") || /^(?:.*_)?override\.tf$/.test(name)) {
      incomplete.add(module);
      continue;
    }
    const source = await git
      .readFile(repository, path, revision)
      .catch(() => null);
    const parsed =
      source !== null && source.length <= 1_000_000
        ? declarations(source)
        : undefined;
    if (!parsed) {
      incomplete.add(module);
      continue;
    }
    const entries = modules.get(module) ?? [];
    for (const block of parsed) entries.push({ path, block });
    modules.set(module, entries);
  }
  const findings: WriterFinding[] = [];
  let complete = incomplete.size === 0;
  for (const [module, entries] of modules) {
    if (incomplete.has(module)) continue;
    if (!inspectModule(entries, target, revision, findings)) complete = false;
  }
  return observation(complete, findings);
}

export function environmentWriterEvidence(
  db: ReturnType<typeof openDatabase>,
  tenant: string,
  git: RepositoryReader | undefined,
  azure: ReadWriterEvidence,
): ReadWriterEvidence {
  function configuration(environment: string) {
    return db
      .selectFrom("environment")
      .select(["deployment_mode", "terraform_settings", "revision"])
      .where("tenant_id", "=", tenant)
      .where("id", "=", environment)
      .executeTakeFirst();
  }

  return async (target) => {
    const [observations, configured] = await Promise.all([
      azure(target),
      configuration(target.environmentId).catch(() => undefined),
    ]);
    if (configured?.deployment_mode === "ARM") return observations;
    const repository = configured?.terraform_settings;
    const evidence =
      git && repository
        ? await scan(git, repository, target).catch(() => unknown)
        : unknown;
    const current = await configuration(target.environmentId).catch(
      () => undefined,
    );
    return [
      ...observations,
      configured && current && current.revision === configured.revision
        ? evidence
        : unknown,
    ];
  };
}
