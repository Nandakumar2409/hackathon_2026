import "dotenv/config";

// CodeMie uses ANTHROPIC_AUTH_TOKEN (Bearer) not ANTHROPIC_API_KEY (x-api-key).
const required = [];

export function missingConfiguration() {
  return required.filter((name) => !process.env[name]);
}

export const config = {
  port: Number(process.env.PORT || 3001),
  frontendOrigin: process.env.FRONTEND_ORIGIN || "http://localhost:5173",
  anthropicAuthToken: process.env.ANTHROPIC_AUTH_TOKEN,
  anthropicApiKey:    process.env.ANTHROPIC_API_KEY,
  // Getter — always reads the live env var so proxy auto-detection updates are visible.
  get anthropicBaseUrl() { return process.env.ANTHROPIC_BASE_URL; },
  anthropicModel:   process.env.ANTHROPIC_MODEL || "claude-sonnet-4-6",
  databaseUrl: process.env.DATABASE_URL,
  snowflake: {
    account: process.env.SNOWFLAKE_ACCOUNT,
    username: process.env.SNOWFLAKE_USERNAME,
    password: process.env.SNOWFLAKE_PASSWORD,
    authenticator: process.env.SNOWFLAKE_AUTHENTICATOR || "snowflake",
    warehouse: process.env.SNOWFLAKE_WAREHOUSE,
    database: process.env.SNOWFLAKE_DATABASE,
    schema: process.env.SNOWFLAKE_SCHEMA,
    role: process.env.SNOWFLAKE_ROLE,
  },
  mssql: {
    host: process.env.MSSQL_HOST,
    port: Number(process.env.MSSQL_PORT || 1433),
    database: process.env.MSSQL_DATABASE,
    username: process.env.MSSQL_USERNAME,
    password: process.env.MSSQL_PASSWORD,
    schema: process.env.MSSQL_SCHEMA || "dbo",
    encrypt: process.env.MSSQL_ENCRYPT !== "false",
    trustServerCertificate: process.env.MSSQL_TRUST_SERVER_CERTIFICATE !== "false",
  },
  github: {
    defaultBranch: process.env.GITHUB_DEFAULT_BRANCH || "main",
    apiBaseUrl:    process.env.GITHUB_API_BASE_URL   || "https://api.github.com",
    maxFileSizeKb: Number(process.env.GITHUB_MAX_FILE_SIZE_KB || 500),
  },
  sharepoint: {
    tenantId:     process.env.SHAREPOINT_TENANT_ID,
    clientId:     process.env.SHAREPOINT_CLIENT_ID,
    clientSecret: process.env.SHAREPOINT_CLIENT_SECRET,
  },
  // ODBC connection strings for pyodbc-based source/target reading (Source Minus Target)
  // Per-source overrides follow the naming convention ODBC_<DB_NAME>_CONN.
  // These are read directly from process.env by source-reader.service.js at runtime.
  odbc: {
    defaultConn: process.env.ODBC_DEFAULT_CONN || null,
    targetConn:  process.env.ODBC_TARGET_CONN  || null,
  },
  // CDC / Incremental Load Verification settings
  cdc: {
    watermarkColumn:   process.env.CDC_WATERMARK_COLUMN   || null,
    watermarkOperator: process.env.CDC_WATERMARK_OPERATOR || ">",
    lookbackMinutes:   Number(process.env.CDC_LOOKBACK_MINUTES || 0),
  },
};
