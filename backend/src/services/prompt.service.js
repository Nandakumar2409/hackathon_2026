import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");

export async function getSystemPrompt() {
  const [workflow, discovery] = await Promise.all([
    readFile(resolve(root, "skill.md"), "utf8"),
    readFile(resolve(root, "schema_discovery_skill.md"), "utf8")
  ]);
  return `${workflow}\n\n---\n\n${discovery}`;
}
