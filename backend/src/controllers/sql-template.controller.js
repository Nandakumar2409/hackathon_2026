import * as templateRepo from "../repositories/sql-template.repository.js";
import { listValidationTypes } from "../services/validation-type-resolver.service.js";

export async function getTemplates(req, res) {
  const { validationType, databaseType, activeOnly } = req.query;
  const templates = await templateRepo.listTemplates({
    validationType:  validationType  || undefined,
    databaseType:    databaseType    || undefined,
    activeOnly:      activeOnly !== "false",
  });
  res.json({ data: templates });
}

export async function getTemplateById(req, res) {
  const template = await templateRepo.getTemplateById(Number(req.params.id));
  if (!template) return res.status(404).json({ error: "Template not found." });
  res.json({ data: template });
}

export async function deactivateTemplate(req, res) {
  await templateRepo.setTemplateActive(Number(req.params.id), false);
  res.json({ message: "Template deactivated." });
}

export async function activateTemplate(req, res) {
  await templateRepo.setTemplateActive(Number(req.params.id), true);
  res.json({ message: "Template activated." });
}

export async function getStats(_req, res) {
  const stats = await templateRepo.getStats();
  res.json({ data: stats });
}

export async function getValidationTypes(_req, res) {
  res.json({ data: listValidationTypes() });
}
