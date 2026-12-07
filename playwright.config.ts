import { defineConfig, devices } from "@playwright/test";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";

// El dev server y el seed apuntan al proyecto Supabase de TEST.
dotenv.config({ path: ".env.test" });

// ---------------------------------------------------------------------------
// Garantizamos RESEND_API_KEY con un valor stub en DOS capas:
//
// 1. process.env del proceso padre (Playwright + Node): por si algún import
//    del config o de los helpers lo lee en tiempo de carga.
// 2. Archivo .env.local en la raíz del proyecto: Next.js lo carga con la
//    máxima prioridad durante `next build` y `next start`, independientemente
//    de cómo se herede el entorno desde el proceso padre. Esto soluciona el
//    fallo de page-data collection de /api/cron/daily-report que instancia
//    `new Resend(process.env.RESEND_API_KEY)` en tiempo de build.
//
// Usamos .env.local porque:
//   - Next.js lo lee antes que .env, .env.production, etc.
//   - Está en .gitignore por convención, así que no ensucia el repo.
//   - Es la única forma confiable de inyectar vars a subprocesos de pnpm que
//     Next.js lanza internamente durante el build (worker threads, etc.) sin
//     depender de la herencia de entorno de shell.
// ---------------------------------------------------------------------------
if (!process.env.RESEND_API_KEY) {
  process.env.RESEND_API_KEY = "disabled-for-e2e";
}

// Escribimos (o sobreescribimos) .env.local con el stub.
// Si ya existe un .env.local, preservamos su contenido y sólo pisamos la
// línea de RESEND_API_KEY para no romper otras variables que el dev pueda
// tener localmente.
const envLocalPath = path.resolve(__dirname, ".env.local");
try {
  let existing = "";
  if (fs.existsSync(envLocalPath)) {
    existing = fs.readFileSync(envLocalPath, "utf-8");
  }
  // Elimina cualquier asignación previa de RESEND_API_KEY y añade la stub.
  const withoutKey = existing
    .split("\n")
    .filter((line) => !line.startsWith("RESEND_API_KEY="))
    .join("\n")
    .trimEnd();
  const newContent =
    (withoutKey ? withoutKey + "\n" : "") + "RESEND_API_KEY=disabled-for-e2e\n";
  fs.writeFileSync(envLocalPath, newContent, "utf-8");
} catch {
  // Si no podemos escribir el archivo (permisos, read-only FS), el inline en
  // el command de shell es el fallback.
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

const devCmd = "pnpm dev"; // dev no hace page-data collection estática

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
      // `sh -c 'VAR=val cmd'` es POSIX estándar y garantiza que la variable
      // esté en el entorno del proceso que sh lanza directamente.
      // Combinado con .env.local (escrito arriba) y el campo `env`, esto da
      // tres capas de cobertura para que RESEND_API_KEY siempre esté disponible.
      command: process.env.E2E_PROD
        ? `sh -c 'RESEND_API_KEY=disabled-for-e2e pnpm build && RESEND_API_KEY=disabled-for-e2e pnpm start'`
        : devCmd,
      url: "http://localhost:3000",
      reuseExistingServer: false,
      timeout: process.env.E2E_PROD ? 180_000 : 120_000,
      // `env` como campo de Playwright: capa adicional de seguridad que
      // inyecta el entorno completo + stub al proceso hijo.
      env: webServerEnv,
    },
  }),
});
