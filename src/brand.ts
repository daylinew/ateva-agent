export const BRAND = Object.freeze({
  productName: "ATEVA Agent",
  cliName: "ateva-agent",
  applicationId: "com.ateva.agent",
  configEnv: "ATEVA_AGENT_HOME",
  version: "0.1.0",
});

export const ATEVA_API_VERSION = "ateva-agent/v1" as const;

export function brandedUserAgent(): string {
  return `${BRAND.cliName}/${BRAND.version}`;
}
