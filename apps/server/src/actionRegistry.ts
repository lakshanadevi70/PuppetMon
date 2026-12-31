import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ApprovedAction {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly cooldownSeconds: number;
  readonly durationSeconds: number;
  readonly packName: string;
  readonly romSha256: string;
}

export interface ActionRegistry {
  get(actionId: string): ApprovedAction | undefined;
  has(actionId: string): boolean;
  list(): readonly ApprovedAction[];
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Extracts approved effect metadata (`id`, `label`, `description`, `cooldown`,
 * `duration`) from a pack YAML manifest in `packages/effects/packs/`.
 */
function parsePackManifestActions(yamlText: string): ApprovedAction[] {
  let packName = "";
  let romSha256 = "";
  const actions: ApprovedAction[] = [];

  let inEffects = false;
  let current: { id?: string; label?: string; description?: string; cooldownSeconds?: number; durationSeconds?: number } | null = null;

  const flushCurrent = () => {
    if (!current || !current.id) {
      return;
    }
    actions.push({
      id: current.id,
      label: current.label ?? current.id,
      description: current.description ?? "",
      cooldownSeconds: current.cooldownSeconds ?? 0,
      durationSeconds: current.durationSeconds ?? 0,
      packName,
      romSha256,
    });
    current = null;
  };

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) {
      if (inEffects) {
        flushCurrent();
        inEffects = false;
      }
      if (trimmed === "effects:") {
        inEffects = true;
      } else if (trimmed.startsWith("name:")) {
        packName = unquoteYamlScalar(trimmed.slice("name:".length));
      } else if (trimmed.startsWith("romSha256:")) {
        romSha256 = unquoteYamlScalar(trimmed.slice("romSha256:".length));
      }
      continue;
    }

    if (!inEffects) {
      continue;
    }

    if (indent === 2 && trimmed.startsWith("- id:")) {
      flushCurrent();
      current = { id: unquoteYamlScalar(trimmed.slice("- id:".length)) };
      continue;
    }

    if (indent === 4 && current) {
      if (trimmed.startsWith("label:")) {
        current.label = unquoteYamlScalar(trimmed.slice("label:".length));
      } else if (trimmed.startsWith("description:")) {
        current.description = unquoteYamlScalar(
          trimmed.slice("description:".length),
        );
      } else if (trimmed.startsWith("cooldown:")) {
        const parsed = Number(trimmed.slice("cooldown:".length).trim());
        current.cooldownSeconds = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
      } else if (trimmed.startsWith("duration:")) {
        const parsed = Number(trimmed.slice("duration:".length).trim());
        current.durationSeconds = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
      }
    }
  }

  flushCurrent();
  return actions;
}

/** Creates an immutable server-side allowlisted registry of approved crowd actions. */
export function createActionRegistry(
  actions: readonly ApprovedAction[],
): ActionRegistry {
  const byId = new Map<string, ApprovedAction>();

  for (const action of actions) {
    if (byId.has(action.id)) {
      throw new Error(`Duplicate approved action ID "${action.id}"`);
    }
    byId.set(action.id, Object.freeze({ ...action }));
  }

  const ordered = Object.freeze(Array.from(byId.values()));

  return {
    get(actionId: string): ApprovedAction | undefined {
      return byId.get(actionId);
    },
    has(actionId: string): boolean {
      return byId.has(actionId);
    },
    list(): readonly ApprovedAction[] {
      return ordered;
    },
  };
}

/** Loads all approved crowd actions from `packages/effects/packs/*.yaml`. */
export function loadDefaultActionRegistry(packsDir?: string): ActionRegistry {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const targetDir =
    packsDir ?? resolve(moduleDir, "../../../packages/effects/packs");

  const yamlFiles = readdirSync(targetDir)
    .filter((file) => file.endsWith(".yaml") || file.endsWith(".yml"))
    .sort((a, b) => a.localeCompare(b));

  const actions: ApprovedAction[] = [];
  for (const file of yamlFiles) {
    const yamlText = readFileSync(resolve(targetDir, file), "utf8");
    actions.push(...parsePackManifestActions(yamlText));
  }

  return createActionRegistry(actions);
}
