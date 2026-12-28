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
  // Forzamos el stub incondicionalmente: sobreescribe cualquier valor vacío
  // que pudiera haber llegado del entorno o de .env.test.
  RESEND_API_KEY: "disabled-for-e2e",
};

// Estrategia de comando:
// - Usamos `export VAR=val` antes del comando dentro de `sh -c '...'` para
//   que la asignación esté en el entorno del shell *antes* de que pnpm/node
//   fork el proceso de Next.js. `export` garantiza que los subprocesos
//   (incluido el worker de page-data collection de Next.js) hereden la
//   variable, cosa que la asignación inline `VAR=val cmd` no garantiza en
//   todos los shells cuando `cmd` es un script de Node que a su vez forkea.
// - Separamos build y start en dos invocaciones `sh -c` encadenadas con `&&`
//   al nivel de shell del runner (no dentro de un único sh -c) para que cada
//   proceso herede el entorno correctamente desde el campo `env` de webServer.
const buildAndStartCmd = [
  "sh -c 'export RESEND_API_KEY=disabled-for-e2e && pnpm build'",
  "&&",
  "sh -c 'export RESEND_API_KEY=disabled-for-e2e && pnpm start'",
].join(" ");

// dev no hace page-data collection estática, pero exportamos la variable
// igualmente por consistencia.
const devCmd =
  "sh -c 'export RESEND_API_KEY=disabled-for-e2e && pnpm dev'";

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
      // `export VAR=val && cmd` dentro de `sh -c '...'` garantiza que la
      // variable se propaga a *todos* los subprocesos que Next.js forkea
      // durante el build (incluido el worker de page-data collection de
      // /api/cron/class-reminder que instancia Resend en top-level).
      command: process.env.E2E_PROD ? buildAndStartCmd : devCmd,
      url: "http://localhost:3000",
      reuseExistingServer: false,
      timeout: process.env.E2E_PROD ? 180_000 : 120_000,
      // `env` como campo de Playwright: capa adicional que inyecta el
      // entorno completo + stub al proceso hijo lanzado por Playwright.
      // Combinado con `export` en el comando, garantiza máxima cobertura
      // independientemente de cómo pnpm propague el entorno internamente.
      env: webServerEnv,
    },
  }),
});
