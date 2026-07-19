import { pool } from "../repositories/db.js";

// Tables we expose — all internal DQ tables, read-only.
const ALLOWED_TABLES = [
  "conversations",
  "conversation_messages",
  "prompt_repository",
  "data_quality_audit",
  "data_sources",
  "metadata_tables",
  "metadata_columns",
  "table_relationships",
  "scan_history",
  "validation_sql_templates",
  "repositories",
  "repository_files",
  "transformation_mappings",
  "column_transformations",
  "transformation_sql_templates",
  "execution_batches",
  "execution_rules",
  "skill_definitions",
];

const ALLOWED_SET = new Set(ALLOWED_TABLES);

export async function listTables(_req, res, next) {
  try {
    const { rows } = await pool.query(
      `SELECT
         table_name,
         pg_size_pretty(pg_total_relation_size(quote_ident(table_name))) AS size
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_type   = 'BASE TABLE'
         AND table_name   = ANY($1::text[])
       ORDER BY table_name`,
      [ALLOWED_TABLES]
    );

    // Add live row counts
    const counts = await Promise.all(
      rows.map(async (r) => {
        try {
          const { rows: cr } = await pool.query(
            `SELECT COUNT(*)::int AS row_count FROM ${JSON.stringify(r.table_name)}`
          );
          return { ...r, row_count: cr[0].row_count };
        } catch (_) {
          return { ...r, row_count: null };
        }
      })
    );

    res.json({ data: counts });
  } catch (err) { next(err); }
}

export async function getTableData(req, res, next) {
  try {
    const { tableName } = req.params;

    if (!ALLOWED_SET.has(tableName)) {
      return res.status(404).json({ error: `Table "${tableName}" not found or not accessible.` });
    }

    const page      = Math.max(1, Number(req.query.page  || 1));
    const pageSize  = Math.min(200, Math.max(1, Number(req.query.pageSize || 50)));
    const search    = (req.query.search || "").trim();
    const sortCol   = req.query.sortCol  || null;
    const sortDir   = (req.query.sortDir || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";
    const offset    = (page - 1) * pageSize;

    // Fetch column list to validate sortCol and build search
    const { rows: colRows } = await pool.query(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1
       ORDER BY ordinal_position`,
      [tableName]
    );

    if (!colRows.length) return res.status(404).json({ error: "Table has no columns." });

    const columns      = colRows.map((c) => c.column_name);
    const textCols     = colRows.filter((c) => c.data_type.includes("char") || c.data_type === "text").map((c) => c.column_name);
    const safeSortCol  = columns.includes(sortCol) ? `"${sortCol}"` : `"${columns[0]}"`;

    // Build WHERE for full-text search across text columns
    let whereClause = "";
    const params    = [];
    if (search && textCols.length) {
      const conds = textCols.map((col) => {
        params.push(`%${search}%`);
        return `"${col}"::text ILIKE $${params.length}`;
      });
      whereClause = `WHERE ${conds.join(" OR ")}`;
    }

    const countSql = `SELECT COUNT(*)::int AS total FROM "${tableName}" ${whereClause}`;
    const dataSql  = `SELECT * FROM "${tableName}" ${whereClause} ORDER BY ${safeSortCol} ${sortDir} LIMIT ${pageSize} OFFSET ${offset}`;

    const [countRes, dataRes] = await Promise.all([
      pool.query(countSql, params),
      pool.query(dataSql, params),
    ]);

    res.json({
      data: {
        tableName,
        columns,
        rows:        dataRes.rows,
        total:       countRes.rows[0].total,
        page,
        pageSize,
        totalPages:  Math.ceil(countRes.rows[0].total / pageSize),
      },
    });
  } catch (err) { next(err); }
}
