import "dotenv/config";

const required = ["ANTHROPIC_API_KEY"];

export function missingConfiguration() {
  return required.filter((name) => !process.env[name]);
}

export const config = {
  port: Number(process.env.PORT || 3001),
  frontendOrigin: process.env.FRONTEND_ORIGIN || "http://localhost:5173",
  anthropicApiKey: process.env.ANTHROPIC_API_KEY,
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL,
  anthropicModel: process.env.ANTHROPIC_MODEL || "claude-sonnet-4-20250514",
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
};
