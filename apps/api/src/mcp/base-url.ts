/**
 * The public address of this installation: the sign-in issuer (`iss`), the base of every OAuth and MCP address, and where the consent
 * screen opens. Deployments set PUBLIC_BASE_URL (the compose files do); in production with MCP on, startup refuses to go without it
 * (loadConfig). Elsewhere it defaults to the staff app's development server, which passes /v1 and the discovery documents to the API,
 * so a local sign-in never names the production server as its issuer.
 */
export const DEV_BASE_URL = 'http://localhost:5173';
export const baseUrl = () => (process.env.PUBLIC_BASE_URL?.trim() || DEV_BASE_URL).replace(/\/$/, '');
