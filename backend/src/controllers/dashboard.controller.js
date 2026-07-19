import { pool } from "../repositories/db.js";

export async function getDashboardStats(_req, res, next) {
  try {
    const [sources, tables, templates, skills, scan] = await Promise.all([
      pool.query(`SELECT COUNT(*) AS total,
                         COUNT(*) FILTER (WHERE connection_status = 'connected') AS connected
                  FROM data_sources`),
      pool.query(`SELECT COUNT(*)                            AS total_tables,
                         COUNT(DISTINCT database_name)       AS total_databases,
                         COUNT(DISTINCT schema_name)         AS total_schemas,
                         COALESCE(SUM(row_count), 0)         AS total_records
                  FROM metadata_tables WHERE active_flag = TRUE`),
      pool.query(`SELECT COUNT(*) AS total FROM validation_sql_templates WHERE active_flag = TRUE`),
      pool.query(`SELECT COUNT(*) AS total FROM skill_definitions WHERE active_flag = TRUE`),
      pool.query(`SELECT MAX(scan_end) AS last_refresh FROM scan_history WHERE status = 'success'`),
    ]);

    res.json({
      data: {
        connectedSources:  Number(sources.rows[0].connected),
        totalSources:      Number(sources.rows[0].total),
        totalDatabases:    Number(tables.rows[0].total_databases),
        totalSchemas:      Number(tables.rows[0].total_schemas),
        totalTables:       Number(tables.rows[0].total_tables),
        totalRecords:      Number(tables.rows[0].total_records),
        sqlTemplates:      Number(templates.rows[0].total),
        skillsAvailable:   Number(skills.rows[0].total),
        metadataLastRefresh: scan.rows[0].last_refresh || null,
      },
    });
  } catch (err) { next(err); }
}
