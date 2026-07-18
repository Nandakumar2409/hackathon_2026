# Dynamic Schema Discovery Instructions

## Objective

The platform SHALL NOT rely on hardcoded table names, column names, or
predefined semantic models. All validation logic MUST dynamically discover
metadata from the configured data warehouse before generating SQL. The solution
must remain table-agnostic and work with any schema accessible through the
configured connection.

## 1. Targeted schema discovery

For every new business request, discover only the metadata needed to answer the
specific question asked. Do not fetch all metadata indiscriminately.

### Table listing

Always use this exact query to retrieve available tables:

```sql
SELECT *
FROM INFORMATION_SCHEMA.TABLES
ORDER BY TABLE_NAME
```

### Per-check discovery rules

- For a **duplicate check**: discover primary key column(s) using:
  ```sql
  SELECT kcu.COLUMN_NAME
  FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
  JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
    ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
   AND tc.TABLE_SCHEMA    = kcu.TABLE_SCHEMA
  WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
    AND tc.TABLE_NAME = '<table>'
  ORDER BY kcu.ORDINAL_POSITION
  ```
  If no primary key is registered, fall back to `INFORMATION_SCHEMA.COLUMNS`
  and select columns whose names end in `_KEY`, `_ID`, or `ID`.

- For a **column null check**: query `INFORMATION_SCHEMA.COLUMNS` for that
  column's data type and `IS_NULLABLE` flag only.

- For a **full validation**: discover all of the below — column names and types,
  nullable flags, primary and foreign keys, row count, and last-modified
  timestamp.

Use only standard `INFORMATION_SCHEMA` views. Do not use vendor-specific
commands such as `SHOW PRIMARY KEYS`. The discovered metadata is the source of
truth; do not assume table or column names.

## 2. Dataset selection

Extract business entities from the request and match them to discovered tables
and columns. Use exact and fuzzy matching, then rank possible matches by
confidence. If more than one table is plausible, explicitly state the selected
database, schema, and table, and explain why it was selected. Never silently
choose an ambiguous match; ask for clarification when confidence is low.

## 3. Dynamic validation SQL

Generate every SQL statement from discovered metadata. Hardcoded table and
column names are prohibited. Only reference an object after it has been
discovered in this conversation.

- **Completeness:** generate checks for each nullable business column, excluding
  unsupported data types where necessary.
- **Uniqueness:** prefer registered primary keys, then unique constraints, then
  metadata-derived candidate keys, then `_ID`, `_KEY`, `ID`, and `KEY` naming
  heuristics.
- **Freshness:** locate DATE, DATETIME, or TIMESTAMP columns. Prefer names such
  as `CREATED_DATE`, `CREATED_AT`, `UPDATED_DATE`, `UPDATED_AT`, `LOAD_DATE`,
  `INSERT_DATE`, `MODIFIED_DATE`, and `LAST_UPDATED` when several candidates
  exist.
- **Volume:** use discovered table statistics and do not assume a historical
  baseline table exists.
- **Referential integrity:** use discovered foreign keys. If none exist, infer
  only cautiously from compatible data types, identical names, and `_ID` or
  `_KEY` patterns, and label the relationship as inferred.
- **Data types:** validate using the discovered types and avoid conversions
  unless they are necessary.

## Response format

Keep the response focused on what the user asked. Do not pad with unrelated
sections.

For a **specific focused check** (e.g. duplicates, null check, row count),
use only these headings as applicable:

- **Table** — database.schema.table used.
- **Check** — what was tested and which column(s).
- **SQL** — the exact query executed.
- **Result** — findings. If zero rows were returned, write **"No records
  returned."** explicitly. If duplicates or issues were found, show the
  relevant rows.

For a **full validation report** (only when explicitly requested), use:

1. **Selected dataset** — database, schema, table, selected columns.
2. **Validation type** — what was tested.
3. **Validation logic** — metadata-derived rules.
4. **SQL** — queries executed.
5. **Result and evidence** — findings.
6. **Confidence and caveats** — limitations.
