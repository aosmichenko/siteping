/**
 * Serverless platforms whose request bodies are capped well below a video:
 * through the media route, an upload over the cap never reaches the handler
 * (the platform answers `413` itself). Recognised by an environment variable
 * each one sets in its functions.
 */
const SERVERLESS_PLATFORMS: ReadonlyArray<{ name: string; variable: string }> = [
  { name: "Vercel", variable: "VERCEL" }, // 4.5 MB request bodies
  { name: "Netlify", variable: "NETLIFY" }, // 6 MB, base64-encoded: about 4.5 MB of file
  { name: "AWS Lambda", variable: "AWS_LAMBDA_FUNCTION_NAME" }, // 6 MB, the same
];

/**
 * Largest upload through the media route on a serverless platform, in bytes
 * — 4 MiB, under each one's cap once a binary body is base64-encoded.
 */
export const SERVERLESS_MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

/** The process environment, or nothing where there is none (Workers without Node compatibility). */
export function processEnv(): Readonly<Record<string, string | undefined>> {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env ?? {};
}

/** The serverless platform the handler runs on, by name, or `null` when it recognises none. */
export function detectServerlessPlatform(env: Readonly<Record<string, string | undefined>>): string | null {
  return SERVERLESS_PLATFORMS.find(({ variable }) => Boolean(env[variable]))?.name ?? null;
}
