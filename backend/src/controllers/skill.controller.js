import * as skillRepo from "../repositories/skill.repository.js";

export async function listSkills(req, res, next) {
  try {
    const { category, activeOnly } = req.query;
    const skills = await skillRepo.listSkills({
      category:   category  || undefined,
      activeOnly: activeOnly !== "false",
    });
    res.json({ data: skills });
  } catch (err) { next(err); }
}

export async function getSkill(req, res, next) {
  try {
    const skill = await skillRepo.getSkillByName(decodeURIComponent(req.params.skillName));
    if (!skill) return res.status(404).json({ error: "Skill not found." });
    res.json({ data: skill });
  } catch (err) { next(err); }
}
