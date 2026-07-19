import { pool } from "../repositories/db.js";
import * as templateRepo from "../repositories/sql-template.repository.js";

// ── /api/cache/stats ─────────────────────────────────────────────────────────

export async function getStats(req, res, next) {
  try {
    const [tmplStats, promptStats] = await Promise.all([
      templateRepo.getStats(),
      pool.query(
        `SELECT
           COUNT(*)                                          AS total_prompts,
           COUNT(*) FILTER (WHERE cache_hit = TRUE)         AS cache_hits,
           COUNT(*) FILTER (WHERE embedding IS NOT NULL)    AS semantic_prompts
         FROM prompt_repository`
      ),
    ]);
    const ps = promptStats.rows[0];
    const total    = Number(ps.total_prompts);
    const hits     = Number(ps.cache_hits);
    res.json({
      data: {
        totalTemplates:   Number(tmplStats.total_templates),
        activeTemplates:  Number(tmplStats.active_templates),
        totalHits:        Number(tmplStats.total_cache_hits),
        uniqueTypes:      Number(tmplStats.unique_validation_types),
        totalPrompts:     total,
        cacheHitRate:     total > 0 ? Number((hits / total).toFixed(3)) : 0,
        semanticPrompts:  Number(ps.semantic_prompts),
      },
    });
  } catch (err) { next(err); }
}

// ── /api/cache/types ─────────────────────────────────────────────────────────

export async function getTypes(req, res, next) {
  try {
    const templates = await templateRepo.listTemplates({ activeOnly: true });

    // Group templates by validation_type
    const byType = new Map();
    for (const t of templates) {
      const vt = t.validation_type;
      if (!byType.has(vt)) byType.set(vt, { validationType: vt, templates: [], totalHits: 0 });
      const group = byType.get(vt);
      group.templates.push({
        id:              t.id,
        databaseType:    t.database_type,
        usageCount:      Number(t.usage_count) || 0,
        lastUsed:        t.last_used,
        createdOn:       t.created_on,
        parameterizedSql: t.parameterized_sql,
      });
      group.totalHits += Number(t.usage_count) || 0;
    }

    // Attach prompt counts per type
    const { rows: promptCounts } = await pool.query(
      `SELECT validation_type, COUNT(*) AS cnt
       FROM prompt_repository
       WHERE validation_type IS NOT NULL
       GROUP BY validation_type`
    );
    for (const pc of promptCounts) {
      if (byType.has(pc.validation_type)) {
        byType.get(pc.validation_type).totalPrompts = Number(pc.cnt);
      }
    }

    res.json({ data: [...byType.values()] });
  } catch (err) { next(err); }
}

// ── /api/cache/template/:id ──────────────────────────────────────────────────

export async function getTemplateById(req, res, next) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: "Invalid id" });
    const t = await templateRepo.getTemplateById(id);
    if (!t) return res.status(404).json({ error: "Template not found" });
    res.json({
      data: {
        id:               t.id,
        validationType:   t.validation_type,
        databaseType:     t.database_type,
        parameterizedSql: t.parameterized_sql,
        sqlTemplate:      t.sql_template,
        usageCount:       Number(t.usage_count) || 0,
        lastUsed:         t.last_used,
        createdOn:        t.created_on,
        activeFlag:       t.active_flag,
      },
    });
  } catch (err) { next(err); }
}

// ── /api/cache/prompts ───────────────────────────────────────────────────────

export async function getPromptsForTemplate(req, res, next) {
  try {
    const templateId = req.query.templateId ? Number(req.query.templateId) : null;
    const limit      = Math.min(Number(req.query.limit || 50), 200);

    let queryText, queryParams;
    if (templateId) {
      queryText  = `SELECT id, original_prompt, cache_hit, validation_type, created_at
                    FROM prompt_repository
                    WHERE template_id = $1
                    ORDER BY created_at DESC
                    LIMIT $2`;
      queryParams = [templateId, limit];
    } else {
      queryText  = `SELECT id, original_prompt, cache_hit, validation_type, template_id, created_at
                    FROM prompt_repository
                    ORDER BY created_at DESC
                    LIMIT $1`;
      queryParams = [limit];
    }

    const { rows } = await pool.query(queryText, queryParams);
    res.json({ data: rows });
  } catch (err) { next(err); }
}
