import { defineConfig, devices } from "@playwright/test";
import dotenv from "dotenv";

// El dev server y el seed apuntan al proyecto Supabase de TEST.
dotenv.config({ path: ".env.test" });

// Garantizamos que RESEND_API_KEY tenga un valor stub en el proceso de Playwright
// (y por herencia en cualquier child process que no lo sobreescriba).
// Esto evita que `new Resend(undefined)` explote en tiempo de build/collect.
if (!process.env.RESEND_API_KEY) {
  process.env.RESEND_API_KEY = "disabled-for-e2e";
}

// Rutas de storageState por rol (inline para no importar .ts desde el config —
// el loader de Playwright 1.61 falla al resolver imports .ts en tiempo de config).
const STORAGE = {
  director: "tests/e2e/.auth/director.json",
  administrativo: "tests/e2e/.auth/administrativo.json",
  profesor: "tests/e2e/.auth/profesor.json",
  alumno: "tests/e2e/.auth/alumno.json",
} as const;

const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000";
const isRemote = baseURL !== "http://localhost:3000";

const chrome = devices["Desktop Chrome"];

// Entorno base que se pasa explícitamente al webServer: fusionamos TODO el
// process.env del proceso padre con la clave stub. De este modo, tanto
// `pnpm build` como `pnpm start` (o `pnpm dev`) heredan las variables de
// Supabase, NEXTAUTH, etc. que ya están en el entorno del runner de CI, más
// RESEND_API_KEY, sin depender de la sintaxis POSIX `VAR=val cmd`.
const webServerEnv: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )
  ),
  RESEND_API_KEY: "disabled-for-e2e",
};

// ---------------------------------------------------------------------------
// Selección del comando del webServer
// ---------------------------------------------------------------------------
// El job de CI "build local + Supabase de test" corre `next build` ANTES de
// lanzar Playwright. Si ese step no recibe RESEND_API_KEY, la page-data
// collection de /api/cron/* falla con "Missing API key".
//
// Para cubrir todos los escenarios posibles usamos la siguiente lógica:
//
//   - E2E_PROD=1  → build + start (modo producción explícito)
//   - E2E_DEV=1   → pnpm dev      (modo dev explícito)
//   - default     → build + start (igual que E2E_PROD: "build local" en CI
//                   es siempre build+start, y es el caso más seguro porque
//                   garantiza que el stub llega al `next build` del webServer)
//
// En TODOS los casos inyectamos RESEND_API_KEY=disabled-for-e2e inline
// (asignación POSIX) Y a través del campo `env` del webServer como doble
// garantía. La asignación inline es la más robusta porque precede directamente
// al binario que sh ejecuta, sin depender de la propagación de Playwright a
// través de pnpm.
//
// Nota: usamos `sh -c '...'` explícitamente para garantizar la semántica de
// asignación inline en cualquier runner de GitHub Actions con shell POSIX.

function buildWebServerCommand(): string {
  const stub = "RESEND_API_KEY=disabled-for-e2e";

  if (process.env.E2E_DEV === "1") {
    // pnpm dev también puede arrancar con un build interno; lo protegemos igual.
    return `sh -c '${stub} pnpm dev'`;
  }

  // E2E_PROD=1 ó default (CI "build local"): build → start.
  return `sh -c '${stub} pnpm build && ${stub} pnpm start'`;
}

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: [["html", { open: "never" }], ["list"]],
  timeout: 60_000,
  // Default de expect: 15s absorbe páginas lentas cuando el dev server está
  // bajo carga durante la suite completa (evita falsos negativos de listas
  // sembradas).
  expect: { timeout: 15_000 },

  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "on-first-retry",
    actionTimeout: 30_000,
    // 45s absorbe la compilación on-demand de rutas pesadas en `next dev`.
    navigationTimeout: 45_000,
  },

  projects: [
    // Autentica cada rol una vez y guarda el storageState.
    { name: "setup", testMatch: /auth\.setup\.ts/ },

    // Rutas públicas (sin sesión): login, redirects.
    {
      name: "public",
      testMatch: "public/**/*.spec.ts",
      use: { ...chrome },
    },

    // Un proyecto por rol — cada uno reutiliza su sesión y corre sus specs.
    {
      name: "director",
      testMatch: "director/**/*.spec.ts",
      use: { ...chrome, storageState: STORAGE.director },
      dependencies: ["setup"],
    },
    {
      name: "administrativo",
      testMatch: "administrativo/**/*.spec.ts",
      use: { ...chrome, storageState: STORAGE.administrativo },
      dependencies: ["setup"],
    },
    {
      name: "profesor",
      testMatch: "profesor/**/*.spec.ts",
      use: { ...chrome, storageState: STORAGE.profesor },
      dependencies: ["setup"],
    },
    {
      name: "alumno",
      testMatch: "alumno/**/*.spec.ts",
      use: { ...chrome, storageState: STORAGE.alumno },
      dependencies: ["setup"],
    },
  ],

  ...(!isRemote && {
    webServer: {
      // buildWebServerCommand() siempre inyecta RESEND_API_KEY inline y
      // defaultea a build+start (el modo correcto para CI "build local").
      // Sólo usa pnpm dev cuando E2E_DEV=1 está explícitamente seteado.
      command: buildWebServerCommand(),
      url: "http://localhost:3000",
      reuseExistingServer: false,
      // build+start necesita más tiempo que dev (180s vs 120s).
      timeout: process.env.E2E_DEV === "1" ? 120_000 : 180_000,
      // `env` como campo de Playwright: capa adicional de seguridad que
      // inyecta el entorno completo + stub al proceso hijo. Combinado con la
      // asignación inline en `command`, garantiza máxima cobertura.
      env: webServerEnv,
    },
  }),
});
