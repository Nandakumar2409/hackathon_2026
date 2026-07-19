import { pool } from "./db.js";

export async function listSkills({ category, activeOnly = true } = {}) {
  const conditions = [];
  const values     = [];

  if (activeOnly) { conditions.push(`active_flag = TRUE`); }
  if (category)   { values.push(category); conditions.push(`category = $${values.length}`); }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const res = await pool.query(
    `SELECT * FROM skill_definitions ${where} ORDER BY category, skill_name`,
    values
  );
  return res.rows;
}

export async function getSkillByName(name) {
  const res = await pool.query(
    `SELECT * FROM skill_definitions WHERE skill_name = $1`,
    [name]
  );
  return res.rows[0] || null;
}
