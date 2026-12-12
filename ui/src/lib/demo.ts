// The read-only demo is a build of this page with no server behind it: every
// answer comes from a snapshot saved by scripts/export-static-demo.ts. The flag
// is fixed at build time (VITE_STATIC_DEMO=1), so a normal build has none of the
// demo's behaviour. It is a function, so a test can switch it with vi.stubEnv.

export function isStaticDemo(): boolean {
  return import.meta.env.VITE_STATIC_DEMO === '1'
}
