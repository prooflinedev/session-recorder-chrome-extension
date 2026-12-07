// Build-time flags Vite replaces in `import.meta.env` (WXT_ prefix is exposed).
interface ImportMetaEnv {
  /** "true" only in scripts/safari/safari-check.mjs builds. */
  readonly WXT_SR_SAFARI_CHECK?: string;
  /** Target browser of the build (WXT). */
  readonly BROWSER: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
