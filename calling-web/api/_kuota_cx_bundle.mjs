// backend/src/vercelCallingApp.ts
import express from "express";
import { waitUntil } from "@vercel/functions";
function runBg(promise) {
  const safe = Promise.resolve(promise).catch(() => {});
  if (process.env.VERCEL && typeof waitUntil === "function") {
    try { waitUntil(safe); } catch {}
  }
}

// backend/src/db/client.ts
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
var INT8 = 20;
var NUMERIC = 1700;
var SEARCH_PATH = "payments, public";
async function pgliteDriver(dataDir) {
  const { PGlite } = await import("@electric-sql/pglite");
  const pg = new PGlite(dataDir, {
    parsers: { [INT8]: (v) => Number(v), [NUMERIC]: (v) => Number(v) }
  });
  await pg.waitReady;
  await pg.exec(`SET search_path TO ${SEARCH_PATH}; SET TIME ZONE 'UTC';`);
  const wrap = (q) => ({
    query: (sql, params) => q.query(sql, params),
    exec: async (sql) => {
      await q.exec(sql);
    }
  });
  return {
    kind: "pglite",
    ...wrap(pg),
    transaction: (fn) => pg.transaction((tx) => fn(wrap(tx))),
    close: () => pg.close()
  };
}
function buildPgPoolConfig(url, env = process.env) {
  const isServerless = Boolean(env.VERCEL);
  const isNeonPooler = /-pooler\./i.test(url);
  const max = Math.min(50, Math.max(2, Number(env.KUOTA_PG_POOL_MAX) || (isServerless ? 3 : 10)));
  const connectionTimeoutMillis = Math.min(3e4, Math.max(1e3, Number(env.KUOTA_PG_CONN_TIMEOUT_MS) || 8e3));
  const idleTimeoutMillis = Math.min(3e5, Math.max(5e3, Number(env.KUOTA_PG_IDLE_TIMEOUT_MS) || (isServerless ? 1e4 : 3e4)));
  const statementTimeoutMs = Math.min(12e4, Math.max(1e3, Number(env.KUOTA_PG_STATEMENT_TIMEOUT_MS) || 15e3));
  const lockTimeoutMs = Math.min(6e4, Math.max(500, Number(env.KUOTA_PG_LOCK_TIMEOUT_MS) || 5e3));
  const cleanSearchPath = SEARCH_PATH.replace(/\s+/g, "");
  const cfg = {
    connectionString: url,
    max,
    connectionTimeoutMillis,
    idleTimeoutMillis
  };
  if (!isNeonPooler) {
    cfg.options = `-c search_path=${cleanSearchPath} -c TimeZone=UTC -c statement_timeout=${statementTimeoutMs} -c lock_timeout=${lockTimeoutMs}`;
  }
  if (/sslmode=require|neon\.tech/i.test(url)) {
    cfg.ssl = { rejectUnauthorized: process.env.KUOTA_PG_SSL_NO_VERIFY === "1" ? false : true };
  }
  return cfg;
}
async function pgDriver(url) {
  const { default: pg } = await import("pg");
  pg.types.setTypeParser(INT8, (v) => Number(v));
  pg.types.setTypeParser(NUMERIC, (v) => Number(v));
  const isNeonPooler = /-pooler\./i.test(url);
  const pool = new pg.Pool(buildPgPoolConfig(url));
  if (process.env.VERCEL) {
    try {
      const modName = "@vercel/functions";
      const vf = await import(modName);
      if (typeof vf.attachDatabasePool === "function") vf.attachDatabasePool(pool);
    } catch {
    }
  }
  if (isNeonPooler) {
    pool.on("connect", (client) => {
      void client.query(`SET search_path TO ${SEARCH_PATH}; SET TIME ZONE 'UTC';`).catch(() => {
      });
    });
  }
  pool.on("error", (e) => console.error("[pg-pool]", e.message));
  const fromClient = (c) => ({
    query: (sql, params) => c.query(sql, params),
    exec: async (sql) => {
      await c.query(sql);
    }
  });
  return {
    kind: "pg",
    ...fromClient(pool),
    transaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(fromClient(client));
        await client.query("COMMIT");
        return result;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {
        });
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end()
  };
}
var normalize = (v) => v === void 0 ? null : typeof v === "boolean" ? v ? 1 : 0 : v;
function replaceOutsideQuotes(sql, onToken, pattern) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      const end = sql.indexOf(ch, i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    pattern.lastIndex = i;
    const m = pattern.exec(sql);
    if (m && m.index === i) {
      out += onToken(m[0]);
      i += m[0].length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}
function compile(sql, params) {
  const named = params.length === 1 && params[0] !== null && typeof params[0] === "object" && !Array.isArray(params[0]) && /@\w/.test(sql);
  if (named) {
    const obj = params[0];
    const names = [];
    const text2 = replaceOutsideQuotes(
      sql,
      (tok) => {
        const name = tok.slice(1);
        if (!(name in obj)) throw new Error(`Falta el par\xE1metro @${name}`);
        let idx = names.indexOf(name);
        if (idx === -1) idx = names.push(name) - 1;
        return `$${idx + 1}`;
      },
      /@[A-Za-z_]\w*/y
    );
    return { text: text2, values: names.map((n2) => normalize(obj[n2])) };
  }
  let n = 0;
  const text = replaceOutsideQuotes(sql, () => `$${++n}`, /\?/y);
  if (n !== params.length) throw new Error(`La consulta espera ${n} par\xE1metros y recibi\xF3 ${params.length}`);
  return { text, values: params.map(normalize) };
}
var txStore = new AsyncLocalStorage();
var Db = class {
  constructor(name) {
    this.name = name;
  }
  name;
  driver = null;
  attach(driver) {
    this.driver = driver;
  }
  get kind() {
    return this.need().kind;
  }
  need() {
    if (!this.driver) throw new Error(`Base de datos "${this.name}" sin inicializar (falta initDatabase()).`);
    return this.driver;
  }
  /** La transacción en curso si es de este mismo driver; si no, el pool. */
  executor() {
    const driver = this.need();
    const store = txStore.getStore();
    return store && store.driver === driver ? store.executor : driver;
  }
  async all(sql, ...params) {
    const { text, values } = compile(sql, params);
    return (await this.executor().query(text, values)).rows;
  }
  async get(sql, ...params) {
    return (await this.all(sql, ...params))[0];
  }
  async run(sql, ...params) {
    const { text, values } = compile(sql, params);
    const r = await this.executor().query(text, values);
    return { changes: r.affectedRows ?? r.rowCount ?? 0 };
  }
  prepare(sql) {
    return {
      get: (...p) => this.get(sql, ...p),
      all: (...p) => this.all(sql, ...p),
      run: (...p) => this.run(sql, ...p)
    };
  }
  /** Varias sentencias sin parámetros (migraciones). */
  async exec(sql) {
    await this.executor().exec(sql);
  }
  /** Ejecuta `fn` en una transacción; anidada, se une a la que está en curso. */
  async tx(fn) {
    const driver = this.need();
    const store = txStore.getStore();
    if (store && store.driver === driver) return fn();
    return driver.transaction((executor) => txStore.run({ driver, executor }, fn));
  }
  /** Estilo anterior: `await db.transaction(async () => { ... })()`. */
  transaction(fn) {
    return (...args) => this.tx(() => fn(...args));
  }
  /** Bloqueo exclusivo hasta el fin de la transacción (serializa una sección crítica). */
  async lock(key) {
    await this.run("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", key);
  }
};
var db = new Db("core");
var paymentsDb = new Db("payments");
var drivers = [];
async function connectDatabases() {
  if (drivers.length) return;
  const coreUrl = process.env.DATABASE_URL;
  if (coreUrl) {
    const core = await pgDriver(coreUrl);
    const pay = process.env.PAYMENTS_DATABASE_URL ? await pgDriver(process.env.PAYMENTS_DATABASE_URL) : core;
    db.attach(core);
    paymentsDb.attach(pay);
    drivers.push(core, ...pay === core ? [] : [pay]);
    return;
  }
  if (process.env.NODE_ENV === "production") throw new Error("Falta DATABASE_URL en producci\xF3n.");
  const dir = process.env.KUOTA_PG_DATA ?? path.resolve(process.cwd(), ".pgdata");
  const local = await pgliteDriver(dir === ":memory:" ? void 0 : dir);
  db.attach(local);
  paymentsDb.attach(local);
  drivers.push(local);
}

// backend/src/db/migrate.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path2 from "node:path";
import { fileURLToPath } from "node:url";
function resolveMigrationsDir() {
  const envDir = (process.env.KUOTA_MIGRATIONS_DIR || "").trim();
  if (envDir && fs.existsSync(envDir)) return envDir.endsWith(path2.sep) ? envDir : envDir + path2.sep;
  const localAdjacent = path2.resolve(path2.dirname(fileURLToPath(import.meta.url)), "migrations");
  if (fs.existsSync(localAdjacent)) return localAdjacent + path2.sep;
  return fileURLToPath(new URL("../../migrations/", import.meta.url));
}
async function migrate(target, log = () => {
}) {
  const MIGRATIONS_DIR = resolveMigrationsDir();
  await target.exec(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version TEXT PRIMARY KEY,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_[\w-]+\.sql$/.test(f)).sort();
  for (const file of files) {
    const sql = fs.readFileSync(MIGRATIONS_DIR + file, "utf8");
    const checksum = crypto.createHash("sha256").update(sql).digest("hex");
    await target.tx(async () => {
      await target.lock("kuota:migrations");
      const done = await target.get("SELECT checksum FROM public.schema_migrations WHERE version = ?", file);
      if (done) {
        if (done.checksum !== checksum) throw new Error(`La migraci\xF3n ${file} cambi\xF3 despu\xE9s de aplicarse; crea una migraci\xF3n nueva.`);
        return;
      }
      await target.exec(sql);
      await target.run("INSERT INTO public.schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)", file, checksum, (/* @__PURE__ */ new Date()).toISOString());
      log(`migraci\xF3n aplicada: ${file}`);
    });
  }
}

// backend/src/db/seed.ts
async function seedSunatData() {
  const count = await db.prepare("SELECT count(*) as total FROM sunat_contribuyentes").get();
  if (count.total > 0) return;
  const insert = db.prepare(`
    INSERT INTO sunat_contribuyentes (
      ruc, nombre_razon_social, nombre_comercial, tipo_contribuyente,
      actividad_principal, actividades_secundarias, estado_contribuyente,
      condicion_domicilio, ubigeo, direccion_fiscal, departamento, provincia, distrito
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  await insert.run(
    "20601234567",
    "DISTRIBUIDORA TEXTIL ANDINA S.A.C.",
    "ANDINA TEXTIL",
    "SOCIEDAD ANONIMA CERRADA",
    "4641 - Venta al por mayor de productos textiles, prendas de vestir",
    "4751 - Venta al por menor de hilados y telas; 1410 - Confecci\xF3n de ropa",
    "ACTIVO",
    "HABIDO",
    "150115",
    "Jr. Gamarra 1020 Int. 401",
    "LIMA",
    "LIMA",
    "LA VICTORIA"
  );
  await insert.run(
    "20519482711",
    "CONFECCIONES DON LUCHO & HNOS. S.A.C.",
    "DON LUCHO GAMARRA",
    "SOCIEDAD ANONIMA CERRADA",
    "1410 - Fabricaci\xF3n de prendas de vestir",
    "4641 - Venta al por mayor de textiles; 4771 - Venta de prendas de vestir",
    "ACTIVO",
    "HABIDO",
    "150115",
    "Galer\xEDa Santa Rosa, Tda. 204 - Jr. Gamarra 840",
    "LIMA",
    "LIMA",
    "LA VICTORIA"
  );
  await insert.run(
    "20100041953",
    "ALICORP S.A.A.",
    "ALICORP",
    "SOCIEDAD ANONIMA ABIERTA",
    "1079 - Elaboraci\xF3n de otros productos alimenticios n.c.p.",
    "4630 - Venta al por mayor de alimentos, bebidas y tabaco",
    "ACTIVO",
    "HABIDO",
    "070101",
    "Av. Argentina 4793",
    "CALLAO",
    "CALLAO",
    "CARMEN DE LA LEGUA REYNOSO"
  );
  await insert.run(
    "20100047218",
    "BANCO DE CREDITO DEL PERU",
    "BCP",
    "SOCIEDAD ANONIMA",
    "6419 - Otros tipos de intermediaci\xF3n monetaria",
    "6499 - Otras actividades de servicios financieros",
    "ACTIVO",
    "HABIDO",
    "150101",
    "Jr. Lampa 499",
    "LIMA",
    "LIMA",
    "LIMA"
  );
  await insert.run(
    "20100190797",
    "LECHE GLORIA S.A.",
    "GLORIA",
    "SOCIEDAD ANONIMA",
    "1050 - Elaboraci\xF3n de productos l\xE1cteos",
    "4630 - Venta al por mayor de alimentos y bebidas",
    "ACTIVO",
    "HABIDO",
    "150115",
    "Av. Rep\xFAblica de Panam\xE1 2461",
    "LIMA",
    "LIMA",
    "LA VICTORIA"
  );
  await insert.run(
    "10458923011",
    "MENDOZA QUISPE CARLOS ALBERTO",
    "BODEGA SAN MART\xCDN",
    "PERSONA NATURAL CON NEGOCIO",
    "4711 - Venta al por menor en comercios no especializados con predominio de alimentos",
    "4721 - Venta al por menor de frutas, verduras y l\xE1cteos",
    "ACTIVO",
    "HABIDO",
    "150132",
    "Jr. Los Andes 342",
    "LIMA",
    "LIMA",
    "SAN MARTIN DE PORRES"
  );
  await insert.run(
    "10748392015",
    "RODRIGUEZ SOTO LUIS ENRIQUE",
    "CALZADOS EL ARTESANO",
    "PERSONA NATURAL CON NEGOCIO",
    "4772 - Venta al por menor de calzado y art\xEDculos de cuero",
    "1520 - Fabricaci\xF3n de calzado",
    "ACTIVO",
    "HABIDO",
    "130101",
    "Av. Espa\xF1a 1240",
    "LA LIBERTAD",
    "TRUJILLO",
    "TRUJILLO"
  );
  await insert.run(
    "20481920381",
    "INVERSIONES & SERVICIOS EL ROBLE E.I.R.L.",
    "EL ROBLE CONSTRUCCI\xD3N",
    "EMPRESA INDIVIDUAL DE RESP. LTDA",
    "4100 - Construcci\xF3n de edificios",
    "4330 - Terminaci\xF3n y acabado de edificios",
    "SUSPENSION TEMPORAL",
    "NO HABIDO",
    "150103",
    "Av. Grau 520",
    "LIMA",
    "LIMA",
    "ATE"
  );
  await insert.run(
    "20392817263",
    "COMERCIALIZADORA DEL CENTRO S.R.L.",
    "EL CENTRO MAYORISTA",
    "SOCIEDAD COMERCIAL DE RESP. LTDA.",
    "4690 - Venta al por mayor no especializada",
    "4719 - Otras actividades de venta al por menor",
    "ACTIVO",
    "NO HALLADO",
    "150113",
    "Jr. Jun\xEDn 890",
    "LIMA",
    "LIMA",
    "JESUS MARIA"
  );
}
async function seedData() {
  const count = await db.prepare("SELECT count(*) as total FROM credit_levels").get();
  if (count.total > 0) return;
  const insertLevel = db.prepare(`
    INSERT INTO credit_levels (level, name, down_payment_pct, max_line_cents, promote_after_on_time)
    VALUES (?, ?, ?, ?, ?)
  `);
  await insertLevel.run(1, "Brote", 50, 14e4, 3);
  await insertLevel.run(2, "Ra\xEDz", 40, 35e4, 3);
  await insertLevel.run(3, "Tallo", 30, 7e5, 3);
  await insertLevel.run(4, "Rama", 20, 12e5, 3);
  await insertLevel.run(5, "Fruto", 10, 2e6, 3);
  await insertLevel.run(6, "Cosecha", 0, 35e5, 3);
  if (process.env.NODE_ENV === "production") return;
  const insertPromo = db.prepare(`
    INSERT INTO promotions (id, category, tag, headline, discount_pct, partner_name, description, condition, ends_in_days)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  await insertPromo.run("promo_01", "FASHION", "Textil", "30% dcto en inicial", 30, "Comercios Gamarra", "Aplica en rollos de lino y algod\xF3n pima, hasta 3 cuotas.", "V\xE1lido para compras mayores a S/ 200", 7);
  await insertPromo.run("promo_02", "FOOD", "Alimentos", "0% de inter\xE9s", 0, "Red de Bodegas", "Compra abarrotes al por mayor y financia con Kuota QR sin comisiones extra.", "Solo pago puntual", 5);
  await insertPromo.run("promo_03", "FOOTWEAR", "Calzado", "Paga en 60 d\xEDas", 0, "Fabricantes Trujillanos", "Cuotas quincenales diferidas para abastecimiento de temporada escolar.", "Nivel 2 en adelante", 10);
  const insertUser = db.prepare(`
    INSERT INTO users (id, phone, role, status, first_name, last_name)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  await insertUser.run("usr_carlos", "+51987654321", "MERCHANT", "ACTIVE", "Carlos", "Mendoza");
  const insertMerchant = db.prepare(`
    INSERT INTO merchant_profiles (id, user_id, business_name, ruc, ruc_verified, category, seniority_range, tier_hint, address, district, city)
    VALUES (?, ?, ?, ?, TRUE, ?, ?, ?, ?, ?, ?)
  `);
  await insertMerchant.run("mer_carlos", "usr_carlos", "Confecciones Carlos & Hnos.", "10458923011", "FASHION", "CONSOLIDATED", "EXTENDED_ELIGIBLE", "Jr. Gamarra 1020 Int. 302", "La Victoria", "Lima");
  const insertLine = db.prepare(`
    INSERT INTO credit_lines (id, merchant_id, level, total_limit_cents, used_cents, consecutive_on_time, status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  await insertLine.run("line_carlos", "mer_carlos", 1, 14e4, 11800, 1, "ACTIVE");
  const insertScore = db.prepare(`
    INSERT INTO credit_scores (merchant_id, score, level)
    VALUES (?, ?, ?)
  `);
  await insertScore.run("mer_carlos", 720, 1);
  const insertProvUser = db.prepare(`
    INSERT INTO users (id, phone, role, status, first_name, last_name)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  await insertProvUser.run("usr_donlucho", "+51984521893", "PROVIDER", "ACTIVE", "Lucho", "Quispe");
  const insertProv = db.prepare(`
    INSERT INTO provider_profiles (id, user_id, ruc, legal_name, category, seniority_range, kyc_status, fee_bps)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  await insertProv.run("prov_donlucho", "usr_donlucho", "20519482711", "Confecciones Don Lucho & Hnos. S.A.C.", "TEXTILES", "GT_3Y", "APPROVED", 100);
  await db.prepare(`UPDATE provider_profiles SET qr_code = ? WHERE id = ?`).run("KUOTA-PROV-DONLUCHO-01", "prov_donlucho");
  const insertProvLoc = db.prepare(`
    INSERT INTO provider_locations (id, provider_id, is_primary, lat, lng, source, address_line, district, city)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  await insertProvLoc.run("loc_donlucho", "prov_donlucho", 1, -12.0645, -77.0142, "GPS", "Galer\xEDa Santa Rosa, Tda. 204 - Jr. Gamarra 840", "La Victoria", "Lima");
  const insertPurchase = db.prepare(`
    INSERT INTO credit_purchases (id, merchant_id, line_id, provider_id, plan_code, total_cents, down_payment_pct, down_payment_cents, financed_cents, installments_count, status, receipt_number, issued_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  await insertPurchase.run("pur_active_01", "mer_carlos", "line_carlos", "prov_donlucho", "KUOTA_3X", 23600, 50, 11800, 11800, 3, "ACTIVE_ON_TIME", "KQ-REC-8921-PE", "2026-10-24");
  const insertInst = db.prepare(`
    INSERT INTO installments (id, purchase_id, number, amount_cents, principal_cents, interest_cents, due_date, status, paid_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  await insertInst.run("inst_01", "pur_active_01", 1, 4326, 3933, 393, "2026-10-31", "PAID", "2026-10-31 10:15:00");
  await insertInst.run("inst_02", "pur_active_01", 2, 4326, 3933, 393, "2026-11-07", "PENDING", null);
  await insertInst.run("inst_03", "pur_active_01", 3, 4326, 3934, 392, "2026-11-21", "PENDING", null);
  const insertProd = db.prepare(`
    INSERT INTO products (id, merchant_id, name, price_cents, is_frequent, sort_order)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  await insertProd.run("prod_01", "mer_carlos", "Blusa de lino italiana", 4500, 1, 1);
  await insertProd.run("prod_02", "mer_carlos", "Polo Pima Oversize 24/1", 3500, 1, 2);
  await insertProd.run("prod_03", "mer_carlos", "Pantal\xF3n drill confort", 6800, 0, 3);
}

// backend/src/security/crypto.ts
import crypto3 from "crypto";

// backend/src/security/config.ts
import crypto2 from "crypto";
import fs2 from "fs";
import path3 from "path";
var isProd = process.env.NODE_ENV === "production";
var SECRET_ENV = {
  linkSigningKey: "KUOTA_LINK_SIGNING_KEY",
  webhookSecret: "KUOTA_WEBHOOK_SECRET",
  sessionSecret: "KUOTA_SESSION_SECRET",
  pinPepper: "KUOTA_PIN_PEPPER",
  adminToken: "KUOTA_ADMIN_TOKEN"
};
function loadSecrets() {
  const out = {};
  const missing = [];
  for (const [key, env] of Object.entries(SECRET_ENV)) {
    const value = process.env[env];
    if (value && value.length >= 32) out[key] = value;
    else missing.push(key);
  }
  if (missing.length === 0) return out;
  if (isProd) {
    throw new Error(
      `Faltan secretos (m\xEDnimo 32 caracteres): ${missing.map((k) => SECRET_ENV[k]).join(", ")}`
    );
  }
  const file = process.env.KUOTA_DEV_SECRETS_FILE || path3.resolve(process.cwd(), ".dev-secrets.json");
  let stored = {};
  try {
    stored = JSON.parse(fs2.readFileSync(file, "utf8"));
  } catch {
    stored = {};
  }
  let changed = false;
  for (const key of missing) {
    if (!stored[key]) {
      stored[key] = crypto2.randomBytes(32).toString("base64url");
      changed = true;
    }
    out[key] = stored[key];
  }
  if (changed) fs2.writeFileSync(file, JSON.stringify(stored, null, 2) + "\n", { mode: 384 });
  return out;
}
var secrets = loadSecrets();
function intEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
function liveGateway() {
  const url = process.env.KUOTA_360PAY_BASE_URL || "https://sandbox.api.360pay.pe/v1";
  return !!process.env.KUOTA_360PAY_API_KEY && !/sandbox|localhost|127\.0\.0\.1/i.test(url);
}
var DEV_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost", "capacitor://localhost"];
var config = {
  isProd,
  /** Comisión por cobro en puntos básicos (100 = 1 %). Configurable con KUOTA_FEE_BPS hasta cerrar el tarifario con 360pay. */
  feeBps: Math.min(intEnv("KUOTA_FEE_BPS", 100), 1e3),
  /** Simulador de 360pay (pago del cliente): solo fuera de producción. */
  // En producción solo con KUOTA_SANDBOX=1 explícito (fase de pruebas sin pasarela real):
  // mientras esté activo, cualquiera con el código de un link puede marcarlo como pagado.
  // Nunca con la pasarela de 360pay de producción conectada: el simulador permitiría marcar cobros reales como pagados.
  sandboxEnabled: isProd ? process.env.KUOTA_SANDBOX === "1" && !liveGateway() : process.env.KUOTA_SANDBOX !== "0",
  /** Base pública de la página de pago a la que apunta el link y el QR. */
  payBaseUrl: (process.env.KUOTA_PAY_BASE_URL || "https://kuota-studio.vercel.app/pay").replace(/\/+$/, ""),
  // El APK carga la app desde https://localhost (WebView con esquema https): ese origen se acepta
  // salvo que se deshabilite explícitamente con KUOTA_ALLOW_APK_ORIGIN=0 (ej. solo web).
  corsOrigins: [
    .../* @__PURE__ */ new Set([
      ...(process.env.KUOTA_CORS_ORIGINS || DEV_ORIGINS.join(",")).split(","),
      ...process.env.KUOTA_ALLOW_APK_ORIGIN === "0" ? [] : ["https://localhost"]
    ])
  ].map((s) => s.trim()).filter(Boolean),
  /** Ventana anti-repetición de webhooks (igual que el sandbox de 360pay). */
  webhookToleranceSec: 300,
  sessionTtlSec: intEnv("KUOTA_SESSION_TTL_SEC", 15 * 60),
  stepUpTtlSec: 120,
  pinMaxAttempts: isProd ? 5 : process.env.NODE_ENV === "test" ? 5 : 999,
  // Unificado (APK-069 / A7): 5 intentos fallidos bloquean 5 minutos.
  pinLockMinutes: isProd ? 5 : process.env.NODE_ENV === "test" ? 5 : 0,
  /** Enfriamiento tras vincular un dispositivo nuevo o cambiar el PIN. */
  cooldownHours: 24,
  cooldownFactor: 0.25,
  /** Espera para que una subida de límites entre en vigor. */
  limitRaiseDelayHours: 24,
  linkTtlHours: 48,
  /**
   * Plazo estimado de liquidación al proveedor (48 horas por defecto).
   * PENDIENTE DE VALIDAR CON 360PAY: confirmar plazo contractual definitivo y si el cómputo
   * es en horas hábiles (BUSINESS_HOURS) o horas calendario (CALENDAR_HOURS).
   */
  settlementEstimatedHours: intEnv("KUOTA_SETTLEMENT_ESTIMATED_HOURS", 48),
  settlementCalendarMode: process.env.KUOTA_SETTLEMENT_CALENDAR_MODE || "PENDING_360_VALIDATION",
  /**
   * Ventana configurable en sandbox para simular las 48 horas previstas de liquidación
   * (por defecto 5 minutos = 300_000 ms). Solo aplica fuera de producción y sobre datos de prueba.
   */
  sandboxSettlementWindowMs: intEnv("KUOTA_SETTLEMENT_WINDOW_MS", 5 * 60 * 1e3),
  /** Topes que impone 360pay: siempre se aplica el más restrictivo. */
  partnerLimits: {
    perTxCents: intEnv("KUOTA_PARTNER_MAX_TX_CENTS", 1e6),
    dailyCents: intEnv("KUOTA_PARTNER_MAX_DAILY_CENTS", 5e6),
    dailyCount: intEnv("KUOTA_PARTNER_MAX_DAILY_COUNT", 500)
  },
  /**
   * Openpay (https://github.com/open-pay) — pasarela para confirmar enganches.
   * Sin OPENPAY_MERCHANT_ID: modo mock (sandbox local); el webhook /sandbox/openpay/pay
   * simula la confirmación. En producción se recomienda pasar las tres variables.
   */
  openpay: {
    merchantId: process.env.OPENPAY_MERCHANT_ID ?? "",
    privateKey: process.env.OPENPAY_PRIVATE_KEY ?? "",
    /** false = producción Openpay (sandbox.openpay.pe → api.openpay.pe). */
    isSandbox: process.env.OPENPAY_IS_SANDBOX !== "false"
  }
};

// backend/src/security/crypto.ts
function randomToken(bytes = 16) {
  return crypto3.randomBytes(bytes).toString("base64url");
}
function randomId(prefix, bytes = 10) {
  return `${prefix}_${crypto3.randomBytes(bytes).toString("hex")}`;
}
function hmac(key, data, encoding = "hex") {
  return crypto3.createHmac("sha256", key).update(data).digest(encoding);
}
function sha256Hex(data) {
  return crypto3.createHash("sha256").update(data).digest("hex");
}
function decryptSecret(stored) {
  if (!stored || !stored.startsWith("v1:")) return null;
  const parts = stored.split(":");
  if (parts.length !== 4) return null;
  try {
    const key = crypto3.createHash("sha256").update(`${secrets.sessionSecret}:kuota-secret-v1`).digest();
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const enc = Buffer.from(parts[3], "base64url");
    const decipher = crypto3.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}
function safeEqual(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto3.timingSafeEqual(ab, bb);
}
var SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
function peppered(pin) {
  return crypto3.createHmac("sha256", secrets.pinPepper).update(pin).digest();
}
function scryptAsync(password, salt, keylen, options) {
  return new Promise((resolve, reject) => {
    crypto3.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}
async function hashPin(pin) {
  const salt = crypto3.randomBytes(16);
  const hash = await scryptAsync(peppered(pin), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), hash.toString("base64url")].join("$");
}

// backend/src/security/riskRules.ts
var DEFAULT_RULES = [
  { id: "list_black", context: "ANY", action: "BLOCK", params: {}, description: "Comercio, dispositivo o IP en lista negra" },
  { id: "list_gray", context: "ANY", action: "REVIEW", params: {}, description: "Comercio, dispositivo o IP en lista gris" },
  {
    id: "high_amount",
    context: "LINK_CREATE",
    action: "STEP_UP",
    params: {},
    description: "Monto igual o mayor al umbral de confirmaci\xF3n del nivel del comercio"
  },
  {
    id: "amount_vs_history",
    context: "LINK_CREATE",
    action: "STEP_UP",
    params: { multiplier: 5, min_paid: 3, lookback_days: 90 },
    description: "Monto mayor a N veces el promedio cobrado por el comercio"
  },
  {
    id: "link_velocity_review",
    context: "LINK_CREATE",
    action: "REVIEW",
    params: { window_min: 10, max_links: 10 },
    description: "Muchos links creados en pocos minutos"
  },
  {
    id: "link_velocity_block",
    context: "LINK_CREATE",
    action: "BLOCK",
    params: { window_min: 10, max_links: 25 },
    description: "R\xE1faga de links propia de automatizaci\xF3n o abuso"
  },
  {
    id: "new_merchant_volume",
    context: "LINK_CREATE",
    action: "REVIEW",
    params: { max_age_days: 7, daily_cents: 15e4 },
    description: "Comercio nuevo con volumen repentino en el d\xEDa"
  },
  {
    id: "structuring",
    context: "LINK_CREATE",
    action: "REVIEW",
    params: { window_min: 60, min_links: 3, pct_of_limit: 90 },
    description: "Cobros fraccionados justo debajo del l\xEDmite por operaci\xF3n"
  },
  {
    id: "unpaid_spike",
    context: "LINK_CREATE",
    action: "STEP_UP",
    params: { max_active_unpaid: 15 },
    description: "Pico de links activos sin pagar"
  },
  {
    id: "night_high_amount",
    context: "LINK_CREATE",
    action: "STEP_UP",
    params: { from_hour: 0, to_hour: 5, min_cents: 2e4 },
    description: "Monto alto en horario inusual (madrugada en Lima)"
  },
  {
    id: "device_cooldown",
    context: "LINK_CREATE",
    action: "STEP_UP",
    params: { min_cents: 1e4 },
    description: "Dispositivo reci\xE9n vinculado o PIN reci\xE9n cambiado"
  },
  {
    id: "shared_device",
    context: "LINK_CREATE",
    action: "REVIEW",
    params: { max_merchants: 2 },
    description: "Un mismo dispositivo opera varios comercios"
  },
  {
    id: "card_testing",
    context: "PAY_ATTEMPT",
    action: "BLOCK",
    params: { window_min: 10, max_failed: 5 },
    description: "Intentos de pago fallidos repetidos (prueba de tarjetas robadas)"
  },
  {
    id: "payer_velocity",
    context: "PAY_ATTEMPT",
    action: "BLOCK",
    params: { window_min: 10, max_attempts: 20 },
    description: "Un mismo pagador intenta demasiados pagos en poco tiempo"
  }
];

// backend/src/security/schema.ts
var DEMO_MERCHANT_PIN = process.env.KUOTA_DEMO_PIN || "482915";
async function seedSecurity() {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  for (const rule of DEFAULT_RULES) {
    await paymentsDb.run(
      `INSERT INTO risk_rules (id, context, description, action, params_json, enabled, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?) ON CONFLICT (id) DO NOTHING`,
      rule.id,
      rule.context,
      rule.description,
      rule.action,
      JSON.stringify(rule.params),
      now
    );
  }
  for (const name of ["LINK_CREATE", "PUBLIC_PAY", "WEBHOOK_PROCESSING"]) {
    await paymentsDb.run("INSERT INTO feature_flags (name, enabled, updated_at) VALUES (?, 1, ?) ON CONFLICT (name) DO NOTHING", name, now);
  }
  if (!isProd && await paymentsDb.get("SELECT 1 FROM merchant_profiles WHERE id = 'mer_carlos'")) {
    await paymentsDb.run(
      "INSERT INTO merchant_credentials (merchant_id, pin_hash, pin_updated_at) VALUES ('mer_carlos', ?, ?) ON CONFLICT (merchant_id) DO NOTHING",
      await hashPin(DEMO_MERCHANT_PIN),
      now
    );
  }
}

// backend/src/db/database.ts
async function initDatabase() {
  await connectDatabases();
  if (process.env.KUOTA_AUTO_MIGRATE !== "0") await migrate(db, (m) => console.log(m));
  await seedData();
  if (process.env.NODE_ENV !== "production") await seedSunatData();
  await seedSecurity();
}

// backend/src/routes/calling.routes.ts
import crypto6 from "node:crypto";
import fs3 from "node:fs";
import path4 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
import { Router } from "express";

// backend/src/security/audit.ts
var GENESIS = "0".repeat(64);
var HMAC_GENESIS = "h:" + "0".repeat(62);
var REDACT = /* @__PURE__ */ new Set(["pin", "current_pin", "new_pin", "access_token", "step_up_token", "token", "secret"]);
function redact(details) {
  if (!details) return null;
  const clean = Object.fromEntries(Object.entries(details).map(([k, v]) => [k, REDACT.has(k) ? "[redacted]" : v]));
  return JSON.stringify(clean);
}
function rowHash(r) {
  return sha256Hex(
    JSON.stringify([r.ts, r.actor_type, r.actor_id, r.action, r.target, r.result, r.ip, r.device_id, r.details_json, r.prev_hash])
  );
}
function rowHmac(r, prevHmacHash) {
  return hmac(
    secrets.sessionSecret,
    JSON.stringify([r.ts, r.actor_type, r.actor_id, r.action, r.target, r.result, r.ip, r.device_id, r.details_json, r.prev_hash, prevHmacHash])
  );
}
var append = async (entry) => {
  await paymentsDb.lock("kuota:audit-chain");
  const tail = await paymentsDb.prepare("SELECT hash, hmac_hash FROM audit_log ORDER BY seq DESC LIMIT 1").get();
  const prev = tail?.hash ?? GENESIS;
  const prevHmac = tail?.hmac_hash ?? HMAC_GENESIS;
  const row = {
    ts: (/* @__PURE__ */ new Date()).toISOString(),
    actor_type: entry.actorType,
    actor_id: entry.actorId ?? null,
    action: entry.action,
    target: entry.target ?? null,
    result: entry.result,
    ip: entry.ip ?? null,
    device_id: entry.deviceId ?? null,
    details_json: redact(entry.details),
    prev_hash: prev,
    prev_hmac_hash: prevHmac
  };
  const hash = rowHash(row);
  const hmacHash = rowHmac(row, prevHmac);
  await paymentsDb.prepare(`
    INSERT INTO audit_log (ts, actor_type, actor_id, action, target, result, ip, device_id, details_json, prev_hash, hash, hmac_hash, prev_hmac_hash)
    VALUES (@ts, @actor_type, @actor_id, @action, @target, @result, @ip, @device_id, @details_json, @prev_hash, @hash, @hmac_hash, @prev_hmac_hash)
  `).run({ ...row, hash, hmac_hash: hmacHash });
};
async function audit(entry) {
  await paymentsDb.transaction(append)(entry);
}

// backend/src/security/http.ts
function fail(res, status, code, message, extra = {}) {
  return res.status(status).json({ error: { code, message, ...extra } });
}
function clientIp(req) {
  return (req.ip || req.socket.remoteAddress || "unknown").replace(/^::ffff:/, "");
}
function headerString(req, name) {
  const v = req.headers[name.toLowerCase()];
  return typeof v === "string" ? v : void 0;
}

// backend/src/security/time.ts
var nowIso = (now = /* @__PURE__ */ new Date()) => now.toISOString();
var addMinutes = (date, minutes) => new Date(date.getTime() + minutes * 6e4);
var addHours = (date, hours) => addMinutes(date, hours * 60);
function formatSoles(cents) {
  return `S/ ${(cents / 100).toLocaleString("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// backend/src/security/guards.ts
function safeEqualToken(candidate, expected) {
  if (!candidate || !expected) return false;
  return safeEqual(sha256Hex(candidate), sha256Hex(expected));
}
function requireAdmin(adminToken) {
  return (req, res, next) => {
    const header = headerString(req, "authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) return fail(res, 401, "ADMIN_REQUIRED", "Credencial de operaciones requerida.");
    const opsToken = process.env.KUOTA_ADMIN_OPS_TOKEN ?? "";
    const readToken = process.env.KUOTA_ADMIN_READ_TOKEN ?? "";
    let role = null;
    if (safeEqualToken(token, adminToken)) role = "SUPER";
    else if (opsToken && safeEqualToken(token, opsToken)) role = "OPS";
    else if (readToken && safeEqualToken(token, readToken)) role = "READ";
    if (!role) return fail(res, 401, "ADMIN_REQUIRED", "Credencial de operaciones requerida.");
    if (role === "READ" && req.method !== "GET" && req.path !== "/reconciliation/scheduled") {
      return fail(res, 403, "ADMIN_ROLE_FORBIDDEN", "Este token es de solo lectura.");
    }
    const actorHeader = headerString(req, "x-admin-actor")?.trim();
    const actorId = actorHeader && /^[A-Za-z0-9_.@-]{2,60}$/.test(actorHeader) ? actorHeader : `${role.toLowerCase()}:${sha256Hex(token).slice(0, 8)}`;
    req.admin = { role, actorId };
    next();
  };
}

// backend/src/security/pricing.ts
var IGV_BPS = 1800;
var MIN_FEE_CENTS = 450;
function computeFees(amountCents, feeBps = config.feeBps) {
  const base = Math.max(Math.ceil(amountCents * feeBps / 1e4), MIN_FEE_CENTS);
  const igv = Math.ceil(base * IGV_BPS / 1e4);
  const fee = base + igv;
  return { base, igv, fee, net: amountCents - fee };
}

// backend/src/integrations/messaging.ts
import crypto4 from "node:crypto";
var META_GRAPH_VERSION = process.env.WHATSAPP_API_VERSION || "v21.0";
function sanitizeMetaAccessToken(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') || s.startsWith("'") && s.endsWith("'")) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/^authorization\s*:\s*/i, "").replace(/^bearer\s+/i, "");
  s = s.replace(/\s+/g, "");
  return s;
}
function humanizeMetaError(rawMessage, code, subcode) {
  const msg = (rawMessage || "").trim();
  const lower = msg.toLowerCase();
  if (lower.includes("cannot parse access token")) {
    return "Access Token mal formado. Copia el \xABToken de acceso\xBB que empieza con EAA\u2026 en Meta for Developers \u2192 WhatsApp \u2192 Configuraci\xF3n de la API (no pegues el Verify Token, el App Secret ni la palabra Bearer).";
  }
  if (code === 190 && (subcode === 463 || lower.includes("expired"))) {
    return "Tu Access Token temporal de Meta expir\xF3 (dura 24 h). Genera uno nuevo en Meta for Developers \u2192 WhatsApp \u2192 Configuraci\xF3n de la API o crea un token permanente de Usuario del Sistema.";
  }
  if (code === 190 || lower.includes("invalid oauth access token") || lower.includes("error validating access token")) {
    return "Meta rechaz\xF3 el Access Token (c\xF3digo 190). Verifica que copiaste completo el token \xABEAA\u2026\xBB de tu app en Meta for Developers \u2192 WhatsApp \u2192 Configuraci\xF3n de la API.";
  }
  if (code === 131030 || lower.includes("not in allowed list")) {
    return "Tu n\xFAmero destino a\xFAn no est\xE1 autorizado en el n\xFAmero de pruebas de Meta (#131030). Agr\xE9galo en Meta for Developers \u2192 WhatsApp \u2192 Configuraci\xF3n de la API \u2192 \xABPara\xBB \u2192 Administrar lista de n\xFAmeros.";
  }
  if (code === 131047 || lower.includes("re-engagement") || lower.includes("more than 24 hours")) {
    return "Ventana de 24 h cerrada (#131047). Escribe primero \xABHola\xBB desde tu WhatsApp al n\xFAmero del bot o prueba enviando la plantilla hello_world.";
  }
  if (code === 131026 || lower.includes("undeliverable")) {
    return "WhatsApp no pudo entregar el mensaje (#131026). Verifica que el n\xFAmero tenga WhatsApp activo y est\xE9 autorizado en Meta.";
  }
  if (code === 100 && (lower.includes("does not exist") || lower.includes("unsupported") || lower.includes("missing permissions"))) {
    return "El Phone Number ID no existe o no coincide con este Access Token (#100). Copia el \xABIdentificador de n\xFAmero de tel\xE9fono\xBB exacto desde Meta for Developers \u2192 WhatsApp \u2192 Configuraci\xF3n de la API.";
  }
  return msg || "Meta Cloud API devolvi\xF3 un error al procesar la solicitud.";
}
var normalizeE164 = (phone) => {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 9 && digits.startsWith("9")) return `51${digits}`;
  if (digits.length === 11 && digits.startsWith("51")) return digits;
  return digits;
};
function resolveMetaCredentials(creds) {
  const phoneNumberId = (creds?.phoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
  const accessToken = sanitizeMetaAccessToken(creds?.accessToken || process.env.WHATSAPP_ACCESS_TOKEN || "");
  if (!phoneNumberId || !accessToken) return null;
  return { phoneNumberId, accessToken };
}
async function postMetaMessages(payload, creds) {
  const resolved = resolveMetaCredentials(creds);
  if (!resolved) {
    return { delivered: true, provider: "SANDBOX", message_id: `wamid.sbx_${Date.now()}_${crypto4.randomBytes(4).toString("hex")}` };
  }
  if (process.env.NODE_ENV === "test" && resolved.accessToken.startsWith("EAATEST_")) {
    return { delivered: true, provider: "META_WHATSAPP", message_id: `wamid.test_${Date.now()}_${crypto4.randomBytes(4).toString("hex")}` };
  }
  try {
    const res = await fetch(`https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(resolved.phoneNumberId)}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resolved.accessToken}`,
        "Content-Type": "application/json"
      },
      signal: AbortSignal.timeout(8e3),
      body: JSON.stringify({
        messaging_product: "whatsapp",
        ...payload
      })
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const code = typeof json?.error?.code === "number" ? json.error.code : void 0;
      const subcode = typeof json?.error?.error_subcode === "number" ? json.error.error_subcode : void 0;
      const raw = typeof json?.error?.message === "string" ? json.error.message : `HTTP ${res.status}`;
      return {
        delivered: false,
        provider: "META_WHATSAPP",
        error: humanizeMetaError(raw, code, subcode),
        error_code: code,
        raw_error: raw
      };
    }
    return { delivered: true, provider: "META_WHATSAPP", message_id: json?.messages?.[0]?.id };
  } catch (e) {
    return { delivered: false, provider: "META_WHATSAPP", error: e?.message || "Network error" };
  }
}
async function sendWhatsAppText(toPhone, body, creds) {
  const to = normalizeE164(toPhone);
  return postMetaMessages(
    {
      recipient_type: "individual",
      to,
      type: "text",
      text: { preview_url: true, body: body.slice(0, 4e3) }
    },
    creds
  );
}

// backend/src/integrations/openwa.ts
var normalizeDigits = (phone) => {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 9 && digits.startsWith("9")) return `51${digits}`;
  if (digits.length === 11 && digits.startsWith("51")) return digits;
  return digits;
};
function resolveOpenWaGateway(cfg) {
  const customUrl = typeof cfg?.openwa_base_url === "string" ? cfg.openwa_base_url.trim().replace(/\/+$/, "") : "";
  const customKey = cfg?.openwa_api_key_enc ? decryptSecret(String(cfg.openwa_api_key_enc)) : null;
  if (customUrl && customKey) {
    return { baseUrl: customUrl, apiKey: customKey, source: "MERCHANT" };
  }
  const platUrl = (process.env.OPENWA_BASE_URL || "").trim().replace(/\/+$/, "");
  const platKey = (process.env.OPENWA_API_KEY || "").trim();
  if (platUrl && platKey) {
    return { baseUrl: platUrl, apiKey: platKey, source: "PLATFORM" };
  }
  return null;
}
var isTestMock = (gw) => process.env.NODE_ENV === "test" && gw.baseUrl === "http://openwa.test";
function humanizeOpenWaError(raw, fallback = "No pudimos completar la acci\xF3n en WhatsApp. Int\xE9ntalo nuevamente.") {
  const text = String(raw || "").trim();
  if (!text) return fallback;
  if (/could not be claimed for the start/i.test(text)) {
    return "Tu sesi\xF3n de WhatsApp ya se est\xE1 iniciando. Espera 3 segundos y vuelve a intentarlo.";
  }
  if (/database could not serve the request|database or disk is full|sqlite_full|sqliteerror/i.test(text)) {
    return "El servicio de WhatsApp est\xE1 liberando espacio o reiniciando su base de datos. Espera unos segundos y vuelve a intentar.";
  }
  if (/session is not (?:ready|connected)|not connected/i.test(text)) {
    return "Tu WhatsApp a\xFAn se est\xE1 reconectando. Espera unos segundos y vuelve a probar.";
  }
  return text;
}
async function openWaFetch(gw, apiPath, init = {}) {
  const url = `${gw.baseUrl}${apiPath.startsWith("/") ? apiPath : `/${apiPath}`}`;
  try {
    const res = await fetch(url, {
      method: init.method || "GET",
      headers: {
        "X-API-Key": gw.apiKey,
        ...init.body !== void 0 ? { "Content-Type": "application/json" } : {}
      },
      redirect: gw.source === "MERCHANT" ? "error" : "follow",
      signal: AbortSignal.timeout(init.timeoutMs ?? 12e3),
      body: init.body !== void 0 ? JSON.stringify(init.body) : void 0
    });
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      const msg = (Array.isArray(json?.message) ? json.message.join(", ") : json?.message) || json?.error?.message || json?.error || `HTTP ${res.status}`;
      const rawError = String(msg);
      return { ok: false, status: res.status, data: json, rawError, error: humanizeOpenWaError(rawError) };
    }
    return { ok: true, status: res.status, data: json };
  } catch (e) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: `No pudimos conectar con el servidor OpenWA (${e?.message || "Error de red"}).`
    };
  }
}
var botEchoCache = /* @__PURE__ */ new Map();
function recordBotOutboundEcho(sessionId, toPhone, text) {
  const digits = normalizeDigits(toPhone);
  const key = `${sessionId}:${digits}`;
  botEchoCache.set(key, { textPrefix: text.trim().slice(0, 60), ts: Date.now() });
  if (botEchoCache.size > 400) {
    const cutoff = Date.now() - 25e3;
    for (const [k, v] of botEchoCache.entries()) {
      if (v.ts < cutoff) botEchoCache.delete(k);
    }
  }
}
async function openWaSendText(gw, sessionId, toPhone, text) {
  const digits = normalizeDigits(toPhone);
  recordBotOutboundEcho(sessionId, digits, text);
  if (isTestMock(gw)) {
    return {
      delivered: true,
      provider: "OPENWA",
      message_id: `true_${digits}@c.us_OWA${Date.now()}`
    };
  }
  const res = await openWaFetch(gw, `/api/sessions/${encodeURIComponent(sessionId)}/messages/send-text`, {
    method: "POST",
    body: {
      chatId: `${digits}@c.us`,
      text: text.slice(0, 4096),
      linkPreview: true
    }
  });
  if (!res.ok) {
    return {
      delivered: false,
      provider: "OPENWA",
      error: res.error || `OpenWA error HTTP ${res.status}`
    };
  }
  return {
    delivered: true,
    provider: "OPENWA",
    message_id: typeof res.data?.messageId === "string" ? res.data.messageId : void 0
  };
}

// backend/src/services/agentMessaging.service.ts
function requestOrigin(req) {
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.get("host") || "kuota-studio.vercel.app").split(",")[0].trim();
  return `${proto}://${host}`;
}
function merchantMetaCreds(cfg) {
  if (!cfg?.meta_phone_number_id || !cfg?.meta_access_token_enc) return void 0;
  const tok = decryptSecret(String(cfg.meta_access_token_enc));
  if (!tok) return void 0;
  return { phoneNumberId: String(cfg.meta_phone_number_id), accessToken: tok };
}
function merchantOpenWaReady(cfg) {
  if (!cfg?.openwa_session_id || cfg?.openwa_status !== "ready") return null;
  const gw = resolveOpenWaGateway(cfg);
  if (!gw) return null;
  return { gw, sessionId: String(cfg.openwa_session_id) };
}
async function sendMerchantWhatsAppText(cfg, toPhone, text) {
  const owa = merchantOpenWaReady(cfg);
  if (owa && (cfg?.wa_provider !== "META_CLOUD" || !merchantMetaCreds(cfg))) {
    return openWaSendText(owa.gw, owa.sessionId, toPhone, text);
  }
  return sendWhatsAppText(toPhone, text, merchantMetaCreds(cfg));
}

// backend/src/calling/telephonyGateway.ts
import crypto5 from "node:crypto";

// backend/src/calling/carrierRouter.ts
var FAILURE_THRESHOLD = Math.max(2, Number(process.env.KUOTA_CX_CB_FAILURE_THRESHOLD) || 3);
var COOLDOWN_MS = Math.max(1e4, Number(process.env.KUOTA_CX_CB_COOLDOWN_MS) || 45e3);
var trunkStats = /* @__PURE__ */ new Map();
function getOrCreateStats(trunk) {
  let st = trunkStats.get(trunk);
  if (!st) {
    st = {
      consecutiveFailures: 0,
      totalAttempts: 0,
      totalSuccesses: 0,
      totalFailures: 0,
      totalLatencyMs: 0,
      openedUntilMs: 0,
      lastError: null,
      lastUsedAt: null
    };
    trunkStats.set(trunk, st);
  }
  return st;
}
function getConfiguredTrunkChain(preferredTrunk, env = process.env) {
  const primary = (preferredTrunk || env.ASTERISK_SIP_TRUNK || "peru-sip-trunk").trim();
  const fallbacks = (env.ASTERISK_SIP_FALLBACK_TRUNKS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const unique = [];
  for (const t of [primary, ...fallbacks]) {
    if (t && !unique.includes(t)) unique.push(t);
  }
  return unique.length > 0 ? unique : ["peru-sip-trunk"];
}
function getCircuitState(trunk, nowMs = Date.now()) {
  const st = getOrCreateStats(trunk);
  if (st.openedUntilMs > nowMs) return "OPEN";
  if (st.openedUntilMs > 0 && st.openedUntilMs <= nowMs) return "HALF_OPEN";
  return "CLOSED";
}
function selectOrderedTrunksForCall(preferredTrunk, nowMs = Date.now()) {
  const chain = getConfiguredTrunkChain(preferredTrunk);
  const healthy = [];
  const halfOpen = [];
  const open = [];
  for (const trunk of chain) {
    const state = getCircuitState(trunk, nowMs);
    if (state === "CLOSED") healthy.push(trunk);
    else if (state === "HALF_OPEN") halfOpen.push(trunk);
    else open.push(trunk);
  }
  const candidates = [...healthy, ...halfOpen];
  return candidates.length > 0 ? candidates : open.slice(0, 1);
}
function recordTrunkOutcome(opts) {
  const now = opts.nowMs ?? Date.now();
  const st = getOrCreateStats(opts.trunk);
  st.totalAttempts += 1;
  st.totalLatencyMs += Math.max(0, Math.round(opts.latencyMs));
  st.lastUsedAt = new Date(now).toISOString();
  if (opts.ok) {
    st.totalSuccesses += 1;
    st.consecutiveFailures = 0;
    st.openedUntilMs = 0;
    st.lastError = null;
    return "CLOSED";
  }
  st.totalFailures += 1;
  st.consecutiveFailures += 1;
  st.lastError = (opts.error || "Trunk error").slice(0, 180);
  if (st.consecutiveFailures >= FAILURE_THRESHOLD) {
    st.openedUntilMs = now + COOLDOWN_MS;
    return "OPEN";
  }
  return getCircuitState(opts.trunk, now);
}
function getAllTrunkHealthSnapshots(nowMs = Date.now()) {
  const chain = getConfiguredTrunkChain();
  const allNames = Array.from(/* @__PURE__ */ new Set([...chain, ...trunkStats.keys()]));
  return allNames.map((trunk, idx) => {
    const st = getOrCreateStats(trunk);
    const state = getCircuitState(trunk, nowMs);
    return {
      trunk,
      priority: idx + 1,
      circuit_state: state,
      consecutive_failures: st.consecutiveFailures,
      total_attempts: st.totalAttempts,
      total_successes: st.totalSuccesses,
      total_failures: st.totalFailures,
      avg_latency_ms: st.totalAttempts > 0 ? Math.round(st.totalLatencyMs / st.totalAttempts) : 0,
      last_error: st.lastError,
      opened_until: state === "OPEN" ? new Date(st.openedUntilMs).toISOString() : null,
      last_used_at: st.lastUsedAt
    };
  });
}

// backend/src/calling/telephonyGateway.ts
function getTelephonyConfig(env = process.env) {
  const ariUrl = (env.ASTERISK_ARI_URL || "").trim().replace(/\/+$/, "");
  const ariUser = (env.ASTERISK_ARI_USER || "kuota_cx").trim();
  const ariPassword = (env.ASTERISK_ARI_PASSWORD || "").trim();
  const asteriskConfigured = Boolean(ariUrl && ariPassword);
  const lkUrl = (env.LIVEKIT_URL || "").trim().replace(/\/+$/, "");
  const lkHttp = lkUrl.replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");
  const lkKey = (env.LIVEKIT_API_KEY || "").trim();
  const lkSecret = (env.LIVEKIT_API_SECRET || "").trim();
  const livekitConfigured = Boolean(lkHttp && lkKey && lkSecret);
  const requested = (env.KUOTA_CX_TELEPHONY_PROVIDER || "").trim().toUpperCase();
  let activeProvider = "SIMULATOR";
  if (requested === "ASTERISK_ARI" && asteriskConfigured) activeProvider = "ASTERISK_ARI";
  else if (requested === "LIVEKIT_SIP" && livekitConfigured) activeProvider = "LIVEKIT_SIP";
  else if (!requested && asteriskConfigured) activeProvider = "ASTERISK_ARI";
  else if (!requested && livekitConfigured) activeProvider = "LIVEKIT_SIP";
  return {
    activeProvider,
    asterisk: {
      configured: asteriskConfigured,
      ariUrl: ariUrl || null,
      ariUser,
      ariPassword,
      ariApp: (env.ASTERISK_ARI_APP || "kuota-cx").trim(),
      wsUrl: (env.ASTERISK_WS_URL || (ariUrl.startsWith("http://127.0.0.1") || ariUrl.startsWith("http://localhost") ? `${ariUrl.replace(/^http:/, "ws:")}/ws` : "")).trim(),
      wssUrl: (env.ASTERISK_WSS_URL || "").trim(),
      sipDomain: (env.ASTERISK_SIP_DOMAIN || "pbx.kuota.local").trim(),
      defaultTrunk: (env.ASTERISK_SIP_TRUNK || "peru-sip-trunk").trim()
    },
    livekit: {
      configured: livekitConfigured,
      httpUrl: lkHttp || null,
      wsUrl: lkUrl || null,
      apiKey: lkKey,
      apiSecret: lkSecret,
      sipTrunkId: (env.LIVEKIT_SIP_TRUNK_ID || "").trim()
    },
    whisper: {
      configured: Boolean((env.FASTER_WHISPER_URL || "").trim()),
      url: (env.FASTER_WHISPER_URL || "").trim().replace(/\/+$/, "") || null,
      model: (env.FASTER_WHISPER_MODEL || "Systran/faster-whisper-small").trim()
    },
    tts: {
      configured: Boolean((env.PIPER_TTS_URL || env.KOKORO_TTS_URL || "").trim()),
      url: (env.KOKORO_TTS_URL || env.PIPER_TTS_URL || "").trim().replace(/\/+$/, "") || null,
      voice: (env.TTS_VOICE || "es_PE-davefx-medium").trim()
    },
    minio: {
      configured: Boolean((env.MINIO_ENDPOINT || "").trim()),
      endpoint: (env.MINIO_ENDPOINT || "").trim().replace(/\/+$/, "") || null,
      bucket: (env.MINIO_RECORDINGS_BUCKET || "kuota-cx-recordings").trim()
    },
    grafanaUrl: (env.GRAFANA_URL || "").trim() || null,
    prometheusUrl: (env.PROMETHEUS_URL || "").trim() || null
  };
}
function base64Url(input) {
  return Buffer.from(input).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function signLiveKitJwt(opts) {
  const now = Math.floor(Date.now() / 1e3);
  const header = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const canPub = opts.canPublish !== false;
  const payloadObj = {
    iss: opts.apiKey,
    sub: opts.identity,
    name: opts.name || opts.identity,
    nbf: now - 5,
    exp: now + (opts.ttlSec ?? 3600),
    jti: randomId("lk", 6),
    video: opts.roomName ? {
      roomJoin: true,
      room: opts.roomName,
      roomCreate: Boolean(opts.roomAdmin),
      roomAdmin: Boolean(opts.roomAdmin),
      roomRecord: Boolean(opts.roomRecord),
      canPublish: canPub,
      canSubscribe: true,
      canPublishData: canPub,
      hidden: Boolean(opts.hidden)
    } : { roomCreate: true, roomList: true, roomAdmin: Boolean(opts.roomAdmin), roomRecord: Boolean(opts.roomRecord) }
  };
  if (opts.sipAdmin || opts.sipCall) {
    payloadObj.sip = { admin: Boolean(opts.sipAdmin), call: Boolean(opts.sipCall) };
  }
  const payload = base64Url(JSON.stringify(payloadObj));
  const sig = crypto5.createHmac("sha256", opts.apiSecret).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${base64Url(sig)}`;
}
function verifyLiveKitWebhookJwt(authHeader, rawBody) {
  const cfg = getTelephonyConfig();
  if (!cfg.livekit.configured || !authHeader || !rawBody || rawBody.length === 0) return false;
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const [hdrB64, payB64, sigB64] = parts;
    const header = JSON.parse(Buffer.from(hdrB64, "base64url").toString("utf8"));
    if (header?.alg !== "HS256") return false;
    const expectedSig = base64Url(crypto5.createHmac("sha256", cfg.livekit.apiSecret).update(`${hdrB64}.${payB64}`).digest());
    const a = Buffer.from(sigB64);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto5.timingSafeEqual(a, b)) return false;
    const payload = JSON.parse(Buffer.from(payB64, "base64url").toString("utf8"));
    if (payload.iss !== cfg.livekit.apiKey) return false;
    if (payload.video || payload.sip) return false;
    const now = Math.floor(Date.now() / 1e3);
    if (typeof payload.exp !== "number" || payload.exp < now - 60) return false;
    if (typeof payload.sha256 !== "string" || payload.sha256.length === 0) return false;
    const actualHash = crypto5.createHash("sha256").update(rawBody).digest("base64");
    const ha = Buffer.from(payload.sha256);
    const hb = Buffer.from(actualHash);
    if (ha.length !== hb.length || !crypto5.timingSafeEqual(ha, hb)) return false;
    return true;
  } catch {
    return false;
  }
}
async function fetchWithTimeout(url, init, ms = 4e3) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}
async function originateOutboundCall(req) {
  const cfg = getTelephonyConfig();
  if (cfg.activeProvider === "ASTERISK_ARI" && cfg.asterisk.configured) {
    const cleanDest = req.toNumber.replace(/\D/g, "");
    const auth = Buffer.from(`${cfg.asterisk.ariUser}:${cfg.asterisk.ariPassword}`).toString("base64");
    const trunkCandidates = selectOrderedTrunksForCall(req.trunkName || cfg.asterisk.defaultTrunk);
    let lastFailDetail = "Sin troncales SIP disponibles.";
    for (const trunk of trunkCandidates) {
      const started = Date.now();
      const endpoint = `PJSIP/${cleanDest}@${trunk}`;
      try {
        const params = new URLSearchParams({
          endpoint,
          context: "kuota-outbound-bridge",
          extension: "s",
          priority: "1",
          callerId: req.fromNumber,
          channelId: req.callId,
          timeout: "30"
        });
        const r = await fetchWithTimeout(`${cfg.asterisk.ariUrl}/ari/channels?${params.toString()}`, {
          method: "POST",
          headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            variables: {
              KUOTA_CALL_ID: req.callId,
              KUOTA_AGENT_EXT: req.agentExtension || "",
              KUOTA_TRUNK: trunk,
              KUOTA_RECORD: req.recordingEnabled ? "1" : "0",
              KUOTA_AMD: req.amdEnabled ? "1" : "0"
            }
          })
        });
        const latencyMs = Date.now() - started;
        if (!r.ok) {
          const errText = await r.text().catch(() => "");
          lastFailDetail = `Trunk ${trunk} HTTP ${r.status}: ${errText.slice(0, 140)}`;
          if (r.status >= 500 || r.status === 408 || r.status === 503) {
            recordTrunkOutcome({ trunk, ok: false, latencyMs, error: lastFailDetail });
            continue;
          }
          recordTrunkOutcome({ trunk, ok: false, latencyMs, error: lastFailDetail });
          break;
        }
        recordTrunkOutcome({ trunk, ok: true, latencyMs });
        const data = await r.json().catch(() => ({}));
        return {
          provider: "ASTERISK_ARI",
          externalCallId: data.id || req.callId,
          roomName: null,
          status: "RINGING",
          detail: `Originated via ${endpoint} (${latencyMs}ms)`
        };
      } catch (e) {
        const latencyMs = Date.now() - started;
        lastFailDetail = `Error conectando trunk ${trunk}: ${e instanceof Error ? e.message : String(e)}`;
        recordTrunkOutcome({ trunk, ok: false, latencyMs, error: lastFailDetail });
      }
    }
    return {
      provider: "ASTERISK_ARI",
      externalCallId: req.callId,
      roomName: null,
      status: "FAILED",
      detail: lastFailDetail
    };
  }
  if (cfg.activeProvider === "LIVEKIT_SIP" && cfg.livekit.configured && cfg.livekit.sipTrunkId) {
    try {
      const roomName = req.roomName || `kuota-cx-${req.callId}`;
      const sipCallTo = process.env.LIVEKIT_SIP_STRIP_PLUS === "1" ? req.toNumber.replace(/^\+/, "") : req.toNumber;
      const adminJwt = signLiveKitJwt({
        apiKey: cfg.livekit.apiKey,
        apiSecret: cfg.livekit.apiSecret,
        identity: "kuota-cx-orchestrator",
        roomAdmin: true,
        sipAdmin: true,
        sipCall: true,
        ttlSec: 300
      });
      const sipBody = {
        sip_trunk_id: cfg.livekit.sipTrunkId,
        sip_call_to: sipCallTo,
        room_name: roomName,
        participant_identity: `callee-${req.callId}`,
        participant_name: req.toNumber,
        play_dialtone: true,
        krisp_enabled: true
      };
      const explicitCallerId = (process.env.LIVEKIT_SIP_CALLER_ID || "").trim();
      if (explicitCallerId) sipBody.sip_number = explicitCallerId;
      const r = await fetchWithTimeout(
        `${cfg.livekit.httpUrl}/twirp/livekit.SIP/CreateSIPParticipant`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
          body: JSON.stringify(sipBody)
        },
        12e3
      );
      if (!r.ok) {
        const errText = await r.text().catch(() => "");
        return {
          provider: "LIVEKIT_SIP",
          externalCallId: req.callId,
          roomName,
          livekitUrl: cfg.livekit.wsUrl,
          status: "FAILED",
          detail: `LiveKit SIP HTTP ${r.status}: ${errText.slice(0, 180)}`
        };
      }
      const data = await r.json().catch(() => ({}));
      const agentToken = signLiveKitJwt({
        apiKey: cfg.livekit.apiKey,
        apiSecret: cfg.livekit.apiSecret,
        identity: `agent-${req.agentExtension || "web"}`,
        roomName,
        ttlSec: 3600
      });
      return {
        provider: "LIVEKIT_SIP",
        externalCallId: data.sip_call_id || data.participant_id || req.callId,
        roomName,
        agentWebRtcToken: agentToken,
        livekitUrl: cfg.livekit.wsUrl,
        status: "RINGING",
        detail: `LiveKit Cloud SIP -> ${sipCallTo} (sala ${roomName})`
      };
    } catch (e) {
      return {
        provider: "LIVEKIT_SIP",
        externalCallId: req.callId,
        roomName: null,
        livekitUrl: cfg.livekit.wsUrl,
        status: "FAILED",
        detail: `Error conectando a LiveKit SIP: ${e instanceof Error ? e.message : String(e)}`
      };
    }
  }
  return {
    provider: "SIMULATOR",
    externalCallId: `sim_${req.callId}`,
    roomName: `sim-room-${req.callId}`,
    status: "RINGING",
    detail: "Modo Simulador Kuota CX activo (configura ASTERISK_ARI_URL o LIVEKIT_URL para telefon\xEDa PSTN real)."
  };
}
async function sendTelephonyControl(opts) {
  const cfg = getTelephonyConfig();
  if (opts.provider === "SIMULATOR" || !opts.externalCallId && !opts.roomName) {
    return { ok: true, detail: `Simulador ejecut\xF3 ${opts.action}${opts.digit ? ` (${opts.digit})` : ""}${opts.target ? ` -> ${opts.target}` : ""}.` };
  }
  if (opts.provider === "LIVEKIT_SIP" && cfg.livekit.configured) {
    const room = opts.roomName || (opts.callId ? `kuota-cx-${opts.callId}` : "");
    if (!room) return { ok: true, detail: `LiveKit ${opts.action} sin sala activa.` };
    const adminJwt = signLiveKitJwt({
      apiKey: cfg.livekit.apiKey,
      apiSecret: cfg.livekit.apiSecret,
      identity: "kuota-cx-orchestrator",
      roomName: room,
      roomAdmin: true,
      sipAdmin: true,
      sipCall: true,
      ttlSec: 120
    });
    const headers = { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" };
    try {
      if (opts.action === "HANGUP") {
        const r = await fetchWithTimeout(`${cfg.livekit.httpUrl}/twirp/livekit.RoomService/DeleteRoom`, {
          method: "POST",
          headers,
          body: JSON.stringify({ room })
        });
        return { ok: r.ok || r.status === 404, detail: r.ok ? `LiveKit sala ${room} cerrada` : `LiveKit DeleteRoom HTTP ${r.status}` };
      }
      if (opts.action === "TRANSFER" && opts.target && opts.callId) {
        const transferTo = opts.target.startsWith("tel:") || opts.target.startsWith("sip:") ? opts.target : `tel:${opts.target}`;
        const r = await fetchWithTimeout(`${cfg.livekit.httpUrl}/twirp/livekit.SIP/TransferSIPParticipant`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            room_name: room,
            participant_identity: `callee-${opts.callId}`,
            transfer_to: transferTo,
            play_dialtone: true
          })
        });
        return { ok: r.ok, detail: r.ok ? `LiveKit transfer -> ${transferTo}` : `LiveKit Transfer HTTP ${r.status}` };
      }
      return { ok: true, detail: `LiveKit ${opts.action} gestionado v\xEDa WebRTC SDK.` };
    } catch (e) {
      return { ok: false, detail: `LiveKit control error: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  if (opts.provider === "ASTERISK_ARI" && cfg.asterisk.configured && opts.externalCallId) {
    const auth = Buffer.from(`${cfg.asterisk.ariUser}:${cfg.asterisk.ariPassword}`).toString("base64");
    const headers = { Authorization: `Basic ${auth}`, "Content-Type": "application/json" };
    const ch = encodeURIComponent(opts.externalCallId);
    try {
      let url = "";
      let method = "POST";
      if (opts.action === "HOLD") {
        url = `${cfg.asterisk.ariUrl}/ari/channels/${ch}/hold`;
      } else if (opts.action === "RESUME") {
        url = `${cfg.asterisk.ariUrl}/ari/channels/${ch}/hold`;
        method = "DELETE";
      } else if (opts.action === "MUTE") {
        url = `${cfg.asterisk.ariUrl}/ari/channels/${ch}/mute?direction=in`;
      } else if (opts.action === "UNMUTE") {
        url = `${cfg.asterisk.ariUrl}/ari/channels/${ch}/mute?direction=in`;
        method = "DELETE";
      } else if (opts.action === "DTMF") {
        url = `${cfg.asterisk.ariUrl}/ari/channels/${ch}/dtmf?dtmf=${encodeURIComponent(opts.digit || "1")}`;
      } else if (opts.action === "HANGUP") {
        url = `${cfg.asterisk.ariUrl}/ari/channels/${ch}`;
        method = "DELETE";
      } else if (opts.action === "TRANSFER" && opts.target) {
        url = `${cfg.asterisk.ariUrl}/ari/channels/${ch}/redirect?endpoint=${encodeURIComponent(opts.target)}`;
      } else if (opts.action === "MONITOR" || opts.action === "WHISPER" || opts.action === "BARGE") {
        const whisper = opts.action === "MONITOR" ? "none" : opts.action === "WHISPER" ? "out" : "both";
        url = `${cfg.asterisk.ariUrl}/ari/channels/${ch}/snoop?app=${encodeURIComponent(cfg.asterisk.ariApp)}&spy=both&whisper=${whisper}`;
      }
      if (!url) return { ok: true, detail: "Sin acci\xF3n remota requerida." };
      const r = await fetchWithTimeout(url, { method, headers });
      return { ok: r.ok, detail: r.ok ? `Asterisk ARI ${opts.action} OK` : `Asterisk ARI HTTP ${r.status}` };
    } catch (e) {
      return { ok: false, detail: `Asterisk ARI error: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  return { ok: true, detail: `Control ${opts.action} registrado en ${opts.provider}.` };
}
async function probeOpenSourceStackStatus() {
  const cfg = getTelephonyConfig();
  const probe = async (configured, url, headers) => {
    if (!configured || !url) return { status: "not_configured", url: null };
    try {
      const r = await fetchWithTimeout(url, { headers }, 4e3);
      return { status: r.status < 500 ? "ok" : "degraded", url, http: r.status };
    } catch {
      return { status: "unreachable", url };
    }
  };
  const ariHeaders = cfg.asterisk.configured ? { Authorization: `Basic ${Buffer.from(`${cfg.asterisk.ariUser}:${cfg.asterisk.ariPassword}`).toString("base64")}` } : void 0;
  const [asterisk, livekit, whisper, tts, minio] = await Promise.all([
    probe(cfg.asterisk.configured, cfg.asterisk.ariUrl ? `${cfg.asterisk.ariUrl}/ari/asterisk/info` : null, ariHeaders),
    probe(cfg.livekit.configured, cfg.livekit.httpUrl ? `${cfg.livekit.httpUrl}/` : null),
    probe(cfg.whisper.configured, cfg.whisper.url ? `${cfg.whisper.url}/health` : null),
    probe(cfg.tts.configured, cfg.tts.url ? `${cfg.tts.url}/health` : null),
    probe(cfg.minio.configured, cfg.minio.endpoint ? `${cfg.minio.endpoint}/minio/health/live` : null)
  ]);
  return {
    active_provider: cfg.activeProvider,
    trunks: getAllTrunkHealthSnapshots(),
    webrtc_softphone: {
      library: cfg.activeProvider === "LIVEKIT_SIP" ? "LiveKit Cloud WebRTC + SIP" : "Kuota Native WebRTC SIP-WS (RFC 3261/7118)",
      ws_url: cfg.asterisk.wsUrl || null,
      wss_url: cfg.asterisk.wssUrl || null,
      sip_domain: cfg.asterisk.sipDomain,
      livekit_ws_url: cfg.livekit.configured ? cfg.livekit.wsUrl : null,
      livekit_sip_ready: Boolean(cfg.livekit.configured && cfg.livekit.sipTrunkId)
    },
    services: {
      asterisk_ari: { repo: "github.com/asterisk/asterisk", ...asterisk },
      livekit_sip: { repo: "github.com/livekit/sip", trunk_configured: Boolean(cfg.livekit.sipTrunkId), ...livekit },
      faster_whisper: { repo: "github.com/SYSTRAN/faster-whisper", model: cfg.whisper.model, ...whisper },
      neural_tts: { repo: "github.com/rhasspy/piper + github.com/hexgrad/kokoro", voice: cfg.tts.voice, ...tts },
      minio_recordings: { repo: "github.com/minio/minio", bucket: cfg.minio.bucket, ...minio },
      observability: {
        repo: "github.com/prometheus/prometheus + github.com/grafana/grafana",
        grafana_url: cfg.grafanaUrl,
        prometheus_url: cfg.prometheusUrl,
        metrics_endpoint: "/api/v1/calling/metrics"
      }
    }
  };
}
async function listLiveKitOutboundTrunks() {
  const cfg = getTelephonyConfig();
  if (!cfg.livekit.configured) {
    throw Object.assign(new Error("LiveKit Cloud no est\xE1 configurado (LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET)."), {
      status: 400,
      code: "LIVEKIT_NOT_CONFIGURED"
    });
  }
  const adminJwt = signLiveKitJwt({
    apiKey: cfg.livekit.apiKey,
    apiSecret: cfg.livekit.apiSecret,
    identity: "kuota-cx-orchestrator",
    sipAdmin: true,
    ttlSec: 120
  });
  const r = await fetchWithTimeout(`${cfg.livekit.httpUrl}/twirp/livekit.SIP/ListSIPOutboundTrunk`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({})
  }, 8e3);
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`LiveKit ListSIPOutboundTrunk HTTP ${r.status}: ${text.slice(0, 180)}`), { status: 502 });
  return JSON.parse(text || "{}");
}
async function createLiveKitOutboundTrunk(opts) {
  const cfg = getTelephonyConfig();
  if (!cfg.livekit.configured) {
    throw Object.assign(new Error("LiveKit Cloud no est\xE1 configurado."), { status: 400, code: "LIVEKIT_NOT_CONFIGURED" });
  }
  const adminJwt = signLiveKitJwt({
    apiKey: cfg.livekit.apiKey,
    apiSecret: cfg.livekit.apiSecret,
    identity: "kuota-cx-orchestrator",
    sipAdmin: true,
    ttlSec: 120
  });
  const r = await fetchWithTimeout(`${cfg.livekit.httpUrl}/twirp/livekit.SIP/CreateSIPOutboundTrunk`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      trunk: {
        name: opts.name,
        address: opts.address,
        transport: opts.transport || "SIP_TRANSPORT_UDP",
        numbers: opts.numbers,
        auth_username: opts.authUsername,
        auth_password: opts.authPassword
      }
    })
  }, 8e3);
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`LiveKit CreateSIPOutboundTrunk HTTP ${r.status}: ${text.slice(0, 220)}`), { status: 502 });
  return JSON.parse(text || "{}");
}
async function listLiveKitInboundTrunks() {
  const cfg = getTelephonyConfig();
  if (!cfg.livekit.configured) throw Object.assign(new Error("LiveKit Cloud no configurado."), { status: 400 });
  const adminJwt = signLiveKitJwt({ apiKey: cfg.livekit.apiKey, apiSecret: cfg.livekit.apiSecret, identity: "kuota-cx-orchestrator", sipAdmin: true, ttlSec: 120 });
  const r = await fetchWithTimeout(`${cfg.livekit.httpUrl}/twirp/livekit.SIP/ListSIPInboundTrunk`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({})
  }, 8e3);
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`LiveKit ListSIPInboundTrunk HTTP ${r.status}: ${text.slice(0, 180)}`), { status: 502 });
  return JSON.parse(text || "{}");
}
async function createLiveKitInboundTrunk(opts) {
  const cfg = getTelephonyConfig();
  if (!cfg.livekit.configured) throw Object.assign(new Error("LiveKit Cloud no configurado."), { status: 400 });
  const adminJwt = signLiveKitJwt({ apiKey: cfg.livekit.apiKey, apiSecret: cfg.livekit.apiSecret, identity: "kuota-cx-orchestrator", sipAdmin: true, ttlSec: 120 });
  const trunk = { name: opts.name, numbers: opts.numbers };
  if (opts.allowedAddresses?.length) trunk.allowed_addresses = opts.allowedAddresses;
  const r = await fetchWithTimeout(`${cfg.livekit.httpUrl}/twirp/livekit.SIP/CreateSIPInboundTrunk`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({ trunk })
  }, 8e3);
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`LiveKit CreateSIPInboundTrunk HTTP ${r.status}: ${text.slice(0, 220)}`), { status: 502 });
  return JSON.parse(text || "{}");
}
async function listLiveKitDispatchRules() {
  const cfg = getTelephonyConfig();
  if (!cfg.livekit.configured) throw Object.assign(new Error("LiveKit Cloud no configurado."), { status: 400 });
  const adminJwt = signLiveKitJwt({ apiKey: cfg.livekit.apiKey, apiSecret: cfg.livekit.apiSecret, identity: "kuota-cx-orchestrator", sipAdmin: true, ttlSec: 120 });
  const r = await fetchWithTimeout(`${cfg.livekit.httpUrl}/twirp/livekit.SIP/ListSIPDispatchRule`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({})
  }, 8e3);
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`LiveKit ListSIPDispatchRule HTTP ${r.status}: ${text.slice(0, 180)}`), { status: 502 });
  return JSON.parse(text || "{}");
}
async function createLiveKitDispatchRule(opts) {
  const cfg = getTelephonyConfig();
  if (!cfg.livekit.configured) throw Object.assign(new Error("LiveKit Cloud no configurado."), { status: 400 });
  const adminJwt = signLiveKitJwt({ apiKey: cfg.livekit.apiKey, apiSecret: cfg.livekit.apiSecret, identity: "kuota-cx-orchestrator", sipAdmin: true, ttlSec: 120 });
  const r = await fetchWithTimeout(`${cfg.livekit.httpUrl}/twirp/livekit.SIP/CreateSIPDispatchRule`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminJwt}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      name: opts.name,
      trunk_ids: opts.trunkIds,
      rule: {
        dispatch_rule_individual: {
          room_prefix: opts.roomPrefix
        }
      }
    })
  }, 8e3);
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`LiveKit CreateSIPDispatchRule HTTP ${r.status}: ${text.slice(0, 220)}`), { status: 502 });
  return JSON.parse(text || "{}");
}
async function maybeStartLiveKitAudioEgress(roomName, callId) {
  const cfg = getTelephonyConfig();
  const bucket = (process.env.LIVEKIT_EGRESS_S3_BUCKET || "").trim();
  const accessKey = (process.env.LIVEKIT_EGRESS_S3_ACCESS_KEY || "").trim();
  const secret = (process.env.LIVEKIT_EGRESS_S3_SECRET || "").trim();
  if (!cfg.livekit.configured || !bucket || !accessKey || !secret) return { started: false };
  try {
    const jwt = signLiveKitJwt({
      apiKey: cfg.livekit.apiKey,
      apiSecret: cfg.livekit.apiSecret,
      identity: "kuota-cx-egress",
      roomName,
      roomRecord: true,
      ttlSec: 120
    });
    const r = await fetchWithTimeout(`${cfg.livekit.httpUrl}/twirp/livekit.Egress/StartRoomCompositeEgress`, {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        room_name: roomName,
        audio_only: true,
        file_outputs: [
          {
            file_type: "OGG",
            filepath: `recordings/${callId}.ogg`,
            s3: {
              access_key: accessKey,
              secret,
              region: (process.env.LIVEKIT_EGRESS_S3_REGION || "us-east-1").trim(),
              endpoint: (process.env.LIVEKIT_EGRESS_S3_ENDPOINT || "").trim() || void 0,
              bucket,
              force_path_style: Boolean(process.env.LIVEKIT_EGRESS_S3_ENDPOINT)
            }
          }
        ]
      })
    }, 6e3);
    if (!r.ok) return { started: false };
    const data = await r.json().catch(() => ({}));
    return { started: true, egressId: data.egress_id };
  } catch {
    return { started: false };
  }
}

// backend/src/calling/peruAmd.ts
var VOICEMAIL_PATTERNS = [
  { re: /el\s+n[uú]mero\s+(al\s+que|que)\s+(usted\s+)?llama\s+(no\s+se\s+encuentra|est[aá]\s+apagado|no\s+est[aá]\s+disponible)/i, carrier: "CLARO", weight: 0.96 },
  { re: /casilla\s+de\s+voz/i, carrier: "CLARO", weight: 0.95 },
  { re: /buz[oó]n\s+de\s+voz/i, carrier: "MOVISTAR", weight: 0.96 },
  { re: /movistar\s+(le\s+)?informa|tel[eé]fono\s+movistar/i, carrier: "MOVISTAR", weight: 0.93 },
  { re: /entel\s+(le\s+)?informa|casilla\s+entel/i, carrier: "ENTEL", weight: 0.93 },
  { re: /bitel\s+(le\s+)?informa|buz[oó]n\s+bitel/i, carrier: "BITEL", weight: 0.93 },
  { re: /despu[eé]s\s+del\s+(tono|pitido|b[ií]p)/i, carrier: "GENERIC_VOICEMAIL", weight: 0.95 },
  { re: /deje\s+su\s+mensaje|grabe\s+su\s+mensaje/i, carrier: "GENERIC_VOICEMAIL", weight: 0.94 },
  { re: /la\s+llamada\s+ser[aá]\s+transferida\s+al\s+buz[oó]n|transferida\s+a\s+la\s+casilla/i, carrier: "GENERIC_VOICEMAIL", weight: 0.96 },
  { re: /fuera\s+del?\s+[aá]rea\s+de\s+cobertura|tel[eé]fono\s+apagado\s+o\s+fuera/i, carrier: "GENERIC_VOICEMAIL", weight: 0.94 },
  { re: /no\s+puede\s+atender\s+su\s+llamada\s+en\s+este\s+momento/i, carrier: "GENERIC_VOICEMAIL", weight: 0.92 },
  { re: /persona\s+llamada\s+no\s+contesta|abonado\s+no\s+disponible/i, carrier: "GENERIC_VOICEMAIL", weight: 0.9 }
];
var HUMAN_GREETING_RE = /\b(al[oó]|buen[ao]s|d[ií]game|s[ií]\??|qui[eé]n\s+habla|con\s+qui[eé]n|ferreter[ií]a|hola)\b/i;
function detectPeruVoicemailFromText(transcript) {
  const clean = String(transcript || "").trim();
  if (!clean) {
    return { result: "UNKNOWN", confidence: 0, carrier: null, matched_phrase: null };
  }
  for (const p of VOICEMAIL_PATTERNS) {
    const m = p.re.exec(clean);
    if (m) {
      return {
        result: "MACHINE",
        confidence: p.weight,
        carrier: p.carrier,
        matched_phrase: m[0]
      };
    }
  }
  if (HUMAN_GREETING_RE.test(clean) && clean.length >= 6) {
    return { result: "HUMAN", confidence: 0.85, carrier: null, matched_phrase: null };
  }
  return { result: "UNKNOWN", confidence: 0.3, carrier: null, matched_phrase: null };
}

// backend/src/calling/aiTranscription.ts
var OBJECTION_RULES = [
  { label: "Comisi\xF3n / tasa", re: /(comisi[oó]n|porcentaje|tasa|muy\s+caro|cobra(n)?\s+mucho|inter[eé]s)/i },
  { label: "Ya usa otro POS / Yape", re: /(ya\s+(uso|tengo)|izipay|niubiz|culqi|yape|plin|vende\s*m[aá]s)/i },
  { label: "Validaci\xF3n RUC / KYC", re: /(no\s+tengo\s+ruc|sin\s+ruc|sunat|documentos|kyc|desconf|seguro\s+es)/i },
  { label: "Sin tiempo / llamar luego", re: /(ocupado|sin\s+tiempo|m[aá]s\s+tarde|otro\s+d[ií]a|en\s+reuni[oó]n|atendiendo)/i },
  { label: "Consultar con socio / due\xF1o", re: /(due[nñ]o|jefe|socio|espos[ao]|encargad[ao]|no\s+est[aá]\s+el)/i }
];
function extractObjections(text) {
  const out = [];
  for (const r of OBJECTION_RULES) {
    if (r.re.test(text)) out.push(r.label);
  }
  return out;
}
async function analyzeAudioWithGemini(opts) {
  const apiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
  if (!apiKey) return null;
  const model = (process.env.KUOTA_CX_GEMINI_MODEL || "gemini-2.5-flash").trim();
  const cleanB64 = opts.audioBase64.replace(/^data:[^;]+;base64,/, "").trim();
  if (!cleanB64) return null;
  const mime = (opts.mimeType || "audio/webm").split(";")[0].trim() || "audio/webm";
  const prompt = [
    "Eres auditor QA de Kuota (fintech peruana de cr\xE9dito B2B a proveedores y cobros 360pay).",
    `Escucha esta llamada con ${opts.contactName}${opts.businessName ? ` (${opts.businessName})` : ""} (caso: ${opts.useCase || "VENTAS"}).`,
    "Devuelve EXCLUSIVAMENTE JSON v\xE1lido con este esquema exacto:",
    "{",
    '  "transcript_text": "transcripci\xF3n fiel en espa\xF1ol con prefijos Agente: / Cliente:",',
    '  "segments": [{"speaker": "AGENT" | "CUSTOMER", "start_sec": 0, "end_sec": 5, "text": "..."}],',
    '  "ai_summary": "resumen ejecutivo en 2 frases en espa\xF1ol de Per\xFA",',
    '  "sentiment": "POSITIVE" | "NEUTRAL" | "NEGATIVE",',
    '  "qa_score": 0..100,',
    '  "detected_objections": ["lista corta de objeciones reales mencionadas"],',
    '  "next_best_action": "siguiente acci\xF3n concreta recomendada",',
    '  "is_voicemail": true | false,',
    '  "voicemail_carrier": "CLARO" | "MOVISTAR" | "ENTEL" | "BITEL" | "GENERIC_VOICEMAIL" | null',
    "}"
  ].join("\n");
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25e3);
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mime, data: cleanB64 } }
              ]
            }
          ],
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.1
          }
        }),
        signal: ctrl.signal
      }
    );
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) return null;
    const parsed = JSON.parse(rawText);
    const transcriptText = String(parsed.transcript_text || "").trim();
    const segments = Array.isArray(parsed.segments) ? parsed.segments.map((s, idx) => ({
      speaker: s?.speaker === "CUSTOMER" ? "CUSTOMER" : "AGENT",
      start_sec: Math.max(0, Math.round(Number(s?.start_sec ?? idx * 4))),
      end_sec: Math.max(1, Math.round(Number(s?.end_sec ?? idx * 4 + 4))),
      text: String(s?.text || "").trim()
    })) : [];
    const textAmd = detectPeruVoicemailFromText(transcriptText);
    const amdEval = parsed.is_voicemail ? {
      result: "MACHINE",
      confidence: 0.95,
      carrier: parsed.voicemail_carrier || textAmd.carrier || "GENERIC_VOICEMAIL",
      matched_phrase: textAmd.matched_phrase || "Detectado por Gemini Audio"
    } : textAmd;
    const sentiment = ["POSITIVE", "NEUTRAL", "NEGATIVE"].includes(String(parsed.sentiment).toUpperCase()) ? String(parsed.sentiment).toUpperCase() : "NEUTRAL";
    const qaScore = Math.min(100, Math.max(0, Math.round(Number(parsed.qa_score ?? 75))));
    const objections = Array.isArray(parsed.detected_objections) ? parsed.detected_objections.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 6) : extractObjections(transcriptText);
    return {
      engine: "GEMINI_AUDIO",
      transcript_text: transcriptText || "Audio analizado por Gemini sin voz inteligible.",
      segments,
      ai_summary: String(parsed.ai_summary || "").trim() || `Llamada transcrita por Gemini (${qaScore}/100).`,
      sentiment,
      qa_score: qaScore,
      qa_breakdown: [],
      detected_objections: objections,
      next_best_action: String(parsed.next_best_action || "").trim() || "Dar seguimiento por WhatsApp.",
      amd_evaluation: amdEval
    };
  } catch {
    return null;
  }
}
async function transcribeAudioWithFasterWhisper(opts) {
  const cfg = getTelephonyConfig();
  const whisperKey = (process.env.WHISPER_API_KEY || "").trim();
  if (!cfg.whisper.configured) {
    return { ok: false, text: "", segments: [], engine: "LOCAL_TRANSCRIPT_ANALYZER" };
  }
  try {
    const clean = opts.audioBase64.replace(/^data:[^;]+;base64,/, "");
    const buf = Buffer.from(clean, "base64");
    const form = new FormData();
    form.append("file", new Blob([buf], { type: opts.mimeType || "audio/webm" }), opts.fileName || "recording.webm");
    form.append("model", cfg.whisper.model);
    form.append("language", opts.language || "es");
    form.append("response_format", "verbose_json");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15e3);
    const headers = {};
    if (whisperKey) headers["Authorization"] = `Bearer ${whisperKey}`;
    const res = await fetch(`${cfg.whisper.url}/v1/audio/transcriptions`, {
      method: "POST",
      headers,
      body: form,
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (!res.ok) return { ok: false, text: "", segments: [], engine: "LOCAL_TRANSCRIPT_ANALYZER" };
    const data = await res.json();
    const segments = Array.isArray(data.segments) ? data.segments.map((s, idx) => ({
      speaker: idx % 2 === 0 ? "AGENT" : "CUSTOMER",
      start_sec: Math.round(Number(s.start ?? idx * 4)),
      end_sec: Math.round(Number(s.end ?? idx * 4 + 3)),
      text: String(s.text ?? "").trim()
    })) : [];
    return { ok: true, text: String(data.text ?? "").trim(), segments, engine: "FASTER_WHISPER" };
  } catch {
    return { ok: false, text: "", segments: [], engine: "LOCAL_TRANSCRIPT_ANALYZER" };
  }
}
function analyzeCallTranscript(opts) {
  let segments = opts.segments && opts.segments.length > 0 ? opts.segments : [];
  let text = (opts.transcriptText || "").trim();
  if (!text && segments.length === 0) {
    const biz = opts.businessName ? ` de ${opts.businessName}` : "";
    const isKyc = opts.useCase === "KYC_ACTIVATION";
    const isCol = opts.useCase === "COLLECTIONS";
    segments = [
      {
        speaker: "AGENT",
        start_sec: 0,
        end_sec: 7,
        text: `Hola ${opts.contactName}, buenos d\xEDas, te saluda tu asesor de Kuota. \xBFC\xF3mo va tu negocio${biz}?`
      },
      {
        speaker: "CUSTOMER",
        start_sec: 8,
        end_sec: 14,
        text: isCol ? "Hola, s\xED, justo ten\xEDa pendiente regularizar mi cuota esta semana." : "Hola, bien gracias. Vi la app de Kuota pero todav\xEDa no termin\xE9 de activarla."
      },
      {
        speaker: "AGENT",
        start_sec: 15,
        end_sec: 28,
        text: isKyc ? "Perfecto, validamos tu DNI/RUC en 2 minutos para habilitar tu l\xEDnea de cr\xE9dito rotativa aKuotas y cobros con link 360pay al 1% + IGV." : isCol ? "Excelente, te puedo enviar en este momento tu link seguro de pago Kuota por WhatsApp para que mantengas tu Score Kuota en verde." : "Con Kuota puedes comprar mercader\xEDa a tus proveedores en 3 cuotas y cobrar a tus clientes por link o QR con comisi\xF3n desde 1% + IGV."
      },
      {
        speaker: "CUSTOMER",
        start_sec: 29,
        end_sec: 36,
        text: opts.dispositionCode === "NO_INTERESADO" || opts.dispositionCode === "DNC" ? "Por ahora no estoy interesado, prefiero que no me llamen." : "Genial, env\xEDame el enlace por WhatsApp por favor para revisarlo hoy mismo."
      }
    ];
    text = segments.map((s) => `${s.speaker === "AGENT" ? "Agente" : "Cliente"}: ${s.text}`).join("\n");
  } else if (!text && segments.length > 0) {
    text = segments.map((s) => `${s.speaker === "AGENT" ? "Agente" : "Cliente"}: ${s.text}`).join("\n");
  } else if (text && segments.length === 0) {
    segments = text.split(/\r?\n/).filter((l) => l.trim()).map((line, idx) => {
      const isCustomer = /^(cliente|customer|usuario):/i.test(line);
      return {
        speaker: isCustomer ? "CUSTOMER" : "AGENT",
        start_sec: idx * 6,
        end_sec: idx * 6 + 5,
        text: line.replace(/^(agente|agent|cliente|customer|usuario):\s*/i, "").trim()
      };
    });
  }
  const amdEval = detectPeruVoicemailFromText(text);
  const objections = extractObjections(text);
  const lower = text.toLowerCase();
  const qaChecks = [
    { item: "Saludo cordial e identificaci\xF3n de Kuota", passed: /(hola|buen(os|as)|kuota)/.test(lower), points: 20 },
    { item: "Validaci\xF3n de negocio / RUC / DNI / KYC", passed: /(ruc|dni|kyc|negocio|comercio|cuota|identidad)/.test(lower), points: 20 },
    { item: "Propuesta de valor (cr\xE9dito / cobros / score)", passed: /(cr[eé]dito|cuotas?|360pay|comisi[oó]n|score|link|qr|whatsapp)/.test(lower), points: 25 },
    { item: "Cierre con acci\xF3n concreta / seguimiento", passed: /(whatsapp|link|enlace|hoy|ma[nñ]ana|agend|activ|pag)/.test(lower) || Boolean(opts.whatsappSent || opts.paymentLinkSent), points: 20 },
    { item: "Respeto y cumplimiento (sin presi\xF3n indebida)", passed: !/(embargo inmediato|amenaza|obligado)/.test(lower), points: 15 }
  ];
  const qaScore = amdEval.result === "MACHINE" ? 0 : qaChecks.reduce((acc, c) => acc + (c.passed ? c.points : 0), 0);
  const posHits = (lower.match(/(genial|excelente|perfecto|gracias|interesa|env[ií]a|claro|s[ií],|buen)/g) || []).length;
  const negHits = (lower.match(/(no me llamen|molest|no interes|estafa|nunca|queja|indecopi|cancel)/g) || []).length;
  let sentiment = "NEUTRAL";
  if (opts.dispositionCode === "DNC" || negHits >= 2) sentiment = "NEGATIVE";
  else if (posHits > negHits && posHits >= 2) sentiment = "POSITIVE";
  let nextBestAction = "Programar seguimiento por WhatsApp en 24 horas.";
  if (amdEval.result === "MACHINE") {
    nextBestAction = `Buz\xF3n de voz detectado (${amdEval.carrier || "Per\xFA"}). Enviar WhatsApp de contacto y reintentar en 2 horas.`;
  } else if (opts.dispositionCode === "DNC") {
    nextBestAction = "Respetar lista DNC inmediatamente; bloquear futuros contactos.";
  } else if (opts.paymentLinkSent) {
    nextBestAction = "Monitorear confirmaci\xF3n del link de pago Kuota y enviar recordatorio si expira.";
  } else if (sentiment === "POSITIVE") {
    nextBestAction = "Enviar enlace de activaci\xF3n KYC / link Kuota por WhatsApp y cerrar onboarding.";
  }
  const durationStr = opts.talkSec ? `${opts.talkSec}s` : "duraci\xF3n registrada";
  const objNote = objections.length ? ` Objeciones: ${objections.join(", ")}.` : "";
  const aiSummary = amdEval.result === "MACHINE" ? `Contestadora / buz\xF3n de voz detectado (${amdEval.carrier || "operador Per\xFA"}: "${amdEval.matched_phrase}"). ${nextBestAction}` : `Conversaci\xF3n (${durationStr}) con ${opts.contactName}${opts.businessName ? ` (${opts.businessName})` : ""}. Sentimiento ${sentiment === "POSITIVE" ? "positivo" : sentiment === "NEGATIVE" ? "negativo" : "neutral"}, calidad QA ${qaScore}/100.${objNote} ` + (opts.dispositionCode ? `Tipificaci\xF3n: ${opts.dispositionCode}. ` : "") + `Siguiente paso: ${nextBestAction}`;
  return {
    engine: "LOCAL_TRANSCRIPT_ANALYZER",
    transcript_text: text,
    segments,
    ai_summary: aiSummary,
    sentiment,
    qa_score: qaScore,
    qa_breakdown: qaChecks,
    detected_objections: objections,
    next_best_action: nextBestAction,
    amd_evaluation: amdEval
  };
}

// backend/src/calling/callStateMachine.ts
var ALLOWED_TRANSITIONS = {
  QUEUED: /* @__PURE__ */ new Set(["DIALING", "RINGING", "ABANDONED", "FAILED", "BLOCKED_DNC", "BLOCKED_HOURS"]),
  DIALING: /* @__PURE__ */ new Set(["RINGING", "AMD_CHECK", "ANSWERED", "IN_PROGRESS", "NO_ANSWER", "BUSY", "VOICEMAIL", "ABANDONED", "FAILED"]),
  RINGING: /* @__PURE__ */ new Set(["AMD_CHECK", "ANSWERED", "IN_PROGRESS", "NO_ANSWER", "BUSY", "VOICEMAIL", "ABANDONED", "FAILED"]),
  AMD_CHECK: /* @__PURE__ */ new Set(["ANSWERED", "IN_PROGRESS", "VOICEMAIL", "ABANDONED", "NO_ANSWER", "FAILED"]),
  ANSWERED: /* @__PURE__ */ new Set(["IN_PROGRESS", "ON_HOLD", "WRAP_UP", "COMPLETED", "FAILED"]),
  IN_PROGRESS: /* @__PURE__ */ new Set(["ON_HOLD", "WRAP_UP", "COMPLETED", "FAILED"]),
  ON_HOLD: /* @__PURE__ */ new Set(["IN_PROGRESS", "WRAP_UP", "COMPLETED", "FAILED"]),
  WRAP_UP: /* @__PURE__ */ new Set(["COMPLETED"]),
  COMPLETED: /* @__PURE__ */ new Set([]),
  NO_ANSWER: /* @__PURE__ */ new Set(["COMPLETED"]),
  BUSY: /* @__PURE__ */ new Set(["COMPLETED"]),
  VOICEMAIL: /* @__PURE__ */ new Set(["COMPLETED"]),
  ABANDONED: /* @__PURE__ */ new Set(["COMPLETED"]),
  FAILED: /* @__PURE__ */ new Set(["COMPLETED"]),
  BLOCKED_DNC: /* @__PURE__ */ new Set([]),
  BLOCKED_HOURS: /* @__PURE__ */ new Set([])
};
function validateCallTransition(currentRaw, next) {
  const from = String(currentRaw || "QUEUED").toUpperCase();
  if (from === next) {
    return { allowed: true, idempotent: true, from, to: next };
  }
  const allowedTargets = ALLOWED_TRANSITIONS[from];
  if (!allowedTargets) {
    return { allowed: false, idempotent: false, from, to: next, reason: `Estado actual desconocido: ${from}` };
  }
  if (!allowedTargets.has(next)) {
    return {
      allowed: false,
      idempotent: false,
      from,
      to: next,
      reason: `Transici\xF3n inv\xE1lida ${from} \u2192 ${next} (la llamada ya est\xE1 en estado ${from}).`
    };
  }
  return { allowed: true, idempotent: false, from, to: next };
}

// backend/src/calling/callingEventsBus.ts
import { EventEmitter } from "node:events";
var emitter = new EventEmitter();
emitter.setMaxListeners(500);
var openStreams = /* @__PURE__ */ new Set();
function broadcastCallingEvent(type, payload) {
  const ev = { type, ts: (/* @__PURE__ */ new Date()).toISOString(), payload };
  emitter.emit("cx", ev);
}
function attachCallingSseStream(res) {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  openStreams.add(res);
  const send = (event, data) => {
    if (res.writableEnded) return;
    res.write(`event: ${event}
data: ${JSON.stringify(data)}

`);
  };
  send("connected", { ts: (/* @__PURE__ */ new Date()).toISOString(), service: "kuota-cx" });
  const onEvent = (ev) => send(ev.type, ev);
  emitter.on("cx", onEvent);
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(": ping\n\n");
  }, 2e4);
  heartbeat.unref?.();
  const cleanup = () => {
    clearInterval(heartbeat);
    emitter.off("cx", onEvent);
    openStreams.delete(res);
  };
  res.on("close", cleanup);
  res.on("error", cleanup);
}
function getActiveCallingStreamsCount() {
  return openStreams.size;
}

// backend/src/calling/ariEventBridge.ts
var connected = false;
var reconnectAttempts = 0;
var eventsProcessed = 0;
var lastEventAt = null;
var lastError = null;
function getAriBridgeStatus() {
  const cfg = getTelephonyConfig();
  return {
    enabled: cfg.asterisk.configured && cfg.activeProvider === "ASTERISK_ARI",
    connected,
    reconnect_attempts: reconnectAttempts,
    events_processed: eventsProcessed,
    last_event_at: lastEventAt,
    last_error: lastError
  };
}

// backend/src/security/events.ts
async function paymentEvent(linkId, type, data = {}) {
  await paymentsDb.prepare("INSERT INTO payment_events (link_id, type, data_json, created_at) VALUES (?, ?, ?, ?)").run(
    linkId,
    type,
    JSON.stringify(data),
    (/* @__PURE__ */ new Date()).toISOString()
  );
}

// backend/src/security/links.ts
function signLink(l) {
  return hmac(
    secrets.linkSigningKey,
    ["kl1", l.id, l.merchant_id, l.token, l.amount_cents, l.fee_cents, l.net_cents, l.currency ?? "PEN", l.expires_at].join("|")
  );
}
var urlMac = (token) => hmac(secrets.linkSigningKey, `url|${token}`, "base64url").slice(0, 12);
var publicCode = (token) => `${token}.${urlMac(token)}`;
var payUrl = (token) => `${config.payBaseUrl}/${publicCode(token)}`;

// backend/src/calling/spreadsheetParser.ts
import zlib from "node:zlib";
function decodeXmlEntities(input) {
  return input.replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16))).replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10))).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function escapeXml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}
function colIndexToLetters(index) {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
function readZipEntries(buf) {
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 101010256) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Archivo .xlsx inv\xE1lido (no es un contenedor ZIP/OOXML v\xE1lido).");
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = /* @__PURE__ */ new Map();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 33639248) break;
    const compressionMethod = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    if (uncompressedSize > 25 * 1024 * 1024) {
      throw new Error(`Entrada ${name} excede el tama\xF1o m\xE1ximo permitido (25 MB).`);
    }
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 67324752) continue;
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compressedSize);
    if (compressionMethod === 0) {
      entries.set(name, Buffer.from(compressed));
    } else if (compressionMethod === 8) {
      entries.set(name, zlib.inflateRawSync(compressed));
    }
  }
  return entries;
}
function parseSharedStrings(xml) {
  const out = [];
  const siRegex = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRegex.exec(xml)) !== null) {
    const inner = m[1];
    const parts = [];
    const tRegex = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRegex.exec(inner)) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    out.push(parts.join(""));
  }
  return out;
}
function parseXlsxWorksheet(sheetXml, sharedStrings) {
  const matrix = [];
  const rowRegex = /<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRegex.exec(sheetXml)) !== null) {
    const rowBody = rm[1];
    const rowCells = [];
    const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    let autoCol = 0;
    while ((cm = cellRegex.exec(rowBody)) !== null) {
      const attrs = cm[1] ?? "";
      const body = cm[2] ?? "";
      const refMatch = /\br="([A-Z]+)\d+"/.exec(attrs);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : autoCol;
      autoCol = colIdx + 1;
      const typeMatch = /\bt="([^"]+)"/.exec(attrs);
      const cellType = typeMatch ? typeMatch[1] : "";
      let val = "";
      if (cellType === "s") {
        const vMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
        const idx = vMatch ? Number(vMatch[1].trim()) : -1;
        val = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : "";
      } else if (cellType === "inlineStr") {
        const tMatches = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)];
        val = tMatches.map((t) => decodeXmlEntities(t[1])).join("");
      } else if (cellType === "b") {
        const vMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
        val = vMatch && vMatch[1].trim() === "1" ? "true" : "false";
      } else {
        const vMatch = /<v>([\s\S]*?)<\/v>/.exec(body);
        const rawVal = vMatch ? decodeXmlEntities(vMatch[1].trim()) : "";
        if (rawVal && (/^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$/.test(rawVal) || /^\d+\.0+$/.test(rawVal))) {
          const n = Number(rawVal);
          val = Number.isFinite(n) && Math.abs(n) < 1e15 && Math.abs(n - Math.round(n)) < 1e-4 ? String(Math.round(n)) : rawVal;
        } else {
          val = rawVal;
        }
      }
      while (rowCells.length <= colIdx) rowCells.push("");
      rowCells[colIdx] = val;
    }
    if (rowCells.some((c) => c.trim() !== "")) {
      matrix.push(rowCells);
    }
  }
  return matrix;
}
function parseXlsxBuffer(buf) {
  const entries = readZipEntries(buf);
  const sharedBuf = entries.get("xl/sharedStrings.xml");
  const sharedStrings = sharedBuf ? parseSharedStrings(sharedBuf.toString("utf8")) : [];
  let sheetPath = "xl/worksheets/sheet1.xml";
  let sheetName = "Hoja1";
  const wbXml = entries.get("xl/workbook.xml")?.toString("utf8");
  const relsXml = entries.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (wbXml) {
    const sheetTag = /<sheet\b([^>]+)\/?>/.exec(wbXml);
    if (sheetTag) {
      const nMatch = /\bname="([^"]+)"/.exec(sheetTag[1]);
      if (nMatch) sheetName = decodeXmlEntities(nMatch[1]);
      const rIdMatch = /\br:id="([^"]+)"/.exec(sheetTag[1]);
      if (rIdMatch && relsXml) {
        const relRegex = new RegExp(`<Relationship\\b[^>]*\\bId="${rIdMatch[1]}"[^>]*\\bTarget="([^"]+)"`);
        const relMatch = relRegex.exec(relsXml);
        if (relMatch) {
          const target = relMatch[1].replace(/^\/+/, "");
          sheetPath = target.startsWith("xl/") ? target : `xl/${target}`;
        }
      }
    }
  }
  let sheetBuf = entries.get(sheetPath);
  if (!sheetBuf) {
    const firstSheetKey = [...entries.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
    if (firstSheetKey) sheetBuf = entries.get(firstSheetKey);
  }
  if (!sheetBuf) throw new Error("No se encontr\xF3 ninguna hoja de c\xE1lculo dentro del archivo .xlsx.");
  const matrix = parseXlsxWorksheet(sheetBuf.toString("utf8"), sharedStrings);
  return matrixToParsedSheet(matrix, "XLSX", sheetName);
}
function detectDelimiter(sample) {
  const firstLine = sample.split(/\r?\n/)[0] ?? "";
  const counts = [
    { d: ";", n: (firstLine.match(/;/g) || []).length },
    { d: ",", n: (firstLine.match(/,/g) || []).length },
    { d: "	", n: (firstLine.match(/\t/g) || []).length }
  ].sort((a, b) => b.n - a.n);
  return counts[0].n > 0 ? counts[0].d : ",";
}
function parseCsvText(rawText) {
  const text = rawText.replace(/^\uFEFF/, "");
  const delim = detectDelimiter(text);
  const matrix = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((c) => c !== "")) matrix.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell.trim());
      if (row.some((c) => c !== "")) matrix.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c !== "")) matrix.push(row);
  }
  return matrixToParsedSheet(matrix, "CSV", "CSV");
}
function matrixToParsedSheet(matrix, format, sheetName) {
  if (matrix.length === 0) return { format, sheetName, headers: [], rows: [] };
  const rawHeaders = matrix[0].map((h, i) => h.trim() ? h.trim() : `col_${i + 1}`);
  const seen = /* @__PURE__ */ new Map();
  const headers = rawHeaders.map((h) => {
    const count = seen.get(h) ?? 0;
    seen.set(h, count + 1);
    return count === 0 ? h : `${h}_${count + 1}`;
  });
  const rows = [];
  for (let r = 1; r < matrix.length; r++) {
    const vals = matrix[r];
    const obj = {};
    let hasValue = false;
    for (let c = 0; c < headers.length; c++) {
      const v = (vals[c] ?? "").trim();
      obj[headers[c]] = v;
      if (v !== "") hasValue = true;
    }
    if (hasValue) rows.push(obj);
  }
  return { format, sheetName, headers, rows };
}
function parseSpreadsheetInput(input) {
  if (input.contentBase64) {
    const cleanB64 = input.contentBase64.replace(/^data:[^;]+;base64,/, "").trim();
    const buf = Buffer.from(cleanB64, "base64");
    const isZip = buf.length >= 4 && buf[0] === 80 && buf[1] === 75 && buf[2] === 3 && buf[3] === 4;
    if (isZip || (input.fileName ?? "").toLowerCase().endsWith(".xlsx")) {
      return parseXlsxBuffer(buf);
    }
    return parseCsvText(buf.toString("utf8"));
  }
  if (typeof input.csvText === "string") {
    return parseCsvText(input.csvText);
  }
  throw new Error("Env\xEDa un archivo Excel (.xlsx) o CSV v\xE1lido.");
}
var HEADER_ALIASES = {
  full_name: /^(nombre(_?completo)?|full_?name|cliente|contacto|titular|representante|razon_?social|name)$/i,
  business_name: /^(negocio|empresa|comercio|razon_?social|nombre_?comercial|business(_?name)?|tienda|bodega|company)$/i,
  phone_raw: /^(tel_?principal|telefono|tel|celular|movil|whatsapp|whatsapp_?phone|phone(_?raw|_?e164)?|numero|fono|contacto_?tel)$/i,
  alt_phone: /^(whatsapp|tel_?extra|telefono_?2|celular_?2|alt_?phone|otro_?telefono|telefono_?alterno)$/i,
  ruc: /^(ruc|ruc_?empresa|tax_?id|numero_?ruc)$/i,
  dni: /^(dni|documento|doc|nro_?doc|ce|carnet)$/i,
  email: /^(email_?principal|email|correo|correo_?electronico|mail)$/i,
  city: /^(zona|ciudad|city|departamento|provincia|region)$/i,
  district: /^(distrito|district|barrio)$/i,
  segment: /^(nicho|categoria|segmento|rubro|giro|vertical|category|segment|plan)$/i,
  kyc_status: /^(kyc|kyc_?status|estado_?kyc|estado_?registro|etapa|tier)$/i,
  debt_soles: /^(deuda|saldo|monto|monto_?pendiente|debt|cuota|importe)$/i,
  priority: /^(prioridad|priority|pre_?score|puntaje_?sdr|score|peso)$/i,
  external_key: /^(place_?id|id|id_?externo|external_?key|codigo|codigo_?cliente)$/i
};
function normalizeHeaderKey(h) {
  return h.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}
function autoMapColumns(headers) {
  const mapping = {};
  const normalized = headers.map((h) => ({ raw: h, norm: normalizeHeaderKey(h) }));
  for (const [field, regex] of Object.entries(HEADER_ALIASES)) {
    const exact = normalized.find((h) => regex.test(h.norm));
    if (exact) {
      mapping[field] = exact.raw;
    }
  }
  const waCol = normalized.find((h) => /^whatsapp(_?phone)?$/.test(h.norm) && h.raw !== mapping.phone_raw);
  if (waCol) mapping.alt_phone = waCol.raw;
  if (!mapping.phone_raw) {
    const p = normalized.find((h) => /tel|cel|whats|fono|phone|movil/.test(h.norm));
    if (p) mapping.phone_raw = p.raw;
  }
  if (!mapping.full_name) {
    const n = normalized.find((h) => /nomb|client|contact|titular|razon/.test(h.norm));
    if (n) mapping.full_name = n.raw;
  }
  if (!mapping.business_name) {
    const b = normalized.find((h) => /negoc|empres|comerc|tiend|razon/.test(h.norm));
    if (b && b.raw !== mapping.full_name) mapping.business_name = b.raw;
  }
  return mapping;
}
function normalizePeruPhone(raw) {
  const parts = String(raw ?? "").split(/[,/|;]+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    for (const p of parts) {
      const r = normalizePeruPhone(p);
      if (r.valid) return r;
    }
  }
  const rawTrim = parts[0] ?? "";
  if (!rawTrim) return { e164: "", valid: false };
  let trimmed = rawTrim;
  if (/^\d+(?:\.\d+)?[eE][+-]?\d+$/.test(rawTrim)) {
    const n = Number(rawTrim);
    if (Number.isFinite(n) && Math.abs(n) < 1e15) trimmed = String(Math.round(n));
  }
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (!digits) return { e164: "", valid: false };
  if (/^9\d{8}$/.test(digits)) return { e164: `+51${digits}`, valid: true };
  if (/^519\d{8}$/.test(digits)) return { e164: `+${digits}`, valid: true };
  if (/^00519\d{8}$/.test(digits)) return { e164: `+${digits.slice(2)}`, valid: true };
  if (/^0?1\d{7}$/.test(digits)) return { e164: `+51${digits.replace(/^0/, "")}`, valid: true };
  if (/^511\d{7}$/.test(digits)) return { e164: `+${digits}`, valid: true };
  if (/^0?[4-8]\d{7}$/.test(digits)) return { e164: `+51${digits.replace(/^0/, "")}`, valid: true };
  if (/^51[4-8]\d{7}$/.test(digits)) return { e164: `+${digits}`, valid: true };
  if (hasPlus && digits.length >= 8 && digits.length <= 15) return { e164: `+${digits}`, valid: true };
  return { e164: digits.length >= 7 ? `+${digits}` : "", valid: false };
}
function cleanRuc(raw) {
  let s = String(raw ?? "").trim();
  if (/^\d+(?:\.\d+)?[eE][+-]?\d+$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n) && Math.abs(n) < 1e15) s = String(Math.round(n));
  }
  const digits = s.replace(/\D/g, "");
  return /^(10|15|17|20)\d{9}$/.test(digits) ? digits : null;
}
function cleanDni(raw) {
  const digits = String(raw ?? "").replace(/\D/g, "");
  return /^\d{8,9}$/.test(digits) ? digits : null;
}
function parseMoneyToCents(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.max(0, Math.round(raw * 100));
  const cleaned = String(raw ?? "").replace(/S\/|PEN|\s/gi, "").replace(/,/g, ".").replace(/[^0-9.-]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
}
function buildCsvBuffer(headers, rows) {
  const esc = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",;\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))];
  return Buffer.from("\uFEFF" + lines.join("\r\n"), "utf8");
}
var CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 4294967295;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 255] ^ c >>> 8;
  }
  return (c ^ 4294967295) >>> 0;
}
function buildZipBuffer(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const crc = crc32(file.data);
    const compressed = zlib.deflateRawSync(file.data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(67324752, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(33639248, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(101010256, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}
function buildXlsxBuffer(sheetName, headers, rows) {
  const safeSheet = escapeXml(sheetName.replace(/[\\/?*[\]:]/g, "").slice(0, 31) || "Clientes");
  const allRows = [headers, ...rows];
  const xmlRows = allRows.map((cells, rIdx) => {
    const rNum = rIdx + 1;
    const xmlCells = cells.map((val, cIdx) => {
      const ref = `${colIndexToLetters(cIdx)}${rNum}`;
      if (typeof val === "number" && Number.isFinite(val)) {
        return `<c r="${ref}"><v>${val}</v></c>`;
      }
      const str = escapeXml(String(val ?? ""));
      return `<c r="${ref}" t="inlineStr"><is><t>${str}</t></is></c>`;
    });
    return `<row r="${rNum}">${xmlCells.join("")}</row>`;
  });
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${xmlRows.join("")}</sheetData></worksheet>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${safeSheet}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`;
  return buildZipBuffer([
    { name: "[Content_Types].xml", data: Buffer.from(contentTypesXml, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rootRelsXml, "utf8") },
    { name: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(wbRelsXml, "utf8") },
    { name: "xl/worksheets/sheet1.xml", data: Buffer.from(sheetXml, "utf8") }
  ]);
}

// backend/src/calling/kuotaSync.service.ts
function sanitizeText(v, max = 140) {
  return String(v ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max);
}
function mapRowsToContacts(rows, mapping) {
  const mappedCols = new Set(Object.values(mapping).filter(Boolean));
  return rows.map((r) => {
    const get = (k) => {
      const col = mapping[k];
      return col ? (r[col] ?? "").trim() : "";
    };
    const custom = {};
    for (const [k, v] of Object.entries(r)) {
      if (!mappedCols.has(k) && v.trim() !== "") custom[k] = v.trim().slice(0, 200);
    }
    const rawName = get("full_name") || get("business_name") || "Cliente Kuota";
    const prioStr = get("priority");
    const rawPrio = prioStr !== "" ? Number(prioStr) : NaN;
    const scaledPrio = Number.isFinite(rawPrio) ? rawPrio <= 15 && rawPrio >= 0 ? Math.min(98, Math.max(40, Math.round(45 + rawPrio * 4.5))) : Math.min(100, Math.max(1, Math.round(rawPrio))) : 50;
    const biz = sanitizeText(get("business_name"), 120) || sanitizeText(rawName, 120) || null;
    const altPhoneRaw = get("alt_phone") || (typeof custom.whatsapp === "string" ? custom.whatsapp : "") || (typeof custom.tel_extra === "string" ? custom.tel_extra : "") || null;
    return {
      external_key: get("external_key") || null,
      full_name: sanitizeText(rawName, 120) || "Cliente Kuota",
      business_name: biz,
      phone_raw: get("phone_raw"),
      alt_phone_raw: altPhoneRaw,
      ruc: cleanRuc(get("ruc")),
      dni: cleanDni(get("dni")),
      email: sanitizeText(get("email"), 120) || null,
      city: sanitizeText(get("city"), 60) || "Lima",
      district: sanitizeText(get("district"), 60) || null,
      segment: sanitizeText(get("segment"), 60).toUpperCase() || "GENERAL",
      kyc_status: sanitizeText(get("kyc_status"), 40).toUpperCase() || null,
      debt_cents: parseMoneyToCents(get("debt_soles")),
      priority: scaledPrio,
      custom_fields: custom
    };
  });
}
async function refreshListCounters(listId) {
  const counts = await db.get(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status NOT IN ('INVALID', 'DNC') THEN 1 ELSE 0 END) AS valid
     FROM cx_contacts WHERE list_id = ?`,
    listId
  );
  const ts = nowIso();
  await db.run(
    `UPDATE cx_contact_lists
     SET total_contacts = ?, valid_contacts = ?, last_refreshed_at = ?, updated_at = ?
     WHERE id = ?`,
    Number(counts?.total ?? 0),
    Number(counts?.valid ?? 0),
    ts,
    ts,
    listId
  );
}
async function upsertContactsBatch(opts) {
  const importId = randomId("imp", 8);
  const ts = nowIso();
  const maxAttempts = Math.min(20, Math.max(1, opts.maxAttempts ?? 5));
  const dncRows = await db.all(
    "SELECT phone_e164, expires_at FROM cx_dnc_numbers"
  );
  const dncSet = new Set(
    dncRows.filter((d) => !d.expires_at || d.expires_at > ts).map((d) => d.phone_e164)
  );
  let inserted = 0;
  let updated = 0;
  let skippedDnc = 0;
  let invalid = 0;
  const errors = [];
  await db.tx(async () => {
    if (opts.strategy === "REPLACE_PENDING") {
      await db.run(
        `DELETE FROM cx_contacts WHERE list_id = ? AND status IN ('NEW', 'QUEUED', 'INVALID') AND attempts = 0`,
        opts.listId
      );
    }
    const seenInBatch = /* @__PURE__ */ new Set();
    for (let idx = 0; idx < opts.contacts.length; idx++) {
      const c = opts.contacts[idx];
      const norm = normalizePeruPhone(c.phone_raw);
      if (!norm.valid || !norm.e164) {
        invalid++;
        if (errors.length < 25) {
          errors.push({ row: idx + 1, reason: "Tel\xE9fono inv\xE1lido (usa 9 d\xEDgitos Per\xFA o formato +51)", phone: c.phone_raw });
        }
        continue;
      }
      const altNorm = c.alt_phone_raw ? normalizePeruPhone(c.alt_phone_raw) : { e164: "", valid: false };
      const isDnc = dncSet.has(norm.e164);
      if (isDnc) skippedDnc++;
      if (seenInBatch.has(norm.e164)) {
        updated++;
        continue;
      }
      seenInBatch.add(norm.e164);
      const fullName = sanitizeText(c.full_name, 120) || "Cliente Kuota";
      const businessName = c.business_name ? sanitizeText(c.business_name, 120) : null;
      const ruc = cleanRuc(c.ruc);
      const dni = cleanDni(c.dni);
      const email = c.email ? sanitizeText(c.email, 120) : null;
      const city = sanitizeText(c.city || "Lima", 60) || "Lima";
      const district = c.district ? sanitizeText(c.district, 60) : null;
      const segment = sanitizeText(c.segment || "GENERAL", 60).toUpperCase() || "GENERAL";
      const kycStatus = c.kyc_status ? sanitizeText(c.kyc_status, 40).toUpperCase() : null;
      const debtCents = Math.max(0, Math.round(Number(c.debt_cents ?? 0)));
      const priority = Math.min(100, Math.max(1, Math.round(Number(c.priority ?? 50))));
      const customJson = JSON.stringify(c.custom_fields ?? {});
      let existing = await db.get(
        "SELECT id, status FROM cx_contacts WHERE list_id = ? AND phone_e164 = ?",
        opts.listId,
        norm.e164
      );
      if (!existing && opts.strategy === "UPSERT_DOC" && (ruc || dni)) {
        existing = await db.get(
          `SELECT id, status FROM cx_contacts
           WHERE list_id = ? AND ((? IS NOT NULL AND ruc = ?) OR (? IS NOT NULL AND dni = ?))
           LIMIT 1`,
          opts.listId,
          ruc,
          ruc,
          dni,
          dni
        );
      }
      if (existing) {
        if (opts.strategy === "APPEND") {
          updated++;
          continue;
        }
        const nextStatus = isDnc ? "DNC" : existing.status;
        await db.run(
          `UPDATE cx_contacts
           SET full_name = ?, business_name = COALESCE(?, business_name),
               ruc = COALESCE(?, ruc), dni = COALESCE(?, dni),
               kuota_merchant_id = COALESCE(?, kuota_merchant_id),
               kuota_provider_id = COALESCE(?, kuota_provider_id),
               kuota_lead_id = COALESCE(?, kuota_lead_id),
               alt_phone_e164 = COALESCE(?, alt_phone_e164),
               email = COALESCE(?, email),
               city = COALESCE(?, city),
               district = COALESCE(?, district),
               segment = ?, kyc_status = COALESCE(?, kyc_status),
               debt_cents = ?, priority = ?, custom_fields_json = ?,
               status = ?, source_batch_id = ?, updated_at = ?
           WHERE id = ?`,
          fullName,
          businessName,
          ruc,
          dni,
          c.kuota_merchant_id ?? null,
          c.kuota_provider_id ?? null,
          c.kuota_lead_id ?? null,
          altNorm.valid ? altNorm.e164 : null,
          email,
          city,
          district,
          segment,
          kycStatus,
          debtCents,
          priority,
          customJson,
          nextStatus,
          importId,
          ts,
          existing.id
        );
        updated++;
      } else {
        const contactId = randomId("ctc", 8);
        await db.run(
          `INSERT INTO cx_contacts (
             id, list_id, external_key, kuota_merchant_id, kuota_provider_id, kuota_lead_id,
             full_name, business_name, ruc, dni, phone_raw, phone_e164, alt_phone_e164,
             email, city, district, segment, kyc_status, debt_cents, priority,
             custom_fields_json, status, attempts, max_attempts, source_batch_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
          contactId,
          opts.listId,
          c.external_key ?? null,
          c.kuota_merchant_id ?? null,
          c.kuota_provider_id ?? null,
          c.kuota_lead_id ?? null,
          fullName,
          businessName,
          ruc,
          dni,
          sanitizeText(c.phone_raw, 40),
          norm.e164,
          altNorm.valid ? altNorm.e164 : null,
          email,
          city,
          district,
          segment,
          kycStatus,
          debtCents,
          priority,
          customJson,
          isDnc ? "DNC" : "NEW",
          maxAttempts,
          importId,
          ts,
          ts
        );
        inserted++;
      }
    }
    await db.run(
      `INSERT INTO cx_list_imports (
         id, list_id, file_name, format, strategy, rows_total, rows_inserted, rows_updated,
         rows_skipped_dnc, rows_invalid, column_mapping_json, errors_sample_json, imported_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      importId,
      opts.listId,
      sanitizeText(opts.fileName, 140) || "import",
      opts.format,
      opts.strategy,
      opts.contacts.length,
      inserted,
      updated,
      skippedDnc,
      invalid,
      JSON.stringify(opts.columnMapping ?? {}),
      JSON.stringify(errors),
      opts.importedBy,
      ts
    );
  });
  await refreshListCounters(opts.listId);
  return {
    import_id: importId,
    list_id: opts.listId,
    rows_total: opts.contacts.length,
    rows_inserted: inserted,
    rows_updated: updated,
    rows_skipped_dnc: skippedDnc,
    rows_invalid: invalid,
    errors_sample: errors
  };
}
async function syncListFromKuotaDb(opts) {
  const limit = Math.min(2e3, Math.max(1, opts.limit ?? 500));
  const contacts = [];
  if (opts.source === "KUOTA_KYC_PENDING") {
    const rows = await db.all(
      `SELECT mp.id AS merchant_id, mp.full_name, mp.business_name, mp.ruc, mp.dni,
              COALESCE(mp.phone, u.phone) AS phone, mp.city, mp.district, mp.category, mp.kyc_status
       FROM merchant_profiles mp
       LEFT JOIN users u ON u.id = mp.user_id
       WHERE COALESCE(mp.kyc_status, 'PENDING') <> 'APPROVED'
         AND COALESCE(mp.phone, u.phone) IS NOT NULL
       ORDER BY mp.updated_at DESC
       LIMIT ?`,
      limit
    );
    for (const r of rows) {
      contacts.push({
        external_key: r.merchant_id,
        kuota_merchant_id: r.merchant_id,
        full_name: r.full_name || r.business_name || "Emprendedor Kuota",
        business_name: r.business_name || null,
        ruc: r.ruc,
        dni: r.dni,
        phone_raw: r.phone || "",
        city: r.city || "Lima",
        district: r.district || null,
        segment: r.category || "KYC_PENDIENTE",
        kyc_status: r.kyc_status || "PENDING",
        priority: 85,
        custom_fields: { source: "KUOTA_KYC_PENDING" }
      });
    }
  } else if (opts.source === "KUOTA_MERCHANTS") {
    const rows = await db.all(
      `SELECT mp.id AS merchant_id, mp.full_name, mp.business_name, mp.ruc, mp.dni,
              COALESCE(mp.phone, u.phone) AS phone, mp.city, mp.district, mp.category, mp.kyc_status,
              cl.level AS credit_level, cl.total_limit_cents, cl.used_cents, cs.score
       FROM merchant_profiles mp
       LEFT JOIN users u ON u.id = mp.user_id
       LEFT JOIN credit_lines cl ON cl.merchant_id = mp.id
       LEFT JOIN credit_scores cs ON cs.merchant_id = mp.id
       WHERE COALESCE(mp.phone, u.phone) IS NOT NULL
       ORDER BY mp.updated_at DESC
       LIMIT ?`,
      limit
    );
    for (const r of rows) {
      contacts.push({
        external_key: r.merchant_id,
        kuota_merchant_id: r.merchant_id,
        full_name: r.full_name || r.business_name || "Comercio Kuota",
        business_name: r.business_name || null,
        ruc: r.ruc,
        dni: r.dni,
        phone_raw: r.phone || "",
        city: r.city || "Lima",
        district: r.district || null,
        segment: r.category || "COMERCIO_ACTIVO",
        kyc_status: r.kyc_status || "PENDING",
        debt_cents: Number(r.used_cents ?? 0),
        priority: 70,
        custom_fields: {
          credit_level: r.credit_level ?? 1,
          credit_score: r.score ?? 720,
          total_limit_soles: Number(r.total_limit_cents ?? 0) / 100
        }
      });
    }
  } else if (opts.source === "KUOTA_PROVIDERS") {
    const rows = await db.all(
      `SELECT pp.id AS provider_id, pp.legal_name, pp.ruc, pp.legal_rep_dni,
              COALESCE(pp.whatsapp, u.phone) AS phone, pp.category, pp.kyc_status, pp.approved_limit_cents
       FROM provider_profiles pp
       LEFT JOIN users u ON u.id = pp.user_id
       WHERE COALESCE(pp.whatsapp, u.phone) IS NOT NULL
       ORDER BY pp.updated_at DESC
       LIMIT ?`,
      limit
    );
    for (const r of rows) {
      contacts.push({
        external_key: r.provider_id,
        kuota_provider_id: r.provider_id,
        full_name: r.legal_name || "Proveedor Kuota",
        business_name: r.legal_name || null,
        ruc: r.ruc,
        dni: r.legal_rep_dni,
        phone_raw: r.phone || "",
        city: "Lima",
        segment: r.category || "PROVEEDOR_B2B",
        kyc_status: r.kyc_status || "PENDING",
        priority: 80,
        custom_fields: { approved_limit_soles: Number(r.approved_limit_cents ?? 0) / 100 }
      });
    }
  } else if (opts.source === "KUOTA_AGENTIC_LEADS") {
    const rows = await db.all(
      `SELECT id, business_name, vertical, whatsapp_phone, city, catalog_channel, notes, status
       FROM agentic_merchant_leads
       ORDER BY created_at DESC
       LIMIT ?`,
      limit
    );
    for (const r of rows) {
      contacts.push({
        external_key: r.id,
        kuota_lead_id: r.id,
        full_name: r.business_name,
        business_name: r.business_name,
        phone_raw: r.whatsapp_phone || "",
        city: r.city || "Lima",
        segment: r.vertical || "AGENTIC_LEAD",
        kyc_status: r.status || "NEW",
        priority: 90,
        custom_fields: { catalog_channel: r.catalog_channel, notes: r.notes }
      });
    }
  } else if (opts.source === "KUOTA_SUNAT_RUC") {
    const rows = await db.all(
      `SELECT b.id, b.ruc, b.razon_social, b.nombre_comercial, b.actividad_principal,
              b.departamento, b.distrito, b.estado_contribuyente,
              COALESCE(mp.phone, pp.whatsapp, u.phone) AS phone, mp.id AS merchant_id
       FROM businesses b
       LEFT JOIN merchant_profiles mp ON mp.ruc = b.ruc
       LEFT JOIN provider_profiles pp ON pp.ruc = b.ruc
       LEFT JOIN users u ON u.id = COALESCE(mp.user_id, pp.user_id)
       WHERE COALESCE(mp.phone, pp.whatsapp, u.phone) IS NOT NULL
       ORDER BY b.created_at DESC
       LIMIT ?`,
      limit
    );
    for (const r of rows) {
      contacts.push({
        external_key: r.id,
        kuota_merchant_id: r.merchant_id || null,
        full_name: r.nombre_comercial || r.razon_social,
        business_name: r.razon_social,
        ruc: r.ruc,
        phone_raw: r.phone || "",
        city: r.departamento || "Lima",
        district: r.distrito || null,
        segment: r.actividad_principal || "SUNAT_RUC",
        kyc_status: r.estado_contribuyente || "ACTIVO",
        priority: 75,
        custom_fields: { sunat_estado: r.estado_contribuyente }
      });
    }
  } else if (opts.source === "KUOTA_COLLECTIONS") {
    const instRows = await db.all(
      `SELECT mp.id AS merchant_id, mp.full_name, mp.business_name, mp.ruc, mp.dni,
              COALESCE(mp.phone, u.phone) AS phone, mp.city, mp.district,
              SUM(i.amount_cents) AS pending_cents, MAX(i.late_days) AS max_late_days,
              MIN(i.due_date) AS earliest_due
       FROM installments i
       JOIN credit_purchases cp ON cp.id = i.purchase_id
       JOIN merchant_profiles mp ON mp.id = cp.merchant_id
       LEFT JOIN users u ON u.id = mp.user_id
       WHERE i.status IN ('PENDING', 'LATE', 'OVERDUE')
         AND COALESCE(mp.phone, u.phone) IS NOT NULL
       GROUP BY mp.id, mp.full_name, mp.business_name, mp.ruc, mp.dni, mp.phone, u.phone, mp.city, mp.district
       ORDER BY MAX(i.late_days) DESC, SUM(i.amount_cents) DESC
       LIMIT ?`,
      limit
    );
    for (const r of instRows) {
      const late = Number(r.max_late_days ?? 0);
      contacts.push({
        external_key: `col_${r.merchant_id}`,
        kuota_merchant_id: r.merchant_id,
        full_name: r.full_name || r.business_name || "Cliente Kuota",
        business_name: r.business_name || null,
        ruc: r.ruc,
        dni: r.dni,
        phone_raw: r.phone || "",
        city: r.city || "Lima",
        district: r.district || null,
        segment: late > 0 ? "COBRANZA_MORA" : "COBRANZA_PREVENTIVA",
        kyc_status: "APPROVED",
        debt_cents: Number(r.pending_cents ?? 0),
        priority: late > 0 ? 98 : 82,
        custom_fields: { max_late_days: late, earliest_due: r.earliest_due }
      });
    }
    const fiadoRows = await db.all(
      `SELECT id, merchant_id, customer_name, customer_phone, concept, (total_cents - paid_cents) AS pending_cents, due_date
       FROM merchant_receivables
       WHERE status = 'OPEN' AND (total_cents - paid_cents) > 0 AND customer_phone IS NOT NULL
       ORDER BY due_date ASC
       LIMIT ?`,
      limit
    );
    for (const f of fiadoRows) {
      contacts.push({
        external_key: `fiado_${f.id}`,
        kuota_merchant_id: f.merchant_id,
        full_name: f.customer_name,
        business_name: f.concept,
        phone_raw: f.customer_phone || "",
        city: "Lima",
        segment: "FIADO_COBRANZA",
        debt_cents: Number(f.pending_cents ?? 0),
        priority: 88,
        custom_fields: { receivable_id: f.id, due_date: f.due_date }
      });
    }
  }
  return upsertContactsBatch({
    listId: opts.listId,
    contacts,
    fileName: `sync:${opts.source}`,
    format: "KUOTA_DB",
    strategy: opts.strategy ?? "UPSERT_PHONE",
    importedBy: opts.importedBy
  });
}
async function sendCallWhatsApp(opts) {
  let cfg;
  if (opts.merchantId) {
    cfg = await db.get("SELECT * FROM agent_configs WHERE merchant_id = ?", opts.merchantId);
  }
  const result = cfg ? await sendMerchantWhatsAppText(cfg, opts.toPhone, opts.message) : await sendWhatsAppText(opts.toPhone, opts.message);
  const ts = nowIso();
  await db.run(
    "UPDATE cx_calls SET whatsapp_sent_count = whatsapp_sent_count + 1, updated_at = ? WHERE id = ?",
    ts,
    opts.callId
  );
  await db.run(
    "INSERT INTO cx_call_events (id, call_id, event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    randomId("cev", 8),
    opts.callId,
    "WHATSAPP_SENT",
    opts.actor,
    JSON.stringify({ to: opts.toPhone, provider: result.provider, ok: result.delivered, preview: opts.message.slice(0, 140) }),
    ts
  );
  return { ok: result.delivered, provider: result.provider, external_id: result.message_id ?? null, error: result.error };
}
async function issueCallPaymentOrActivationLink(opts) {
  const ts = nowIso();
  const amountCents = Math.round(Number(opts.amountCents ?? 0));
  let resolvedMerchantId = opts.merchantId || null;
  if (!resolvedMerchantId && amountCents >= 1e3) {
    const firstMerchant = await db.get("SELECT id FROM merchant_profiles ORDER BY updated_at DESC LIMIT 1");
    if (firstMerchant) resolvedMerchantId = firstMerchant.id;
  }
  let linkType = "ACTIVATION_LINK";
  let linkId = null;
  const studioBase = (process.env.KUOTA_STUDIO_URL || "https://kuota-studio.vercel.app").replace(/\/$/, "");
  let url = `${studioBase}/agentic?utm_source=kuota_cx&phone=${encodeURIComponent(opts.toPhone)}`;
  if (resolvedMerchantId && amountCents >= 1e3 && amountCents <= 1e7) {
    const id = randomId("lnk", 8);
    const token = randomToken(16);
    const f = computeFees(amountCents, config.feeBps);
    const expiresAt = addHours(/* @__PURE__ */ new Date(), 48).toISOString();
    const sig = signLink({
      id,
      merchant_id: resolvedMerchantId,
      token,
      amount_cents: amountCents,
      fee_cents: f.fee,
      net_cents: f.net,
      currency: "PEN",
      expires_at: expiresAt
    });
    const concept = sanitizeText(opts.concept || `Cobro Kuota CX \xB7 ${opts.contactName}`, 120);
    await paymentsDb.run(
      `INSERT INTO payment_links (
         id, merchant_id, token, amount_cents, fee_cents, net_cents, fee_bps,
         currency, concept, customer_name, customer_phone, status, expires_at,
         sig, issued_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PEN', ?, ?, ?, 'ACTIVE', ?, ?, ?, ?)`,
      id,
      resolvedMerchantId,
      token,
      amountCents,
      f.fee,
      f.net,
      config.feeBps,
      concept,
      sanitizeText(opts.contactName, 80),
      opts.toPhone,
      expiresAt,
      sig,
      ts,
      ts
    );
    await paymentEvent(id, "ISSUED", { via: "kuota_cx_call", call_id: opts.callId, actor: opts.actor });
    linkType = "PAYMENT_LINK";
    linkId = id;
    url = payUrl(token);
  }
  await db.run(
    "UPDATE cx_calls SET payment_link_id = ?, payment_link_url = ?, updated_at = ? WHERE id = ?",
    linkId,
    url,
    ts,
    opts.callId
  );
  await db.run(
    "INSERT INTO cx_call_events (id, call_id, event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    randomId("cev", 8),
    opts.callId,
    linkType === "PAYMENT_LINK" ? "PAYMENT_LINK_ISSUED" : "ACTIVATION_LINK_ISSUED",
    opts.actor,
    JSON.stringify({ link_id: linkId, url, amount_cents: amountCents }),
    ts
  );
  let waRes;
  if (opts.sendViaWhatsapp) {
    const text = linkType === "PAYMENT_LINK" ? `Hola ${opts.contactName}, desde Kuota te enviamos tu link seguro de pago por ${formatSoles(amountCents)}: ${url}` : `Hola ${opts.contactName}, gracias por conversar con Kuota. Completa tu registro/activaci\xF3n aqu\xED: ${url}`;
    waRes = await sendCallWhatsApp({
      callId: opts.callId,
      toPhone: opts.toPhone,
      message: text,
      merchantId: resolvedMerchantId,
      actor: opts.actor
    });
  }
  return { link_type: linkType, link_id: linkId, url, amount_cents: amountCents, whatsapp: waRes };
}

// backend/src/calling/predictivePacer.ts
function computePredictivePacing(input) {
  const avail = Math.max(0, Math.floor(input.availableAgents));
  const onCall = Math.max(0, Math.floor(input.onCallAgents));
  const inFlight = Math.max(0, Math.floor(input.inFlightDialing));
  const attempts = Math.max(0, input.recentAttempts);
  const answered = Math.max(0, input.recentHumanAnswers + input.recentMachineAnswers);
  const connectRate = attempts >= 10 ? Math.min(0.95, Math.max(0.08, answered / attempts)) : 0.35;
  const humanRate = answered >= 5 ? Math.min(0.98, Math.max(0.25, input.recentHumanAnswers / answered)) : input.amdEnabled ? 0.72 : 0.9;
  const abandonRate = input.recentHumanAnswers >= 5 ? input.recentAbandoned / input.recentHumanAnswers * 100 : 0;
  if (input.mode === "PREVIEW") {
    return {
      mode: input.mode,
      callsToLaunch: 0,
      effectiveRatio: 1,
      connectRatePct: Number((connectRate * 100).toFixed(1)),
      humanRatePct: Number((humanRate * 100).toFixed(1)),
      abandonRatePct: Number(abandonRate.toFixed(2)),
      throttledByAbandonGuard: false,
      reason: "Modo Preview: cada agente selecciona o solicita su pr\xF3ximo cliente antes de marcar."
    };
  }
  if (avail === 0 && (input.mode !== "PREDICTIVE" || onCall === 0)) {
    return {
      mode: input.mode,
      callsToLaunch: 0,
      effectiveRatio: 1,
      connectRatePct: Number((connectRate * 100).toFixed(1)),
      humanRatePct: Number((humanRate * 100).toFixed(1)),
      abandonRatePct: Number(abandonRate.toFixed(2)),
      throttledByAbandonGuard: false,
      reason: "Sin agentes disponibles en cola."
    };
  }
  if (input.mode === "PROGRESSIVE") {
    const needed2 = Math.max(0, avail - inFlight);
    return {
      mode: input.mode,
      callsToLaunch: needed2,
      effectiveRatio: 1,
      connectRatePct: Number((connectRate * 100).toFixed(1)),
      humanRatePct: Number((humanRate * 100).toFixed(1)),
      abandonRatePct: Number(abandonRate.toFixed(2)),
      throttledByAbandonGuard: false,
      reason: needed2 > 0 ? `Progresivo 1:1 lanzando ${needed2} llamada(s) para ${avail} agente(s) libres.` : "Cupo 1:1 cubierto en vuelo."
    };
  }
  if (input.mode === "POWER") {
    const ratio = Math.min(4, Math.max(1, Number(input.configuredRatio) || 1.5));
    const targetInFlight2 = Math.ceil(avail * ratio);
    const needed2 = Math.max(0, targetInFlight2 - inFlight);
    return {
      mode: input.mode,
      callsToLaunch: needed2,
      effectiveRatio: Number(ratio.toFixed(2)),
      connectRatePct: Number((connectRate * 100).toFixed(1)),
      humanRatePct: Number((humanRate * 100).toFixed(1)),
      abandonRatePct: Number(abandonRate.toFixed(2)),
      throttledByAbandonGuard: false,
      reason: needed2 > 0 ? `Power Dialer (${ratio.toFixed(2)}x) lanzando ${needed2} llamada(s).` : "Capacidad Power cubierta."
    };
  }
  const maxConfigured = Math.min(5, Math.max(1, Number(input.configuredRatio) || 2.2));
  const targetAbandon = Math.min(10, Math.max(0.5, Number(input.targetAbandonPct) || 3));
  const effectiveHumanConnect = Math.max(0.1, connectRate * humanRate);
  let dynamicRatio = Math.min(maxConfigured, Math.max(1, 1 / effectiveHumanConnect * 0.8));
  let throttled = false;
  if (abandonRate >= targetAbandon) {
    dynamicRatio = 1;
    throttled = true;
  } else if (abandonRate >= targetAbandon * 0.75) {
    dynamicRatio = Math.max(1, dynamicRatio * 0.7);
    throttled = true;
  }
  const avgTalk = Math.max(30, input.avgTalkSec || 120);
  const avgRing = Math.max(8, input.avgRingSec || 18);
  const expectedFreeSoon = throttled ? 0 : Math.floor(onCall * avgRing / avgTalk);
  const effectiveAgentCapacity = avail + expectedFreeSoon;
  const targetInFlight = Math.min(25, Math.ceil(effectiveAgentCapacity * dynamicRatio));
  const needed = Math.max(0, targetInFlight - inFlight);
  return {
    mode: input.mode,
    callsToLaunch: needed,
    effectiveRatio: Number(dynamicRatio.toFixed(2)),
    connectRatePct: Number((connectRate * 100).toFixed(1)),
    humanRatePct: Number((humanRate * 100).toFixed(1)),
    abandonRatePct: Number(abandonRate.toFixed(2)),
    throttledByAbandonGuard: throttled,
    reason: throttled ? `Guardia de abandono activa (${abandonRate.toFixed(1)}% vs l\xEDmite ${targetAbandon}%): ratio reducido a ${dynamicRatio.toFixed(2)}x.` : needed > 0 ? `Predictivo din\xE1mico ${dynamicRatio.toFixed(2)}x lanzando ${needed} llamada(s) (capacidad efectiva ${effectiveAgentCapacity} agentes).` : `Predictivo en equilibrio (${inFlight}/${targetInFlight} llamadas en vuelo).`
  };
}
var WEEKDAY_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
};
function isWithinCallingWindow(opts) {
  const tz = opts.timezone || "America/Lima";
  const now = opts.now ?? /* @__PURE__ */ new Date();
  const allowedDays = Array.isArray(opts.allowedDays) && opts.allowedDays.length > 0 ? opts.allowedDays : [1, 2, 3, 4, 5, 6];
  const start = opts.windowStart || "08:00";
  const end = opts.windowEnd || "20:00";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(now);
  const wdStr = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const hh = parts.find((p) => p.type === "hour")?.value ?? "12";
  const mm = parts.find((p) => p.type === "minute")?.value ?? "00";
  const localTime = `${hh === "24" ? "00" : hh}:${mm}`;
  const dow = WEEKDAY_MAP[wdStr] ?? 1;
  if (!allowedDays.includes(dow)) {
    return {
      allowed: false,
      localTime,
      localDayOfWeek: dow,
      timezone: tz,
      window: `${start}-${end}`,
      reason: `D\xEDa no habilitado en horario legal (${tz}, d\xEDa ${wdStr}).`
    };
  }
  if (localTime < start || localTime > end) {
    return {
      allowed: false,
      localTime,
      localDayOfWeek: dow,
      timezone: tz,
      window: `${start}-${end}`,
      reason: `Fuera de horario permitido (${localTime} ${tz}; ventana ${start}-${end}).`
    };
  }
  return { allowed: true, localTime, localDayOfWeek: dow, timezone: tz, window: `${start}-${end}` };
}

// backend/src/calling/predictiveRouting.ts
var HIGH_VALUE_SEGMENTS = /* @__PURE__ */ new Set([
  "PROVEEDOR",
  "PROVEEDOR_B2B",
  "DISTRIBUIDORA",
  "BODEGA",
  "MINIMARKET",
  "RESTAURANTES",
  "FERRETERIA",
  "AGENTIC_LEAD",
  "COBRANZA_MORA",
  "PRO_UPGRADE"
]);
function sigmoid(z) {
  return 1 / (1 + Math.exp(-z));
}
function bayesianRate(wins, total, alpha = 2, beta = 4) {
  return (wins + alpha) / (total + alpha + beta);
}
function buildOutcomeStats(calls) {
  const bySegment = /* @__PURE__ */ new Map();
  const byAgent = /* @__PURE__ */ new Map();
  const byAgentSegment = /* @__PURE__ */ new Map();
  for (const c of calls) {
    const seg = String(c.segment || "GENERAL").toUpperCase();
    const isWin = ["SALE_WON", "KYC_ACTIVATED", "PAYMENT_PROMISE", "INTERESTED_SEND_WA"].includes(
      String(c.disposition_code || "").toUpperCase()
    );
    const sRec = bySegment.get(seg) ?? { total: 0, wins: 0 };
    sRec.total++;
    if (isWin) sRec.wins++;
    bySegment.set(seg, sRec);
    if (c.agent_id) {
      const aRec = byAgent.get(c.agent_id) ?? { total: 0, wins: 0, qaSum: 0, qaCount: 0 };
      aRec.total++;
      if (isWin) aRec.wins++;
      if (typeof c.qa_score === "number" && Number.isFinite(c.qa_score)) {
        aRec.qaSum += c.qa_score;
        aRec.qaCount++;
      }
      byAgent.set(c.agent_id, aRec);
      const key = `${c.agent_id}::${seg}`;
      const asRec = byAgentSegment.get(key) ?? { total: 0, wins: 0 };
      asRec.total++;
      if (isWin) asRec.wins++;
      byAgentSegment.set(key, asRec);
    }
  }
  const finalAgent = /* @__PURE__ */ new Map();
  for (const [id, r] of byAgent.entries()) {
    finalAgent.set(id, { total: r.total, wins: r.wins, avgQa: r.qaCount ? r.qaSum / r.qaCount : 78 });
  }
  return { bySegment, byAgent: finalAgent, byAgentSegment };
}
function scoreLeadConversion(contact, stats, now = /* @__PURE__ */ new Date()) {
  let logit = -0.35;
  const reasons = [];
  if (contact.status === "CALLBACK") {
    const due = !contact.next_attempt_at || new Date(contact.next_attempt_at).getTime() <= now.getTime();
    logit += due ? 1.25 : 0.7;
    reasons.push(due ? "Callback vencido ahora (+alta intenci\xF3n)" : "Callback agendado");
  }
  const kyc = String(contact.kyc_status || "").toUpperCase();
  if (kyc === "IN_PROGRESS") {
    logit += 0.85;
    reasons.push("Onboarding KYC iniciado");
  } else if (kyc === "PENDING" || kyc === "NEW") {
    logit += 0.55;
    reasons.push("KYC pendiente por activar");
  } else if (kyc === "APPROVED") {
    logit += 0.35;
    reasons.push("Cliente Kuota verificado");
  }
  const ruc = String(contact.ruc || "").trim();
  if (/^20\d{9}$/.test(ruc)) {
    logit += 0.48;
    reasons.push("RUC 20 empresa formal");
  } else if (/^10\d{9}$/.test(ruc)) {
    logit += 0.36;
    reasons.push("RUC 10 emprendedor");
  }
  if (contact.business_name && contact.business_name.trim().length >= 3) {
    logit += 0.18;
  }
  const seg = String(contact.segment || "GENERAL").toUpperCase();
  if (HIGH_VALUE_SEGMENTS.has(seg)) {
    logit += 0.38;
    reasons.push(`Segmento clave (${seg})`);
  }
  const debtSoles = Number(contact.debt_cents ?? 0) / 100;
  if (debtSoles >= 300) {
    logit += 0.42;
    reasons.push(`Saldo prioritario S/ ${debtSoles.toFixed(0)}`);
  } else if (debtSoles > 0) {
    logit += 0.18;
  }
  const prio = Math.min(100, Math.max(1, Number(contact.priority ?? 50)));
  logit += (prio - 50) / 50 * 0.45;
  const attempts = Number(contact.attempts ?? 0);
  if (attempts === 0) {
    logit += 0.35;
    reasons.push("Lead fresco (0 intentos)");
  } else if (attempts === 1) {
    logit += 0.1;
  } else if (attempts >= 3) {
    logit -= Math.min(1.4, (attempts - 1) * 0.38);
    reasons.push(`Fatiga por ${attempts} intentos previos`);
  }
  const segStats = stats?.bySegment.get(seg);
  if (segStats && segStats.total >= 2) {
    const empirical = bayesianRate(segStats.wins, segStats.total);
    const lift = (empirical - 0.33) * 2.1;
    logit += lift;
    if (lift > 0.2) reasons.push(`Alta conversi\xF3n hoy en ${seg} (${Math.round(empirical * 100)}%)`);
  }
  if (["INTERESTED_SEND_WA", "PAYMENT_PROMISE"].includes(String(contact.last_disposition || "").toUpperCase())) {
    logit += 0.75;
    reasons.push("Inter\xE9s previo confirmado");
  }
  const prob = Math.min(98, Math.max(5, Math.round(sigmoid(logit) * 100)));
  const tier = prob >= 70 ? "HOT" : prob >= 45 ? "WARM" : "COOL";
  const recommended_channel = attempts >= 3 ? "WHATSAPP_FIRST" : tier === "HOT" ? "CLICK_TO_DIAL" : "PREDICTIVE_VOICE";
  return {
    contact_id: contact.id,
    conversion_prob_pct: prob,
    tier,
    reasons: reasons.slice(0, 4),
    recommended_channel
  };
}
function matchBestAgentForLead(contact, leadScore, agents, stats) {
  if (!agents.length) return { agent: null, matchScore: 0, reason: "Sin asesores registrados." };
  const seg = String(contact.segment || "GENERAL").toUpperCase();
  const kyc = String(contact.kyc_status || "").toUpperCase();
  const debtSoles = Number(contact.debt_cents ?? 0) / 100;
  const isRuc20 = /^20\d{9}$/.test(String(contact.ruc || ""));
  const pool = agents.some((a) => a.status === "AVAILABLE") ? agents.filter((a) => a.status === "AVAILABLE") : agents.filter((a) => a.status !== "OFFLINE");
  const candidates = pool.length ? pool : agents;
  let best = null;
  for (const ag of candidates) {
    let score = 55;
    const tags = [];
    const skills = (ag.skills || []).map((s) => s.toUpperCase());
    const nameUp = `${ag.display_name} ${ag.agent_code}`.toUpperCase();
    if ((isRuc20 || debtSoles >= 400 || leadScore.conversion_prob_pct >= 85) && ag.role === "SUPERVISOR") {
      score += 14;
      tags.push("Lead alto valor \u2192 Supervisor");
    }
    if ((kyc === "PENDING" || kyc === "IN_PROGRESS") && (skills.includes("KYC_ACTIVATION") || nameUp.includes("KYC"))) {
      score += 13;
      tags.push("Especialista KYC");
    }
    if ((seg.includes("COBRANZA") || debtSoles > 0) && skills.includes("COBRANZA_KUOTA")) {
      score += 12;
      tags.push("Skill Cobranza");
    }
    if (skills.includes("VENTAS_KUOTA") || nameUp.includes("COMERCIAL") || nameUp.includes("VENTA")) {
      score += 8;
      tags.push("Skill Ventas");
    }
    const agSeg = stats?.byAgentSegment.get(`${ag.id}::${seg}`);
    const agAll = stats?.byAgent.get(ag.id);
    if (agSeg && agSeg.total >= 1) {
      const rate = bayesianRate(agSeg.wins, agSeg.total);
      score += Math.round((rate - 0.33) * 40);
      tags.push(`${Math.round(rate * 100)}% cierre en ${seg}`);
    } else if (agAll && agAll.total >= 1) {
      const rate = bayesianRate(agAll.wins, agAll.total);
      score += Math.round((rate - 0.33) * 28);
      if (agAll.avgQa >= 85) {
        score += 6;
        tags.push(`QA ${Math.round(agAll.avgQa)}/100`);
      }
    }
    if (ag.status === "AVAILABLE") {
      score += 10;
    } else {
      score -= 12;
    }
    const clamped = Math.min(99, Math.max(25, score));
    const reason = tags.length ? tags.slice(0, 2).join(" \xB7 ") : "Disponible en cola con mejor balanceo";
    if (!best || clamped > best.score) {
      best = { agent: ag, score: clamped, reason };
    }
  }
  return best ? { agent: best.agent, matchScore: best.score, reason: best.reason } : { agent: null, matchScore: 0, reason: "Sin asesor asignable." };
}
function rankAndMatchLeads(opts) {
  const limit = opts.limit ?? 20;
  const scored = opts.contacts.map((c) => {
    const s = scoreLeadConversion(c, opts.stats);
    const m = matchBestAgentForLead(c, s, opts.agents, opts.stats);
    return {
      contact_id: c.id,
      full_name: c.full_name,
      business_name: c.business_name ?? null,
      phone_e164: c.phone_e164,
      segment: String(c.segment || "GENERAL").toUpperCase(),
      kyc_status: c.kyc_status ?? null,
      conversion_prob_pct: s.conversion_prob_pct,
      tier: s.tier,
      reasons: s.reasons,
      recommended_channel: s.recommended_channel,
      recommended_agent_id: m.agent?.id ?? null,
      recommended_agent_name: m.agent?.display_name ?? null,
      agent_match_score: m.matchScore,
      routing_reason: m.reason
    };
  });
  scored.sort((a, b) => b.conversion_prob_pct - a.conversion_prob_pct || b.agent_match_score - a.agent_match_score);
  return scored.slice(0, limit);
}

// backend/src/calling/calling.service.ts
var DISPOSITION_CODES = [
  { code: "SALE_WON", label: "Venta / Alta cerrada", category: "POSITIVE", terminal: true },
  { code: "KYC_ACTIVATED", label: "KYC activado / En proceso", category: "POSITIVE", terminal: true },
  { code: "INTERESTED_SEND_WA", label: "Interesado \xB7 Enviar WhatsApp/Link", category: "POSITIVE", terminal: false },
  { code: "PAYMENT_PROMISE", label: "Promesa de pago registrada", category: "POSITIVE", terminal: false },
  { code: "CALLBACK", label: "Programar rellamada (Callback)", category: "CALLBACK", terminal: false },
  { code: "NO_ANSWER", label: "No contesta", category: "RETRY", terminal: false },
  { code: "VOICEMAIL", label: "Buz\xF3n de voz / Casilla", category: "RETRY", terminal: false },
  { code: "BUSY", label: "L\xEDnea ocupada", category: "RETRY", terminal: false },
  { code: "WRONG_NUMBER", label: "N\xFAmero equivocado / Inexistente", category: "NEGATIVE", terminal: true },
  { code: "NOT_INTERESTED", label: "No interesado", category: "NEGATIVE", terminal: true },
  { code: "DNC", label: "No llamar (Lista Negra Indecopi)", category: "DNC", terminal: true }
];
function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
async function ensureCallingBootstrap() {
  const existingQueue = await db.get("SELECT id FROM cx_queues LIMIT 1");
  if (existingQueue) return;
  const ts = nowIso();
  const qSalesId = "que_kuota_ventas";
  const qKycId = "que_kuota_kyc";
  const qColId = "que_kuota_cobranza";
  await db.run(
    `INSERT INTO cx_queues (id, name, skill_tag, sla_target_sec, timezone, allowed_days_json, window_start, window_end, wrap_up_sec, created_at, updated_at)
     VALUES (?, ?, ?, 20, 'America/Lima', '[1,2,3,4,5,6]', '08:00', '20:00', 30, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    qSalesId,
    "Ventas & Captaci\xF3n Emprendedores",
    "VENTAS_KUOTA",
    ts,
    ts
  );
  await db.run(
    `INSERT INTO cx_queues (id, name, skill_tag, sla_target_sec, timezone, allowed_days_json, window_start, window_end, wrap_up_sec, created_at, updated_at)
     VALUES (?, ?, ?, 15, 'America/Lima', '[1,2,3,4,5,6]', '08:00', '20:00', 25, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    qKycId,
    "Activaci\xF3n KYC & Onboarding RUC",
    "KYC_ACTIVATION",
    ts,
    ts
  );
  await db.run(
    `INSERT INTO cx_queues (id, name, skill_tag, sla_target_sec, timezone, allowed_days_json, window_start, window_end, wrap_up_sec, created_at, updated_at)
     VALUES (?, ?, ?, 25, 'America/Lima', '[1,2,3,4,5,6]', '08:00', '19:30', 35, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    qColId,
    "Cobranza Preventiva & Fiados",
    "COBRANZA_KUOTA",
    ts,
    ts
  );
  await db.run(
    `INSERT INTO cx_scripts (id, name, category, greeting, body_markdown, objections_json, checklist_json, whatsapp_template, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    "scr_ventas_kyc",
    "Captaci\xF3n & Activaci\xF3n KYC Kuota (Emprendedores)",
    "SALES_KYC",
    "Hola {{full_name}}, buenos d\xEDas. Te saluda {{agent_name}} del equipo de Kuota Per\xFA. \xBFConverso con el titular de {{business_name}}?",
    [
      "1. **Contexto:** Vemos que tu negocio ({{business_name}} \xB7 RUC {{ruc}}) aplica para activar **Kuota** en menos de 3 minutos.",
      "2. **Beneficio Principal:** Compra mercader\xEDa a tus proveedores en **3 cuotas (aKuotas!)** y cobra a tus clientes por **Link, QR o c\xF3digo 360pay** con comisi\xF3n desde **1% + IGV** (sin alquiler de POS).",
      "3. **Activaci\xF3n en vivo:** Te env\xEDo el enlace oficial por WhatsApp ahora mismo para completar tu verificaci\xF3n de identidad (DNI/CE + RUC) y desbloquear tu Nivel Brote.",
      "4. **Cierre:** \xBFTe confirmo el env\xEDo a tu WhatsApp {{phone}} para acompa\xF1arte en el registro?"
    ].join("\n"),
    JSON.stringify([
      {
        objection: "Ya uso Yape / Plin o POS tradicional",
        response: "Kuota complementa Yape/Plin (incluso detecta tus abonos autom\xE1ticamente) y cobra mucho menos que un POS tradicional (1% + IGV, sin renta mensual de equipo), adem\xE1s de construir tu Score Kuota para cr\xE9dito rotativo."
      },
      {
        objection: "\xBFEs seguro compartir mi DNI o RUC?",
        response: "S\xED, Kuota verifica identidad con validaci\xF3n biom\xE9trica certificada, PIN de 6 d\xEDgitos en b\xF3veda segura del equipo y cumple con la Ley de Protecci\xF3n de Datos Personales del Per\xFA."
      },
      {
        objection: "Ahora estoy atendiendo, ll\xE1mame luego",
        response: "Por supuesto, no te quito tiempo. Te dejo el resumen corto por WhatsApp y programo una llamada r\xE1pida para el horario que prefieras hoy o ma\xF1ana."
      }
    ]),
    JSON.stringify([
      "Confirm\xF3 identidad y titularidad del negocio",
      "Valid\xF3 RUC / DNI y estado KYC actual",
      "Explic\xF3 aKuotas! (3 cuotas) y Kuota Payments (1% + IGV)",
      "Envi\xF3 enlace de activaci\xF3n por WhatsApp o agend\xF3 Callback"
    ]),
    "Hola {{full_name}}, soy {{agent_name}} de Kuota Per\xFA. Como conversamos para {{business_name}}, aqu\xED tienes tu acceso para activar tu cuenta Kuota y cobrar con link/QR al 1% + IGV: {{payment_link}}",
    ts,
    ts
  );
  await db.run(
    `INSERT INTO cx_scripts (id, name, category, greeting, body_markdown, objections_json, checklist_json, whatsapp_template, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    "scr_proveedores_b2b",
    "Afiliaci\xF3n Proveedores Mayoristas B2B",
    "PROVIDERS",
    "Buen d\xEDa {{full_name}}, le saluda {{agent_name}} de Kuota Empresas. Llamo respecto a {{business_name}} (RUC {{ruc}}).",
    [
      "1. **Propuesta B2B:** Con Kuota tus clientes emprendedores te compran a cr\xE9dito en 3 cuotas, mientras t\xFA recibes tu liquidaci\xF3n directa en tu cuenta bancaria (CCI) en 48h h\xE1biles.",
      "2. **Ahorro real:** Sin riesgo de cobranza informal y con panel de conciliaci\xF3n en tiempo real.",
      "3. **Siguiente paso:** Activamos tu perfil Proveedor con RUC 20 o RUC 10 y revisamos tus pedidos pilotos esta semana."
    ].join("\n"),
    JSON.stringify([
      {
        objection: "\xBFCu\xE1ndo recibo el dinero de la venta?",
        response: "Las liquidaciones se depositan directo a tu CCI registrada en plazo de 48 horas h\xE1biles tras la confirmaci\xF3n del pedido."
      },
      {
        objection: "\xBFQu\xE9 comisi\xF3n pagan los proveedores?",
        response: "La comisi\xF3n est\xE1ndar es transparente (1% + IGV) con comparativo de ahorro frente a POS y sin costos ocultos."
      }
    ]),
    JSON.stringify([
      "Valid\xF3 RUC y representante legal",
      "Explic\xF3 flujo de liquidaci\xF3n a CCI",
      "Confirm\xF3 env\xEDo de propuesta/link por WhatsApp"
    ]),
    "Buen d\xEDa {{full_name}}, gracias por atendernos. Le compartimos el acceso para afiliar a {{business_name}} como Proveedor en Kuota: {{payment_link}}",
    ts,
    ts
  );
  await db.run(
    `INSERT INTO cx_scripts (id, name, category, greeting, body_markdown, objections_json, checklist_json, whatsapp_template, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    "scr_cobranza_preventiva",
    "Cobranza Preventiva & Regularizaci\xF3n de Cuotas",
    "COLLECTIONS",
    "Hola {{full_name}}, te saluda {{agent_name}} de Kuota. Te llamo con un recordatorio amable sobre tu saldo pendiente de {{debt_soles}}.",
    [
      "1. **Recordatorio cordial:** Regularizando hoy mantienes tu **Score Kuota** alto y conservas tu avance al siguiente nivel de l\xEDnea de cr\xE9dito.",
      "2. **Facilidad de pago:** Te env\xEDo ahora mismo tu **Link de Pago seguro Kuota (360pay)** por WhatsApp para que pagues en segundos.",
      "3. **Compromiso:** Si necesitas abonar en una fecha espec\xEDfica, registramos tu compromiso de pago y te enviamos un recordatorio."
    ].join("\n"),
    JSON.stringify([
      {
        objection: "Hoy no tengo el monto completo",
        response: "Entiendo perfectamente. Podemos coordinar una fecha exacta de compromiso dentro de esta semana para cuidar tu historial en Kuota."
      }
    ]),
    JSON.stringify([
      "Inform\xF3 monto exacto pendiente",
      "Gener\xF3 y envi\xF3 link de pago Kuota por WhatsApp",
      "Registr\xF3 fecha de compromiso o confirmaci\xF3n de abono"
    ]),
    "Hola {{full_name}}, desde Kuota te compartimos tu link seguro de pago por {{debt_soles}} para mantener tu Score Kuota activo: {{payment_link}}",
    ts,
    ts
  );
  await db.run(
    `INSERT INTO cx_agents (id, agent_code, display_name, role, sip_extension, skills_json, queue_ids_json, status, last_state_change_at, created_at, updated_at)
     VALUES (?, ?, ?, 'SUPERVISOR', '1001', '["VENTAS_KUOTA","KYC_ACTIVATION","COBRANZA_KUOTA"]', ?, 'AVAILABLE', ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    "agt_supervisor_1",
    "SUP-01",
    "Supervisor Kuota CX",
    JSON.stringify([qSalesId, qKycId, qColId]),
    ts,
    ts,
    ts
  );
  await db.run(
    `INSERT INTO cx_agents (id, agent_code, display_name, role, sip_extension, skills_json, queue_ids_json, status, last_state_change_at, created_at, updated_at)
     VALUES (?, ?, ?, 'AGENT', '1002', '["VENTAS_KUOTA","KYC_ACTIVATION"]', ?, 'AVAILABLE', ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    "agt_asesor_1",
    "AGT-02",
    "Asesor Comercial Kuota",
    JSON.stringify([qSalesId, qKycId]),
    ts,
    ts,
    ts
  );
}
function renderDynamicScript(template, ctx) {
  const c = ctx.contact ?? {};
  const debtCents = Number(c.debt_cents ?? 0);
  const vars = {
    full_name: String(c.full_name || "Cliente"),
    business_name: String(c.business_name || "tu negocio"),
    ruc: String(c.ruc || "sin RUC registrado"),
    dni: String(c.dni || "por validar"),
    phone: String(c.phone_e164 || c.phone_raw || ""),
    city: String(c.city || "Lima"),
    district: String(c.district || ""),
    segment: String(c.segment || "GENERAL"),
    kyc_status: String(c.kyc_status || "PENDIENTE"),
    debt_soles: debtCents > 0 ? formatSoles(debtCents) : "S/ 0.00",
    agent_name: ctx.agentName || "tu asesor Kuota",
    payment_link: ctx.paymentLink || "https://kuota-studio.vercel.app/agentic"
  };
  return template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_m, k) => vars[k.toLowerCase()] ?? "");
}
async function logCallEvent(callId, eventType, actor2, payload = {}) {
  await db.run(
    "INSERT INTO cx_call_events (id, call_id, event_type, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    randomId("cev", 8),
    callId,
    eventType,
    actor2,
    JSON.stringify(payload),
    nowIso()
  );
}
async function dialContact(opts) {
  const ts = nowIso();
  const contact = opts.contactId ? await db.get("SELECT * FROM cx_contacts WHERE id = ?", opts.contactId) : null;
  const campaign = opts.campaignId ? await db.get("SELECT * FROM cx_campaigns WHERE id = ?", opts.campaignId) : null;
  const queueId = opts.queueId || campaign?.queue_id || "que_kuota_ventas";
  const queue = await db.get("SELECT * FROM cx_queues WHERE id = ?", queueId);
  const agent = opts.agentId ? await db.get("SELECT * FROM cx_agents WHERE id = ?", opts.agentId) : null;
  const toNumber = contact?.phone_e164 || opts.toNumber || "";
  if (!toNumber) throw Object.assign(new Error("N\xFAmero destino requerido para marcar."), { status: 422, code: "PHONE_REQUIRED" });
  const fromNumber = campaign?.caller_id || process.env.KUOTA_CX_CALLER_ID || "+5117000000";
  const callId = randomId("cal", 8);
  const mode = opts.dialingMode || campaign?.dialing_mode || "PREVIEW";
  const dnc = await db.get(
    "SELECT phone_e164, reason, expires_at FROM cx_dnc_numbers WHERE phone_e164 = ?",
    toNumber
  );
  if (dnc && (!dnc.expires_at || dnc.expires_at > ts)) {
    await db.run(
      `INSERT INTO cx_calls (
         id, campaign_id, contact_id, queue_id, agent_id, direction, dialing_mode,
         telephony_provider, from_number, to_number, status, disposition_code, disposition_notes,
         queued_at, ended_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'OUTBOUND', ?, ?, ?, ?, 'BLOCKED_DNC', 'DNC', ?, ?, ?, ?, ?)`,
      callId,
      campaign?.id ?? null,
      contact?.id ?? null,
      queue?.id ?? null,
      agent?.id ?? null,
      mode,
      getTelephonyConfig().activeProvider,
      fromNumber,
      toNumber,
      `Bloqueado por DNC: ${dnc.reason}`,
      ts,
      ts,
      ts,
      ts
    );
    if (contact) {
      await db.run("UPDATE cx_contacts SET status = 'DNC', updated_at = ? WHERE id = ?", ts, contact.id);
    }
    await logCallEvent(callId, "BLOCKED_DNC", opts.actor, { reason: dnc.reason });
    const blocked = await db.get("SELECT * FROM cx_calls WHERE id = ?", callId);
    broadcastCallingEvent("call_updated", { call: blocked });
    return { call: blocked, blocked: true, reason: `N\xFAmero bloqueado en Lista Negra DNC (${dnc.reason}).` };
  }
  const respectHours = campaign ? campaign.respect_calling_hours === 1 : false;
  if (respectHours && !opts.bypassCallingHours && queue) {
    const win = isWithinCallingWindow({
      timezone: queue.timezone,
      allowedDays: safeJsonParse(queue.allowed_days_json, [1, 2, 3, 4, 5, 6]),
      windowStart: queue.window_start,
      windowEnd: queue.window_end
    });
    if (!win.allowed) {
      await db.run(
        `INSERT INTO cx_calls (
           id, campaign_id, contact_id, queue_id, agent_id, direction, dialing_mode,
           telephony_provider, from_number, to_number, status, disposition_notes,
           queued_at, ended_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'OUTBOUND', ?, ?, ?, ?, 'BLOCKED_HOURS', ?, ?, ?, ?, ?)`,
        callId,
        campaign?.id ?? null,
        contact?.id ?? null,
        queue.id,
        agent?.id ?? null,
        mode,
        getTelephonyConfig().activeProvider,
        fromNumber,
        toNumber,
        win.reason || "Fuera de horario permitido",
        ts,
        ts,
        ts,
        ts
      );
      await logCallEvent(callId, "BLOCKED_HOURS", opts.actor, { ...win });
      const blocked = await db.get("SELECT * FROM cx_calls WHERE id = ?", callId);
      broadcastCallingEvent("call_updated", { call: blocked });
      return { call: blocked, blocked: true, reason: win.reason || "Fuera de horario legal de llamadas." };
    }
  }
  const currentProvider = getTelephonyConfig().activeProvider;
  const clientOriginatesSip = opts.mediaMode === "BROWSER_WEBRTC" && currentProvider !== "LIVEKIT_SIP";
  const orig = clientOriginatesSip ? {
    provider: currentProvider,
    externalCallId: callId,
    roomName: null,
    agentWebRtcToken: null,
    livekitUrl: null,
    status: "RINGING",
    detail: "Softphone WebRTC en navegador \u2192 Asterisk PJSIP \u2192 SIP Trunk"
  } : await originateOutboundCall({
    callId,
    toNumber,
    fromNumber,
    agentExtension: agent?.sip_extension ?? null,
    trunkName: campaign?.trunk_name ?? void 0,
    amdEnabled: campaign ? campaign.amd_enabled === 1 : true,
    recordingEnabled: campaign ? campaign.recording_enabled === 1 : true
  });
  const initialStatus = orig.status === "FAILED" ? "FAILED" : "RINGING";
  await db.run(
    `INSERT INTO cx_calls (
       id, campaign_id, contact_id, queue_id, agent_id, direction, dialing_mode,
       telephony_provider, external_call_id, sip_room_name, from_number, to_number,
       status, queued_at, dialed_at, ended_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'OUTBOUND', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    callId,
    campaign?.id ?? null,
    contact?.id ?? null,
    queue?.id ?? null,
    agent?.id ?? null,
    mode,
    orig.provider,
    orig.externalCallId,
    orig.roomName,
    fromNumber,
    toNumber,
    initialStatus,
    ts,
    ts,
    initialStatus === "FAILED" ? ts : null,
    ts,
    ts
  );
  if (contact) {
    await db.run(
      `UPDATE cx_contacts
       SET status = ?, attempts = attempts + 1, last_attempt_at = ?, assigned_agent_id = COALESCE(?, assigned_agent_id), updated_at = ?
       WHERE id = ?`,
      initialStatus === "FAILED" ? "QUEUED" : "DIALING",
      ts,
      agent?.id ?? null,
      ts,
      contact.id
    );
  }
  if (agent && initialStatus !== "FAILED") {
    await db.run(
      `UPDATE cx_agents SET status = 'ON_CALL', current_call_id = ?, last_state_change_at = ?, updated_at = ? WHERE id = ?`,
      callId,
      ts,
      ts,
      agent.id
    );
    broadcastCallingEvent("agent_status", { agent_id: agent.id, status: "ON_CALL", current_call_id: callId });
  }
  await logCallEvent(callId, "ORIGINATED", opts.actor, {
    provider: orig.provider,
    external_call_id: orig.externalCallId,
    room_name: orig.roomName,
    detail: orig.detail
  });
  const call = await db.get("SELECT * FROM cx_calls WHERE id = ?", callId);
  broadcastCallingEvent("call_updated", { call });
  return {
    call,
    contact,
    blocked: false,
    webrtc_token: orig.agentWebRtcToken ?? null,
    livekit_url: orig.livekitUrl ?? null,
    room_name: orig.roomName ?? null,
    detail: orig.detail
  };
}
async function loadHistoricalOutcomeStats() {
  const rows = await db.all(
    `SELECT c.agent_id, ct.segment, c.disposition_code, c.qa_score
     FROM cx_calls c
     LEFT JOIN cx_contacts ct ON ct.id = c.contact_id
     ORDER BY c.created_at DESC
     LIMIT 500`
  );
  return buildOutcomeStats(rows);
}
function toRoutingAgents(rows) {
  return rows.map((a) => ({
    id: a.id,
    agent_code: a.agent_code,
    display_name: a.display_name,
    role: a.role,
    sip_extension: a.sip_extension,
    status: a.status,
    skills: safeJsonParse(a.skills_json, []),
    last_state_change_at: a.last_state_change_at ?? null
  }));
}
async function pickNextDialableContacts(campaign, limit) {
  const ts = nowIso();
  const poolLimit = Math.min(200, Math.max(limit * 8, 40));
  const pool = await db.all(
    `SELECT c.*
     FROM cx_contacts c
     LEFT JOIN cx_dnc_numbers d ON d.phone_e164 = c.phone_e164 AND (d.expires_at IS NULL OR d.expires_at > ?)
     WHERE c.list_id = ?
       AND d.phone_e164 IS NULL
       AND c.status IN ('NEW', 'QUEUED', 'CALLBACK')
       AND c.attempts < LEAST(c.max_attempts, ?)
       AND (c.next_attempt_at IS NULL OR c.next_attempt_at <= ?)
     ORDER BY
       CASE WHEN c.status = 'CALLBACK' THEN 0 ELSE 1 END ASC,
       c.priority DESC,
       c.attempts ASC,
       c.created_at ASC
     LIMIT ?`,
    ts,
    campaign.list_id,
    Number(campaign.max_attempts ?? 5),
    ts,
    poolLimit
  );
  if (pool.length <= 1) return pool.slice(0, limit);
  const stats = await loadHistoricalOutcomeStats();
  const scored = pool.map((c) => ({ contact: c, score: scoreLeadConversion(c, stats) }));
  scored.sort((a, b) => b.score.conversion_prob_pct - a.score.conversion_prob_pct);
  return scored.slice(0, limit).map((x) => ({
    ...x.contact,
    conversion_prob_pct: x.score.conversion_prob_pct,
    conversion_tier: x.score.tier,
    routing_reasons: x.score.reasons
  }));
}
async function getPredictiveRoutingBoard(opts = {}) {
  const ts = nowIso();
  const limit = Math.min(50, Math.max(1, opts.limit ?? 15));
  const whereList = opts.listId ? "AND c.list_id = ?" : "";
  const params = opts.listId ? [ts, opts.listId] : [ts];
  const [contacts, agentRows, stats] = await Promise.all([
    db.all(
      `SELECT c.*
       FROM cx_contacts c
       LEFT JOIN cx_dnc_numbers d ON d.phone_e164 = c.phone_e164 AND (d.expires_at IS NULL OR d.expires_at > ?)
       WHERE d.phone_e164 IS NULL
         AND c.status IN ('NEW', 'QUEUED', 'CALLBACK')
         ${whereList}
       ORDER BY c.priority DESC, c.updated_at DESC
       LIMIT 150`,
      ...params
    ),
    db.all("SELECT * FROM cx_agents ORDER BY role DESC, display_name ASC"),
    loadHistoricalOutcomeStats()
  ]);
  return rankAndMatchLeads({
    contacts,
    agents: toRoutingAgents(agentRows),
    stats,
    limit
  });
}
async function evaluateCampaignPacing(campaignId) {
  const campaign = await db.get("SELECT * FROM cx_campaigns WHERE id = ?", campaignId);
  if (!campaign) throw Object.assign(new Error("Campa\xF1a no encontrada."), { status: 404, code: "CAMPAIGN_NOT_FOUND" });
  const agents = await db.all(
    "SELECT id, status, queue_ids_json FROM cx_agents"
  );
  const queueAgents = agents.filter((a) => {
    const qIds = safeJsonParse(a.queue_ids_json, []);
    return qIds.length === 0 || qIds.includes(campaign.queue_id);
  });
  const availableAgents = queueAgents.filter((a) => a.status === "AVAILABLE");
  const onCallAgents = queueAgents.filter((a) => a.status === "ON_CALL");
  const inFlightRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM cx_calls
     WHERE campaign_id = ? AND status IN ('QUEUED', 'DIALING', 'RINGING', 'AMD_CHECK')`,
    campaignId
  );
  const stats = await db.get(
    `SELECT
       COUNT(*) AS attempts,
       SUM(CASE WHEN status IN ('ANSWERED', 'IN_PROGRESS', 'ON_HOLD', 'WRAP_UP', 'COMPLETED') AND COALESCE(amd_result, 'HUMAN') = 'HUMAN' THEN 1 ELSE 0 END) AS human_answers,
       SUM(CASE WHEN status = 'VOICEMAIL' OR amd_result = 'MACHINE' THEN 1 ELSE 0 END) AS machine_answers,
       SUM(CASE WHEN status = 'ABANDONED' THEN 1 ELSE 0 END) AS abandoned,
       COALESCE(AVG(NULLIF(talk_sec, 0)), 110) AS avg_talk,
       COALESCE(AVG(NULLIF(ring_sec, 0)), 16) AS avg_ring
     FROM cx_calls
     WHERE campaign_id = ?`,
    campaignId
  );
  const decision = computePredictivePacing({
    mode: campaign.dialing_mode,
    availableAgents: availableAgents.length,
    onCallAgents: onCallAgents.length,
    inFlightDialing: Number(inFlightRow?.cnt ?? 0),
    configuredRatio: Number(campaign.pacing_ratio ?? 1.5),
    targetAbandonPct: Number(campaign.target_abandon_pct ?? 3),
    recentAttempts: Number(stats?.attempts ?? 0),
    recentHumanAnswers: Number(stats?.human_answers ?? 0),
    recentMachineAnswers: Number(stats?.machine_answers ?? 0),
    recentAbandoned: Number(stats?.abandoned ?? 0),
    avgTalkSec: Number(stats?.avg_talk ?? 110),
    avgRingSec: Number(stats?.avg_ring ?? 16),
    amdEnabled: campaign.amd_enabled === 1
  });
  const queue = await db.get("SELECT * FROM cx_queues WHERE id = ?", campaign.queue_id);
  const callingWindow = queue ? isWithinCallingWindow({
    timezone: queue.timezone,
    allowedDays: safeJsonParse(queue.allowed_days_json, [1, 2, 3, 4, 5, 6]),
    windowStart: queue.window_start,
    windowEnd: queue.window_end
  }) : { allowed: true, localTime: "12:00", localDayOfWeek: 1, timezone: "America/Lima", window: "08:00-20:00" };
  return {
    campaign,
    availableAgents,
    onCallAgents,
    inFlightDialing: Number(inFlightRow?.cnt ?? 0),
    decision,
    callingWindow
  };
}
async function runCampaignDialerTick(campaignId, opts = {}) {
  const actor2 = opts.actor || "pacer";
  const evalResult = await evaluateCampaignPacing(campaignId);
  const { campaign, availableAgents, decision, callingWindow } = evalResult;
  if (campaign.status !== "RUNNING") {
    return { launched: 0, calls: [], decision, callingWindow, skipped_reason: `Campa\xF1a en estado ${campaign.status}` };
  }
  if (campaign.respect_calling_hours === 1 && !opts.bypassCallingHours && !callingWindow.allowed) {
    return { launched: 0, calls: [], decision, callingWindow, skipped_reason: callingWindow.reason };
  }
  if (decision.callsToLaunch <= 0) {
    return { launched: 0, calls: [], decision, callingWindow, skipped_reason: decision.reason };
  }
  const contacts = await pickNextDialableContacts(campaign, decision.callsToLaunch);
  if (contacts.length === 0) {
    if (evalResult.inFlightDialing === 0) {
      await db.run("UPDATE cx_campaigns SET status = 'COMPLETED', updated_at = ? WHERE id = ?", nowIso(), campaign.id);
      broadcastCallingEvent("campaign_updated", { campaign_id: campaign.id, status: "COMPLETED" });
    }
    return { launched: 0, calls: [], decision, callingWindow, skipped_reason: "No quedan contactos pendientes en la lista." };
  }
  const launchedCalls = [];
  const stats = await loadHistoricalOutcomeStats();
  const fullAgents = await db.all("SELECT * FROM cx_agents");
  const routingAgents = toRoutingAgents(fullAgents).filter((a) => availableAgents.some((av) => av.id === a.id));
  const usedAgentIds = /* @__PURE__ */ new Set();
  for (let i = 0; i < contacts.length; i++) {
    const contact = contacts[i];
    const remainingAgents = routingAgents.filter((a) => !usedAgentIds.has(a.id));
    const leadScore = scoreLeadConversion(contact, stats);
    const matched = matchBestAgentForLead(contact, leadScore, remainingAgents, stats);
    const assignedAgentId = matched.agent?.id ?? null;
    if (assignedAgentId) usedAgentIds.add(assignedAgentId);
    const res = await dialContact({
      contactId: contact.id,
      campaignId: campaign.id,
      queueId: campaign.queue_id,
      agentId: assignedAgentId,
      dialingMode: campaign.dialing_mode,
      bypassCallingHours: opts.bypassCallingHours,
      actor: actor2
    });
    if (!res.blocked) launchedCalls.push(res.call);
  }
  broadcastCallingEvent("pacer_tick", {
    campaign_id: campaign.id,
    launched: launchedCalls.length,
    effective_ratio: decision.effectiveRatio,
    abandon_rate_pct: decision.abandonRatePct
  });
  return { launched: launchedCalls.length, calls: launchedCalls, decision, callingWindow };
}
async function performCallAction(opts) {
  const call = await db.get("SELECT * FROM cx_calls WHERE id = ?", opts.callId);
  if (!call) throw Object.assign(new Error("Llamada no encontrada."), { status: 404, code: "CALL_NOT_FOUND" });
  const ts = nowIso();
  const provider = call.telephony_provider;
  let nextStatus = call.status;
  let amdResult = call.amd_result;
  let answeredAt = call.answered_at;
  let endedAt = call.ended_at;
  let ringSec = Number(call.ring_sec ?? 0);
  let talkSec = Number(call.talk_sec ?? 0);
  let agentId = opts.agentId ?? call.agent_id;
  let recordingUrl = call.recording_url;
  const elapsedSec = (fromIso) => fromIso ? Math.max(0, Math.round((Date.now() - new Date(fromIso).getTime()) / 1e3)) : 0;
  const targetFsmState = opts.action === "ANSWER" || opts.action === "AMD_HUMAN" || opts.action === "RESUME" ? "IN_PROGRESS" : opts.action === "HOLD" ? "ON_HOLD" : opts.action === "AMD_MACHINE" ? "VOICEMAIL" : opts.action === "NO_ANSWER" ? "NO_ANSWER" : opts.action === "BUSY" ? "BUSY" : opts.action === "ABANDON" ? "ABANDONED" : opts.action === "HANGUP" ? answeredAt ? "WRAP_UP" : "NO_ANSWER" : null;
  if (targetFsmState) {
    const decision = validateCallTransition(call.status, targetFsmState);
    if (!decision.allowed) {
      throw Object.assign(new Error(decision.reason || "Transici\xF3n de llamada no permitida."), {
        status: 409,
        code: "CALL_TRANSITION_INVALID"
      });
    }
    if (decision.idempotent) {
      return call;
    }
  }
  if (opts.action === "ANSWER" || opts.action === "AMD_HUMAN") {
    nextStatus = "IN_PROGRESS";
    amdResult = "HUMAN";
    if (!answeredAt) {
      answeredAt = ts;
      ringSec = Math.max(1, elapsedSec(call.dialed_at || call.queued_at));
    }
    if (!agentId) {
      const freeAgent = await db.get(
        "SELECT id FROM cx_agents WHERE status = 'AVAILABLE' ORDER BY last_state_change_at ASC LIMIT 1"
      );
      if (freeAgent) {
        agentId = freeAgent.id;
        await db.run(
          "UPDATE cx_agents SET status = 'ON_CALL', current_call_id = ?, last_state_change_at = ?, updated_at = ? WHERE id = ?",
          call.id,
          ts,
          ts,
          agentId
        );
        broadcastCallingEvent("agent_status", { agent_id: agentId, status: "ON_CALL", current_call_id: call.id });
      }
    }
    if (call.contact_id) {
      await db.run("UPDATE cx_contacts SET status = 'CONTACTED', updated_at = ? WHERE id = ?", ts, call.contact_id);
    }
  } else if (opts.action === "AMD_MACHINE") {
    nextStatus = "VOICEMAIL";
    amdResult = "MACHINE";
    endedAt = ts;
    ringSec = Math.max(1, elapsedSec(call.dialed_at || call.queued_at));
    await scheduleContactRetry(call, "VOICEMAIL");
    await releaseAgentToAvailable(agentId, ts);
  } else if (opts.action === "NO_ANSWER" || opts.action === "BUSY" || opts.action === "ABANDON") {
    nextStatus = opts.action === "ABANDON" ? "ABANDONED" : opts.action;
    endedAt = ts;
    ringSec = Math.max(1, elapsedSec(call.dialed_at || call.queued_at));
    await scheduleContactRetry(call, nextStatus);
    await releaseAgentToAvailable(agentId, ts);
  } else if (opts.action === "HOLD") {
    nextStatus = "ON_HOLD";
    await sendTelephonyControl({ provider, externalCallId: call.external_call_id, action: "HOLD" });
  } else if (opts.action === "RESUME") {
    nextStatus = "IN_PROGRESS";
    await sendTelephonyControl({ provider, externalCallId: call.external_call_id, action: "RESUME" });
  } else if (opts.action === "MUTE" || opts.action === "UNMUTE" || opts.action === "DTMF") {
    await sendTelephonyControl({
      provider,
      externalCallId: call.external_call_id,
      action: opts.action,
      digit: opts.digit
    });
  } else if (opts.action === "TRANSFER") {
    await sendTelephonyControl({
      provider,
      externalCallId: call.external_call_id,
      roomName: call.sip_room_name,
      callId: call.id,
      action: "TRANSFER",
      target: opts.target
    });
  } else if (opts.action === "MONITOR" || opts.action === "WHISPER" || opts.action === "BARGE") {
    await sendTelephonyControl({
      provider,
      externalCallId: call.external_call_id,
      roomName: call.sip_room_name,
      callId: call.id,
      action: opts.action,
      target: opts.target
    });
  } else if (opts.action === "HANGUP") {
    await sendTelephonyControl({
      provider,
      externalCallId: call.external_call_id,
      roomName: call.sip_room_name,
      callId: call.id,
      action: "HANGUP"
    });
    endedAt = ts;
    if (answeredAt) {
      talkSec = Math.max(1, elapsedSec(answeredAt));
      nextStatus = "WRAP_UP";
      const cfg = getTelephonyConfig();
      if (!recordingUrl) {
        recordingUrl = cfg.minio.configured ? `${cfg.minio.endpoint}/${cfg.minio.bucket}/${call.id}.wav` : `/api/v1/calling/calls/${call.id}/recording-meta`;
      }
      if (agentId) {
        await db.run(
          "UPDATE cx_agents SET status = 'WRAP_UP', last_state_change_at = ?, updated_at = ? WHERE id = ?",
          ts,
          ts,
          agentId
        );
        broadcastCallingEvent("agent_status", { agent_id: agentId, status: "WRAP_UP", current_call_id: call.id });
      }
    } else {
      nextStatus = "NO_ANSWER";
      ringSec = Math.max(1, elapsedSec(call.dialed_at || call.queued_at));
      await scheduleContactRetry(call, "NO_ANSWER");
      await releaseAgentToAvailable(agentId, ts);
    }
  }
  await db.run(
    `UPDATE cx_calls
     SET status = ?, amd_result = ?, agent_id = ?, answered_at = ?, ended_at = ?,
         ring_sec = ?, talk_sec = ?, recording_url = ?, updated_at = ?
     WHERE id = ?`,
    nextStatus,
    amdResult,
    agentId,
    answeredAt,
    endedAt,
    ringSec,
    talkSec,
    recordingUrl,
    ts,
    call.id
  );
  await logCallEvent(call.id, opts.action, opts.actor, {
    digit: opts.digit ?? null,
    target: opts.target ?? null,
    status: nextStatus,
    amd_result: amdResult
  });
  if ((nextStatus === "NO_ANSWER" || nextStatus === "VOICEMAIL") && call.campaign_id && call.contact_id) {
    const camp = await db.get("SELECT auto_whatsapp_on_no_answer, script_id FROM cx_campaigns WHERE id = ?", call.campaign_id);
    if (camp?.auto_whatsapp_on_no_answer === 1) {
      const contact = await db.get("SELECT * FROM cx_contacts WHERE id = ?", call.contact_id);
      const script = camp.script_id ? await db.get("SELECT whatsapp_template FROM cx_scripts WHERE id = ?", camp.script_id) : null;
      if (contact) {
        const msg = renderDynamicScript(
          script?.whatsapp_template || "Hola {{full_name}}, intentamos comunicarnos desde Kuota Per\xFA respecto a {{business_name}}. \xBFEn qu\xE9 horario podemos llamarte?",
          { contact }
        );
        await sendCallWhatsApp({
          callId: call.id,
          toPhone: call.to_number,
          message: msg,
          merchantId: contact.kuota_merchant_id,
          actor: "auto-no-answer"
        }).catch(() => {
        });
      }
    }
  }
  const updated = await db.get("SELECT * FROM cx_calls WHERE id = ?", call.id);
  broadcastCallingEvent("call_updated", { call: updated });
  return updated;
}
async function releaseAgentToAvailable(agentId, ts) {
  if (!agentId) return;
  await db.run(
    "UPDATE cx_agents SET status = 'AVAILABLE', current_call_id = NULL, last_state_change_at = ?, updated_at = ? WHERE id = ?",
    ts,
    ts,
    agentId
  );
  broadcastCallingEvent("agent_status", { agent_id: agentId, status: "AVAILABLE", current_call_id: null });
}
async function scheduleContactRetry(call, reasonStatus) {
  if (!call.contact_id) return;
  const contact = await db.get("SELECT * FROM cx_contacts WHERE id = ?", call.contact_id);
  if (!contact) return;
  const camp = call.campaign_id ? await db.get("SELECT max_attempts, retry_delay_min FROM cx_campaigns WHERE id = ?", call.campaign_id) : null;
  const maxAtt = Math.min(Number(contact.max_attempts ?? 5), Number(camp?.max_attempts ?? 5));
  const retryDelayMin = Math.max(5, Number(camp?.retry_delay_min ?? 60));
  const ts = nowIso();
  if (Number(contact.attempts ?? 0) >= maxAtt) {
    await db.run(
      "UPDATE cx_contacts SET status = 'EXHAUSTED', last_disposition = ?, updated_at = ? WHERE id = ?",
      reasonStatus,
      ts,
      contact.id
    );
  } else {
    const nextIso = new Date(Date.now() + retryDelayMin * 6e4).toISOString();
    await db.run(
      "UPDATE cx_contacts SET status = 'QUEUED', next_attempt_at = ?, last_disposition = ?, updated_at = ? WHERE id = ?",
      nextIso,
      reasonStatus,
      ts,
      contact.id
    );
  }
}
async function completeCallDisposition(opts) {
  const call = await db.get("SELECT * FROM cx_calls WHERE id = ?", opts.callId);
  if (!call) throw Object.assign(new Error("Llamada no encontrada."), { status: 404, code: "CALL_NOT_FOUND" });
  const ts = nowIso();
  const code = opts.dispositionCode.trim().toUpperCase().slice(0, 40);
  const notes = (opts.notes || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 1e3) || null;
  const wrapSec = call.ended_at ? Math.max(0, Math.round((Date.now() - new Date(call.ended_at).getTime()) / 1e3)) : 0;
  await db.run(
    `UPDATE cx_calls
     SET status = CASE WHEN status IN ('IN_PROGRESS', 'ON_HOLD', 'WRAP_UP', 'ANSWERED', 'RINGING', 'DIALING') THEN 'COMPLETED' ELSE status END,
         disposition_code = ?, disposition_notes = ?, callback_at = ?,
         ended_at = COALESCE(ended_at, ?), wrap_up_sec = ?, updated_at = ?
     WHERE id = ?`,
    code,
    notes,
    opts.callbackAt ?? null,
    ts,
    wrapSec,
    ts,
    call.id
  );
  if (call.contact_id) {
    if (code === "DNC" || opts.addToDnc) {
      await db.run(
        `INSERT INTO cx_dnc_numbers (phone_e164, reason, source, added_by, created_at)
         VALUES (?, ?, 'AGENT_OPTOUT', ?, ?)
         ON CONFLICT (phone_e164) DO UPDATE SET reason = excluded.reason, added_by = excluded.added_by`,
        call.to_number,
        notes || "Solicitud de no contactar durante llamada",
        opts.actor,
        ts
      );
      await db.run(
        "UPDATE cx_contacts SET status = 'DNC', last_disposition = ?, updated_at = ? WHERE phone_e164 = ?",
        code,
        ts,
        call.to_number
      );
      broadcastCallingEvent("dnc_updated", { phone_e164: call.to_number, action: "ADD" });
    } else if (code === "SALE_WON" || code === "KYC_ACTIVATED") {
      await db.run(
        "UPDATE cx_contacts SET status = 'CONVERTED', last_disposition = ?, updated_at = ? WHERE id = ?",
        code,
        ts,
        call.contact_id
      );
    } else if (code === "CALLBACK" && opts.callbackAt) {
      await db.run(
        "UPDATE cx_contacts SET status = 'CALLBACK', next_attempt_at = ?, last_disposition = ?, updated_at = ? WHERE id = ?",
        opts.callbackAt,
        code,
        ts,
        call.contact_id
      );
      await db.run(
        `INSERT INTO cx_callbacks (id, contact_id, campaign_id, agent_id, scheduled_at, reason, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
        randomId("cbk", 8),
        call.contact_id,
        call.campaign_id,
        call.agent_id,
        opts.callbackAt,
        notes || "Callback programado por agente",
        ts
      );
    } else if (code === "NO_ANSWER" || code === "VOICEMAIL" || code === "BUSY") {
      await scheduleContactRetry(call, code);
    } else {
      const nextContactStatus = code === "WRONG_NUMBER" || code === "NOT_INTERESTED" ? "EXHAUSTED" : "CONTACTED";
      await db.run(
        "UPDATE cx_contacts SET status = ?, last_disposition = ?, updated_at = ? WHERE id = ?",
        nextContactStatus,
        code,
        ts,
        call.contact_id
      );
    }
  }
  await releaseAgentToAvailable(call.agent_id, ts);
  await logCallEvent(call.id, "DISPOSITION", opts.actor, {
    disposition_code: code,
    notes,
    callback_at: opts.callbackAt ?? null,
    add_to_dnc: Boolean(opts.addToDnc || code === "DNC")
  });
  const updated = await db.get("SELECT * FROM cx_calls WHERE id = ?", call.id);
  broadcastCallingEvent("call_updated", { call: updated });
  return updated;
}
async function runCallIntelligence(opts) {
  const call = await db.get("SELECT * FROM cx_calls WHERE id = ?", opts.callId);
  if (!call) throw Object.assign(new Error("Llamada no encontrada."), { status: 404, code: "CALL_NOT_FOUND" });
  const contact = call.contact_id ? await db.get("SELECT * FROM cx_contacts WHERE id = ?", call.contact_id) : null;
  const camp = call.campaign_id ? await db.get("SELECT use_case FROM cx_campaigns WHERE id = ?", call.campaign_id) : null;
  let analysis = null;
  if (opts.audioBase64) {
    analysis = await analyzeAudioWithGemini({
      audioBase64: opts.audioBase64,
      mimeType: opts.mimeType,
      contactName: contact?.full_name || "Cliente Kuota",
      businessName: contact?.business_name,
      useCase: camp?.use_case
    });
  }
  if (!analysis) {
    let text = opts.transcriptText || call.transcript_text || "";
    let segments = opts.segments || safeJsonParse(call.transcript_segments_json, []);
    let engine = "LOCAL_TRANSCRIPT_ANALYZER";
    if (opts.audioBase64) {
      const fw = await transcribeAudioWithFasterWhisper({ audioBase64: opts.audioBase64, mimeType: opts.mimeType });
      if (fw.ok && fw.text) {
        text = fw.text;
        segments = fw.segments;
        engine = "FASTER_WHISPER";
      }
    }
    analysis = {
      ...analyzeCallTranscript({
        transcriptText: text,
        segments,
        contactName: contact?.full_name || "Cliente Kuota",
        businessName: contact?.business_name,
        useCase: camp?.use_case,
        dispositionCode: call.disposition_code,
        talkSec: call.talk_sec,
        whatsappSent: Number(call.whatsapp_sent_count ?? 0) > 0,
        paymentLinkSent: Boolean(call.payment_link_url)
      }),
      engine
    };
  }
  const ts = nowIso();
  const isMachine = analysis.amd_evaluation?.result === "MACHINE";
  const nextAmdResult = isMachine ? "MACHINE" : call.amd_result || (analysis.amd_evaluation?.result === "HUMAN" ? "HUMAN" : null);
  const amdReason = isMachine ? `${analysis.amd_evaluation.carrier || "VOICEMAIL"}: ${analysis.amd_evaluation.matched_phrase || "Buz\xF3n detectado"}` : call.amd_reason || null;
  await db.run(
    `UPDATE cx_calls
     SET transcript_text = ?, transcript_segments_json = ?, ai_summary = ?,
         sentiment = ?, qa_score = ?, ai_objections_json = ?, ai_next_action = ?,
         amd_result = ?, amd_reason = ?, updated_at = ?
     WHERE id = ?`,
    analysis.transcript_text,
    JSON.stringify(analysis.segments),
    analysis.ai_summary,
    analysis.sentiment,
    analysis.qa_score,
    JSON.stringify(analysis.detected_objections || []),
    analysis.next_best_action,
    nextAmdResult,
    amdReason,
    ts,
    call.id
  );
  await logCallEvent(call.id, "TRANSCRIPT_QA_READY", opts.actor, {
    engine: analysis.engine,
    qa_score: analysis.qa_score,
    sentiment: analysis.sentiment,
    objections: analysis.detected_objections,
    amd: analysis.amd_evaluation
  });
  const updated = await db.get("SELECT * FROM cx_calls WHERE id = ?", call.id);
  broadcastCallingEvent("transcript_ready", {
    call_id: call.id,
    qa_score: analysis.qa_score,
    sentiment: analysis.sentiment,
    amd_result: nextAmdResult
  });
  return { call: updated, intelligence: analysis };
}
async function pullNextContactForAgent(opts) {
  const campaign = await db.get("SELECT * FROM cx_campaigns WHERE id = ?", opts.campaignId);
  if (!campaign) throw Object.assign(new Error("Campa\xF1a no encontrada."), { status: 404, code: "CAMPAIGN_NOT_FOUND" });
  const agent = await db.get("SELECT * FROM cx_agents WHERE id = ?", opts.agentId);
  if (!agent) throw Object.assign(new Error("Agente no encontrado."), { status: 404, code: "AGENT_NOT_FOUND" });
  const candidates = await pickNextDialableContacts(campaign, 1);
  if (candidates.length === 0) {
    return { contact: null, call: null, script: null, message: "No quedan contactos pendientes en esta campa\xF1a." };
  }
  const contact = candidates[0];
  const scriptRow = campaign.script_id ? await db.get("SELECT * FROM cx_scripts WHERE id = ?", campaign.script_id) : null;
  const renderedScript = scriptRow ? {
    ...scriptRow,
    greeting_rendered: renderDynamicScript(scriptRow.greeting, { contact, agentName: agent.display_name }),
    body_rendered: renderDynamicScript(scriptRow.body_markdown, { contact, agentName: agent.display_name }),
    whatsapp_rendered: renderDynamicScript(scriptRow.whatsapp_template || "", { contact, agentName: agent.display_name }),
    objections: safeJsonParse(scriptRow.objections_json, []),
    checklist: safeJsonParse(scriptRow.checklist_json, [])
  } : null;
  let callResult = null;
  if (opts.autoDial) {
    callResult = await dialContact({
      contactId: contact.id,
      campaignId: campaign.id,
      queueId: campaign.queue_id,
      agentId: agent.id,
      dialingMode: campaign.dialing_mode,
      mediaMode: opts.mediaMode,
      bypassCallingHours: opts.bypassCallingHours,
      actor: opts.actor
    });
  } else {
    await db.run("UPDATE cx_contacts SET assigned_agent_id = ?, updated_at = ? WHERE id = ?", agent.id, nowIso(), contact.id);
  }
  const stats = await loadHistoricalOutcomeStats();
  const allAgents = toRoutingAgents(await db.all("SELECT * FROM cx_agents"));
  const leadScore = scoreLeadConversion(contact, stats);
  const bestMatch = matchBestAgentForLead(contact, leadScore, allAgents, stats);
  return {
    contact: { ...contact, conversion_prob_pct: leadScore.conversion_prob_pct, conversion_tier: leadScore.tier, routing_reasons: leadScore.reasons },
    call: callResult?.call ?? null,
    blocked: callResult?.blocked ?? false,
    reason: callResult?.reason ?? null,
    webrtc_token: callResult?.webrtc_token ?? null,
    livekit_url: callResult?.livekit_url ?? null,
    room_name: callResult?.room_name ?? null,
    detail: callResult?.detail ?? null,
    script: renderedScript,
    routing: {
      ...leadScore,
      recommended_agent_id: bestMatch.agent?.id ?? null,
      recommended_agent_name: bestMatch.agent?.display_name ?? null,
      agent_match_score: bestMatch.matchScore,
      routing_reason: bestMatch.reason
    }
  };
}
async function getWallboardMetrics() {
  const activeCalls = await db.all(
    `SELECT c.*, ct.full_name AS contact_name, ct.business_name, ct.ruc, ct.segment,
            a.display_name AS agent_name, a.sip_extension, cp.name AS campaign_name
     FROM cx_calls c
     LEFT JOIN cx_contacts ct ON ct.id = c.contact_id
     LEFT JOIN cx_agents a ON a.id = c.agent_id
     LEFT JOIN cx_campaigns cp ON cp.id = c.campaign_id
     WHERE c.status IN ('QUEUED', 'DIALING', 'RINGING', 'AMD_CHECK', 'ANSWERED', 'IN_PROGRESS', 'ON_HOLD', 'WRAP_UP')
     ORDER BY c.created_at DESC
     LIMIT 100`
  );
  const totals = await db.get(
    `SELECT
       COUNT(*) AS total_calls,
       SUM(CASE WHEN answered_at IS NOT NULL THEN 1 ELSE 0 END) AS answered_calls,
       SUM(CASE WHEN answered_at IS NOT NULL AND COALESCE(ring_sec, 0) <= 20 THEN 1 ELSE 0 END) AS answered_within_20s,
       SUM(CASE WHEN amd_result = 'HUMAN' OR (answered_at IS NOT NULL AND amd_result IS NULL) THEN 1 ELSE 0 END) AS human_calls,
       SUM(CASE WHEN status = 'VOICEMAIL' OR amd_result = 'MACHINE' THEN 1 ELSE 0 END) AS voicemail_calls,
       SUM(CASE WHEN status = 'ABANDONED' THEN 1 ELSE 0 END) AS abandoned_calls,
       SUM(CASE WHEN status = 'BLOCKED_DNC' THEN 1 ELSE 0 END) AS blocked_dnc,
       SUM(CASE WHEN disposition_code IN ('SALE_WON', 'KYC_ACTIVATED', 'PAYMENT_PROMISE') THEN 1 ELSE 0 END) AS converted_calls,
       COALESCE(SUM(COALESCE(talk_sec, 0)), 0) AS total_talk_sec,
       COALESCE(AVG(NULLIF(talk_sec, 0)), 0) AS avg_talk_sec,
       COALESCE(AVG(NULLIF(ring_sec, 0)), 0) AS avg_ring_sec,
       COALESCE(AVG(NULLIF(wrap_up_sec, 0)), 0) AS avg_wrap_sec,
       COALESCE(AVG(qa_score), 0) AS avg_qa_score,
       COALESCE(SUM(whatsapp_sent_count), 0) AS whatsapp_sent,
       SUM(CASE WHEN payment_link_url IS NOT NULL THEN 1 ELSE 0 END) AS payment_links_issued
     FROM cx_calls`
  );
  const totalCalls = Number(totals?.total_calls ?? 0);
  const answeredCalls = Number(totals?.answered_calls ?? 0);
  const answeredWithin20s = Number(totals?.answered_within_20s ?? 0);
  const humanCalls = Number(totals?.human_calls ?? 0);
  const abandonedCalls = Number(totals?.abandoned_calls ?? 0);
  const convertedCalls = Number(totals?.converted_calls ?? 0);
  const totalTalkSec = Number(totals?.total_talk_sec ?? 0);
  const asrPct = totalCalls > 0 ? Number((answeredCalls / totalCalls * 100).toFixed(1)) : 0;
  const sla20sPct = answeredCalls > 0 ? Number((answeredWithin20s / answeredCalls * 100).toFixed(1)) : 100;
  const abandonPct = humanCalls > 0 ? Number((abandonedCalls / humanCalls * 100).toFixed(2)) : 0;
  const conversionPct = answeredCalls > 0 ? Number((convertedCalls / answeredCalls * 100).toFixed(1)) : 0;
  const ahtSec = Math.round(Number(totals?.avg_talk_sec ?? 0) + Number(totals?.avg_wrap_sec ?? 0));
  const estimatedSipUsd = Number((totalTalkSec / 60 * 0.018).toFixed(3));
  const rawAgents = await db.all("SELECT * FROM cx_agents ORDER BY role DESC, display_name ASC");
  const agents = rawAgents.map(({ pin_hash, ...rest }) => ({ ...rest, has_pin: Boolean(pin_hash) }));
  const agentCounts = { AVAILABLE: 0, ON_CALL: 0, WRAP_UP: 0, BREAK: 0, AWAY: 0, OFFLINE: 0 };
  for (const a of agents) agentCounts[a.status] = (agentCounts[a.status] ?? 0) + 1;
  const staffedAgents = (agentCounts.AVAILABLE || 0) + (agentCounts.ON_CALL || 0) + (agentCounts.WRAP_UP || 0);
  const busyAgents = (agentCounts.ON_CALL || 0) + (agentCounts.WRAP_UP || 0);
  const occupancyPct = staffedAgents > 0 ? Number((busyAgents / staffedAgents * 100).toFixed(1)) : 0;
  const inboundRinging = await db.all(
    `SELECT c.*, ct.full_name AS contact_name, ct.business_name, ct.ruc, ct.city, ct.segment, ct.priority
     FROM cx_calls c
     LEFT JOIN cx_contacts ct ON ct.id = c.contact_id
     WHERE c.direction = 'INBOUND' AND c.status = 'RINGING'
     ORDER BY c.created_at DESC
     LIMIT 10`
  );
  const [contactStats, agentLeaderboard, segmentBreakdown] = await Promise.all([
    db.get(
      `SELECT COUNT(*) AS total_leads,
              SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END) AS dialed_leads,
              SUM(CASE WHEN status IN ('CONTACTED', 'CONVERTED', 'CALLBACK') THEN 1 ELSE 0 END) AS contacted_leads,
              SUM(CASE WHEN status = 'CONVERTED' THEN 1 ELSE 0 END) AS converted_leads
       FROM cx_contacts`
    ),
    db.all(
      `SELECT a.id, a.display_name, a.sip_extension, a.status,
              COUNT(c.id) AS total_calls,
              SUM(CASE WHEN c.answered_at IS NOT NULL THEN 1 ELSE 0 END) AS answered_calls,
              SUM(CASE WHEN c.disposition_code IN ('SALE_WON', 'KYC_ACTIVATED', 'PAYMENT_PROMISE') THEN 1 ELSE 0 END) AS converted_calls,
              ROUND(COALESCE(AVG(NULLIF(c.talk_sec, 0)), 0)) AS avg_talk_sec,
              ROUND(COALESCE(AVG(c.qa_score), 0)) AS avg_qa_score
       FROM cx_agents a
       LEFT JOIN cx_calls c ON c.agent_id = a.id
       GROUP BY a.id, a.display_name, a.sip_extension, a.status
       ORDER BY converted_calls DESC, answered_calls DESC, a.display_name ASC`
    ),
    db.all(
      `SELECT COALESCE(NULLIF(city, ''), 'Lima') AS zone,
              COALESCE(NULLIF(kyc_status, ''), 'GENERAL') AS tier,
              COUNT(*) AS total_leads,
              SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END) AS dialed_leads,
              SUM(CASE WHEN status = 'CONVERTED' THEN 1 ELSE 0 END) AS converted_leads
       FROM cx_contacts
       GROUP BY COALESCE(NULLIF(city, ''), 'Lima'), COALESCE(NULLIF(kyc_status, ''), 'GENERAL')
       ORDER BY total_leads DESC
       LIMIT 12`
    )
  ]);
  const dispositions = await db.all(
    `SELECT COALESCE(disposition_code, status) AS disposition_code, COUNT(*) AS cnt
     FROM cx_calls
     GROUP BY COALESCE(disposition_code, status)
     ORDER BY cnt DESC
     LIMIT 12`
  );
  const campaigns = await db.all(
    `SELECT cp.*, l.name AS list_name, l.total_contacts, l.valid_contacts, q.name AS queue_name,
            (SELECT COUNT(*) FROM cx_contacts c WHERE c.list_id = cp.list_id AND c.status IN ('NEW','QUEUED','CALLBACK')) AS pending_contacts,
            (SELECT COUNT(*) FROM cx_contacts c WHERE c.list_id = cp.list_id AND c.status = 'CONVERTED') AS converted_contacts,
            (SELECT COUNT(*) FROM cx_calls cl WHERE cl.campaign_id = cp.id) AS total_dials
     FROM cx_campaigns cp
     LEFT JOIN cx_contact_lists l ON l.id = cp.list_id
     LEFT JOIN cx_queues q ON q.id = cp.queue_id
     ORDER BY (cp.status = 'RUNNING') DESC, cp.updated_at DESC`
  );
  const dncCount = await db.get("SELECT COUNT(*) AS cnt FROM cx_dnc_numbers");
  const pendingCallbacks = await db.all(
    `SELECT cb.*, ct.full_name, ct.business_name, ct.phone_e164, a.display_name AS agent_name
     FROM cx_callbacks cb
     JOIN cx_contacts ct ON ct.id = cb.contact_id
     LEFT JOIN cx_agents a ON a.id = cb.agent_id
     WHERE cb.status = 'PENDING'
     ORDER BY cb.scheduled_at ASC
     LIMIT 20`
  );
  const predictiveRouting = await getPredictiveRoutingBoard({ limit: 12 });
  return {
    kpis: {
      active_calls: activeCalls.length,
      total_calls: totalCalls,
      answered_calls: answeredCalls,
      human_calls: humanCalls,
      voicemail_calls: Number(totals?.voicemail_calls ?? 0),
      abandoned_calls: abandonedCalls,
      blocked_dnc: Number(totals?.blocked_dnc ?? 0),
      converted_calls: convertedCalls,
      asr_pct: asrPct,
      service_level_20s_pct: sla20sPct,
      occupancy_pct: occupancyPct,
      abandon_rate_pct: abandonPct,
      conversion_pct: conversionPct,
      aht_sec: ahtSec,
      avg_talk_sec: Math.round(Number(totals?.avg_talk_sec ?? 0)),
      avg_ring_sec: Math.round(Number(totals?.avg_ring_sec ?? 0)),
      avg_wrap_sec: Math.round(Number(totals?.avg_wrap_sec ?? 0)),
      avg_qa_score: Math.round(Number(totals?.avg_qa_score ?? 0)),
      total_talk_min: Number((totalTalkSec / 60).toFixed(1)),
      estimated_sip_usd: estimatedSipUsd,
      whatsapp_sent: Number(totals?.whatsapp_sent ?? 0),
      payment_links_issued: Number(totals?.payment_links_issued ?? 0),
      dnc_registry_size: Number(dncCount?.cnt ?? 0),
      sse_clients: getActiveCallingStreamsCount()
    },
    funnel: {
      total_leads: Number(contactStats?.total_leads ?? 0),
      dialed_leads: Number(contactStats?.dialed_leads ?? 0),
      answered_calls: answeredCalls,
      omnichannel_touches: Number(totals?.whatsapp_sent ?? 0) + Number(totals?.payment_links_issued ?? 0),
      converted_leads: Math.max(convertedCalls, Number(contactStats?.converted_leads ?? 0))
    },
    agent_leaderboard: agentLeaderboard.map((r) => ({
      id: r.id,
      display_name: r.display_name,
      sip_extension: r.sip_extension,
      status: r.status,
      total_calls: Number(r.total_calls ?? 0),
      answered_calls: Number(r.answered_calls ?? 0),
      converted_calls: Number(r.converted_calls ?? 0),
      asr_pct: Number(r.total_calls ?? 0) > 0 ? Number((Number(r.answered_calls ?? 0) / Number(r.total_calls ?? 0) * 100).toFixed(1)) : 0,
      avg_talk_sec: Number(r.avg_talk_sec ?? 0),
      avg_qa_score: Number(r.avg_qa_score ?? 0)
    })),
    segment_breakdown: segmentBreakdown.map((r) => ({
      zone: r.zone,
      tier: r.tier,
      total_leads: Number(r.total_leads ?? 0),
      dialed_leads: Number(r.dialed_leads ?? 0),
      converted_leads: Number(r.converted_leads ?? 0)
    })),
    trunks: getAllTrunkHealthSnapshots(),
    ari_bridge: getAriBridgeStatus(),
    agent_counts: agentCounts,
    agents,
    active_calls: activeCalls,
    inbound_ringing: inboundRinging,
    campaigns,
    dispositions,
    pending_callbacks: pendingCallbacks,
    predictive_routing: predictiveRouting,
    telephony_provider: getTelephonyConfig().activeProvider,
    timestamp: nowIso()
  };
}
async function renderPrometheusMetrics() {
  const wb = await getWallboardMetrics();
  const lines = [
    "# HELP kuota_cx_active_calls Llamadas activas en curso en Kuota CX",
    "# TYPE kuota_cx_active_calls gauge",
    `kuota_cx_active_calls ${wb.kpis.active_calls}`,
    "# HELP kuota_cx_calls_total Total acumulado de llamadas procesadas",
    "# TYPE kuota_cx_calls_total counter",
    `kuota_cx_calls_total{outcome="total"} ${wb.kpis.total_calls}`,
    `kuota_cx_calls_total{outcome="answered"} ${wb.kpis.answered_calls}`,
    `kuota_cx_calls_total{outcome="human"} ${wb.kpis.human_calls}`,
    `kuota_cx_calls_total{outcome="voicemail"} ${wb.kpis.voicemail_calls}`,
    `kuota_cx_calls_total{outcome="abandoned"} ${wb.kpis.abandoned_calls}`,
    `kuota_cx_calls_total{outcome="blocked_dnc"} ${wb.kpis.blocked_dnc}`,
    `kuota_cx_calls_total{outcome="converted"} ${wb.kpis.converted_calls}`,
    "# HELP kuota_cx_asr_percent Tasa de respuesta / contacto (%)",
    "# TYPE kuota_cx_asr_percent gauge",
    `kuota_cx_asr_percent ${wb.kpis.asr_pct}`,
    "# HELP kuota_cx_sla_20s_percent Nivel de servicio SLA (contestadas <= 20s) (%)",
    "# TYPE kuota_cx_sla_20s_percent gauge",
    `kuota_cx_sla_20s_percent ${wb.kpis.service_level_20s_pct}`,
    "# HELP kuota_cx_agent_occupancy_percent Ocupaci\xF3n activa del equipo (%)",
    "# TYPE kuota_cx_agent_occupancy_percent gauge",
    `kuota_cx_agent_occupancy_percent ${wb.kpis.occupancy_pct}`,
    "# HELP kuota_cx_estimated_sip_usd Costo acumulado estimado de minutos SIP Zadarma (USD)",
    "# TYPE kuota_cx_estimated_sip_usd gauge",
    `kuota_cx_estimated_sip_usd ${wb.kpis.estimated_sip_usd}`,
    "# HELP kuota_cx_abandon_rate_percent Tasa de abandono predictivo (%)",
    "# TYPE kuota_cx_abandon_rate_percent gauge",
    `kuota_cx_abandon_rate_percent ${wb.kpis.abandon_rate_pct}`,
    "# HELP kuota_cx_aht_seconds Tiempo medio de atenci\xF3n AHT en segundos",
    "# TYPE kuota_cx_aht_seconds gauge",
    `kuota_cx_aht_seconds ${wb.kpis.aht_sec}`,
    "# HELP kuota_cx_qa_score_avg Puntaje promedio QA IA (0-100)",
    "# TYPE kuota_cx_qa_score_avg gauge",
    `kuota_cx_qa_score_avg ${wb.kpis.avg_qa_score}`,
    "# HELP kuota_cx_omnichannel_total Acciones omnicanal disparadas desde llamadas",
    "# TYPE kuota_cx_omnichannel_total counter",
    `kuota_cx_omnichannel_total{channel="whatsapp"} ${wb.kpis.whatsapp_sent}`,
    `kuota_cx_omnichannel_total{channel="payment_link"} ${wb.kpis.payment_links_issued}`,
    "# HELP kuota_cx_agents Agentes por estado operativo",
    "# TYPE kuota_cx_agents gauge"
  ];
  for (const [st, cnt] of Object.entries(wb.agent_counts)) {
    lines.push(`kuota_cx_agents{status="${st}"} ${cnt}`);
  }
  lines.push("# HELP kuota_cx_trunk_circuit_state Estado de Circuit Breaker por troncal SIP (0=CLOSED, 1=HALF_OPEN, 2=OPEN)");
  lines.push("# TYPE kuota_cx_trunk_circuit_state gauge");
  for (const tr of wb.trunks) {
    const val = tr.circuit_state === "CLOSED" ? 0 : tr.circuit_state === "HALF_OPEN" ? 1 : 2;
    lines.push(`kuota_cx_trunk_circuit_state{trunk="${tr.trunk}"} ${val}`);
  }
  lines.push("");
  return lines.join("\n");
}
async function handleLiveKitWebhookEvent(payload) {
  const ev = String(payload?.event || "").toLowerCase();
  const roomName = String(payload?.room?.name || "").trim();
  const participant = payload?.participant || {};
  const attrs = participant?.attributes || {};
  const identity = String(participant?.identity || "");
  const sipCallStatus = String(attrs["sip.callStatus"] || "").toLowerCase();
  const ts = nowIso();
  let call = roomName ? await db.get("SELECT * FROM cx_calls WHERE sip_room_name = ? ORDER BY created_at DESC LIMIT 1", roomName) : null;
  if (!call && roomName.startsWith("kuota-cx-")) {
    const inferredId = roomName.replace(/^kuota-cx-/, "");
    call = await db.get("SELECT * FROM cx_calls WHERE id = ?", inferredId);
  }
  if (!call && payload?.call_id) {
    call = await db.get("SELECT * FROM cx_calls WHERE id = ?", String(payload.call_id));
  }
  const isInboundEvent = !call && ev === "participant_joined" && (roomName.startsWith("inbound-") || Boolean(attrs["sip.trunkID"] || attrs["sip.phoneNumber"]));
  if (isInboundEvent && roomName) {
    const rawCaller = attrs["sip.phoneNumber"] || attrs["sip.callFrom"] || identity.replace(/^sip_/, "") || "Desconocido";
    const norm = normalizePeruPhone(rawCaller);
    const fromNumber = norm.valid ? norm.e164 : rawCaller.slice(0, 30);
    const toNumber = attrs["sip.trunkPhoneNumber"] || (process.env.KUOTA_CX_CALLER_ID || "").trim() || "SIN_NUMERO_TRONCAL";
    const contact = norm.valid ? await db.get(
      "SELECT * FROM cx_contacts WHERE phone_e164 = ? OR alt_phone_e164 = ? ORDER BY priority DESC, updated_at DESC LIMIT 1",
      norm.e164,
      norm.e164
    ) : null;
    const callId = randomId("cal", 8);
    await db.run(
      `INSERT INTO cx_calls (
         id, contact_id, queue_id, direction, dialing_mode, telephony_provider,
         external_call_id, sip_room_name, from_number, to_number, status,
         queued_at, dialed_at, created_at, updated_at
       ) VALUES (?, ?, 'que_kuota_ventas', 'INBOUND', 'PREVIEW', 'LIVEKIT_SIP', ?, ?, ?, ?, 'RINGING', ?, ?, ?, ?)`,
      callId,
      contact?.id ?? null,
      attrs["sip.callID"] || participant.sid || callId,
      roomName,
      fromNumber,
      toNumber,
      ts,
      ts,
      ts,
      ts
    );
    await logCallEvent(callId, "INBOUND_RINGING", "livekit-sip", {
      room_name: roomName,
      from_number: fromNumber,
      matched_contact: contact?.full_name || null
    });
    const created = await db.get("SELECT * FROM cx_calls WHERE id = ?", callId);
    broadcastCallingEvent("inbound_call", { call: created, contact });
    return { handled: true, inbound: true, call_id: callId, contact_id: contact?.id ?? null };
  }
  if (!call) {
    return { handled: false, ignored: true, event: ev, room: roomName };
  }
  if (ev === "egress_ended") {
    const fileUrl = payload?.egressInfo?.fileResults?.[0]?.location || payload?.egressInfo?.file?.location || null;
    if (fileUrl && !call.recording_url) {
      await db.run("UPDATE cx_calls SET recording_url = ?, recording_key = ?, updated_at = ? WHERE id = ?", fileUrl, payload?.egressInfo?.egressId || null, ts, call.id);
      await logCallEvent(call.id, "SERVER_RECORDING_READY", "livekit-egress", { location: fileUrl });
    }
    return { handled: true, call_id: call.id, event: ev };
  }
  if ((ev === "participant_joined" || ev === "sip_call_answered") && (!identity || identity.startsWith("callee-") || sipCallStatus === "active")) {
    if (["QUEUED", "DIALING", "RINGING", "AMD_CHECK"].includes(call.status)) {
      await performCallAction({ callId: call.id, action: "ANSWER", actor: "livekit-webhook" }).catch(() => {
      });
      if (roomName) runBg(maybeStartLiveKitAudioEgress(roomName, call.id));
    }
    return { handled: true, call_id: call.id, event: ev };
  }
  if (ev === "participant_left" && (identity.startsWith("callee-") || identity.startsWith("sip_"))) {
    const reason = String(participant?.disconnectReason || attrs["sip.callStatus"] || "").toUpperCase();
    if (["QUEUED", "DIALING", "RINGING", "AMD_CHECK", "ANSWERED", "IN_PROGRESS", "ON_HOLD"].includes(call.status)) {
      const act = !call.answered_at && (reason.includes("BUSY") || reason.includes("REJECTED") || reason.includes("486")) ? "BUSY" : "HANGUP";
      await performCallAction({ callId: call.id, action: act, actor: "livekit-webhook" }).catch(() => {
      });
    }
    return { handled: true, call_id: call.id, event: ev };
  }
  if (ev === "room_finished" || ev === "sip_call_ended") {
    if (["QUEUED", "DIALING", "RINGING", "AMD_CHECK", "ANSWERED", "IN_PROGRESS", "ON_HOLD"].includes(call.status)) {
      await performCallAction({ callId: call.id, action: "HANGUP", actor: "livekit-webhook" }).catch(() => {
      });
    }
    return { handled: true, call_id: call.id, event: ev };
  }
  return { handled: false, ignored: true, call_id: call.id, event: ev };
}
async function answerInboundCall(opts) {
  const call = await db.get("SELECT * FROM cx_calls WHERE id = ?", opts.callId);
  if (!call) throw Object.assign(new Error("Llamada entrante no encontrada."), { status: 404, code: "CALL_NOT_FOUND" });
  const agent = await db.get("SELECT * FROM cx_agents WHERE id = ?", opts.agentId);
  if (!agent) throw Object.assign(new Error("Agente no encontrado."), { status: 404, code: "AGENT_NOT_FOUND" });
  const cfg = getTelephonyConfig();
  const updated = await performCallAction({
    callId: call.id,
    action: "ANSWER",
    agentId: agent.id,
    actor: opts.actor
  });
  const contact = updated.contact_id ? await db.get("SELECT * FROM cx_contacts WHERE id = ?", updated.contact_id) : null;
  const roomName = updated.sip_room_name || `inbound-${updated.id}`;
  const webrtcToken = cfg.livekit.configured ? signLiveKitJwt({
    apiKey: cfg.livekit.apiKey,
    apiSecret: cfg.livekit.apiSecret,
    identity: `agent-${agent.sip_extension || agent.id}`,
    name: agent.display_name,
    roomName,
    ttlSec: 3600
  }) : null;
  return {
    call: updated,
    contact,
    webrtc_token: webrtcToken,
    livekit_url: cfg.livekit.configured ? cfg.livekit.wsUrl : null,
    room_name: roomName
  };
}
async function createSupervisorRoomToken(opts) {
  const call = await db.get("SELECT * FROM cx_calls WHERE id = ?", opts.callId);
  if (!call) throw Object.assign(new Error("Llamada no encontrada."), { status: 404, code: "CALL_NOT_FOUND" });
  const sup = await db.get("SELECT * FROM cx_agents WHERE id = ?", opts.supervisorAgentId);
  if (!sup || !["SUPERVISOR", "ADMIN"].includes(sup.role)) {
    throw Object.assign(new Error("Solo un Supervisor o Admin puede monitorear llamadas en vivo."), { status: 403, code: "SUPERVISOR_REQUIRED" });
  }
  const cfg = getTelephonyConfig();
  const roomName = call.sip_room_name || `kuota-cx-${call.id}`;
  const isSilent = opts.mode === "MONITOR";
  const token = cfg.livekit.configured ? signLiveKitJwt({
    apiKey: cfg.livekit.apiKey,
    apiSecret: cfg.livekit.apiSecret,
    identity: `sup-${sup.sip_extension || sup.id}`,
    name: `Supervisor \xB7 ${sup.display_name}`,
    roomName,
    canPublish: !isSilent,
    hidden: isSilent,
    ttlSec: 1800
  }) : null;
  await logCallEvent(call.id, `SUPERVISE_${opts.mode}`, opts.actor, { supervisor_id: sup.id, room_name: roomName });
  return {
    call,
    mode: opts.mode,
    webrtc_token: token,
    livekit_url: cfg.livekit.configured ? cfg.livekit.wsUrl : null,
    room_name: roomName
  };
}

// backend/src/routes/calling.routes.ts
var callingRouter = Router();
var actor = (req) => headerString(req, "x-admin-actor")?.trim().slice(0, 60) || req.admin?.actorId || "cx-ops";
var cleanStr = (v, max = 140) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max);
function verifyCxWebhook(req) {
  const expected = (process.env.KUOTA_CX_WEBHOOK_SECRET || secrets.adminToken || "").trim();
  if (!expected) return false;
  const provided = headerString(req, "x-cx-webhook-secret") || headerString(req, "x-admin-token") || (headerString(req, "authorization") || "").replace(/^Bearer\s+/i, "");
  return Boolean(provided && safeEqual(provided.trim(), expected));
}
callingRouter.post("/webhooks/asterisk", async (req, res) => {
  if (!verifyCxWebhook(req)) return fail(res, 401, "WEBHOOK_UNAUTHORIZED", "Secreto de webhook Asterisk inv\xE1lido.");
  const b = req.body ?? {};
  const callId = cleanStr(b.call_id || b.channel_id, 60);
  const ev = cleanStr(b.event || b.type, 40).toUpperCase();
  if (!callId) return fail(res, 422, "CALL_ID_REQUIRED", "Falta call_id.");
  try {
    if (ev === "ANSWERED" || ev === "AMD_HUMAN") {
      await performCallAction({ callId, action: "AMD_HUMAN", actor: "asterisk-ari" });
    } else if (ev === "AMD_MACHINE" || ev === "VOICEMAIL") {
      await performCallAction({ callId, action: "AMD_MACHINE", actor: "asterisk-ari" });
    } else if (ev === "NO_ANSWER") {
      await performCallAction({ callId, action: "NO_ANSWER", actor: "asterisk-ari" });
    } else if (ev === "BUSY") {
      await performCallAction({ callId, action: "BUSY", actor: "asterisk-ari" });
    } else if (ev === "HANGUP" || ev === "CHANNEL_DESTROYED") {
      await performCallAction({ callId, action: "HANGUP", actor: "asterisk-ari" });
    }
    res.json({ ok: true, call_id: callId, event: ev });
  } catch (e) {
    return fail(res, e?.status || 400, e?.code || "WEBHOOK_ERROR", e?.message || "Error procesando webhook Asterisk.");
  }
});
callingRouter.post("/webhooks/livekit", async (req, res) => {
  const okLiveKit = verifyLiveKitWebhookJwt(headerString(req, "authorization"), req.rawBody);
  const okSecret = verifyCxWebhook(req);
  if (!okLiveKit && !okSecret) {
    return fail(res, 401, "WEBHOOK_UNAUTHORIZED", "Firma JWT / secreto de webhook LiveKit inv\xE1lido.");
  }
  try {
    const out = await handleLiveKitWebhookEvent(req.body ?? {});
    res.json({ ok: true, ...out });
  } catch (e) {
    return fail(res, e?.status || 400, e?.code || "LIVEKIT_WEBHOOK_ERROR", e?.message || "Error procesando webhook LiveKit.");
  }
});
callingRouter.get("/metrics", async (req, res) => {
  const promTok = (process.env.KUOTA_PROMETHEUS_TOKEN || "").trim();
  const provided = headerString(req, "x-admin-token") || (headerString(req, "authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const okProm = Boolean(promTok && provided && safeEqual(provided, promTok));
  const okAdmin = Boolean(secrets.adminToken && provided && safeEqual(provided, secrets.adminToken));
  if (!okProm && !okAdmin) {
    return fail(res, 401, "METRICS_UNAUTHORIZED", "Token requerido para consultar m\xE9tricas Prometheus de Kuota CX.");
  }
  await ensureCallingBootstrap();
  const body = await renderPrometheusMetrics();
  res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
  res.send(body);
});
callingRouter.use(requireAdmin(secrets.adminToken));
callingRouter.get("/bootstrap", async (_req, res) => {
  await ensureCallingBootstrap();
  const [wallboard, lists, queues, scripts, dnc, stack] = await Promise.all([
    getWallboardMetrics(),
    db.all("SELECT * FROM cx_contact_lists ORDER BY updated_at DESC"),
    db.all("SELECT * FROM cx_queues ORDER BY name ASC"),
    db.all("SELECT * FROM cx_scripts ORDER BY updated_at DESC"),
    db.all("SELECT * FROM cx_dnc_numbers ORDER BY created_at DESC LIMIT 200"),
    probeOpenSourceStackStatus()
  ]);
  res.json({
    wallboard,
    lists,
    queues,
    scripts,
    dnc,
    dispositions: DISPOSITION_CODES,
    stack
  });
});
callingRouter.get("/stack-status", async (_req, res) => {
  res.json(await probeOpenSourceStackStatus());
});
callingRouter.get("/stream", async (_req, res) => {
  await ensureCallingBootstrap();
  attachCallingSseStream(res);
});
var TEMPLATE_HEADERS = [
  "nombre_completo",
  "negocio",
  "celular",
  "ruc",
  "dni",
  "ciudad",
  "distrito",
  "segmento",
  "estado_kyc",
  "deuda_soles",
  "prioridad",
  "correo"
];
var TEMPLATE_SAMPLE_ROWS = [
  ["(Ejemplo) Juan Perez Quispe", "Bodega San Martin", "987654321", "10456789012", "45678901", "Lima", "San Juan de Lurigancho", "BODEGA", "PENDING", 0, 85, "juan@ejemplo.pe"],
  ["(Ejemplo) Maria Lopez Ramos", "Distribuidora Sur SAC", "+51 999 888 777", "20601234567", "41234567", "Arequipa", "Cayma", "PROVEEDOR", "APPROVED", 450.5, 90, "maria@ejemplo.pe"]
];
callingRouter.get("/lists/template.xlsx", (_req, res) => {
  const buf = buildXlsxBuffer("Clientes_Kuota", TEMPLATE_HEADERS, TEMPLATE_SAMPLE_ROWS);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="plantilla_clientes_kuota_cx.xlsx"');
  res.send(buf);
});
callingRouter.get("/lists/template.csv", (_req, res) => {
  const buf = buildCsvBuffer(TEMPLATE_HEADERS, TEMPLATE_SAMPLE_ROWS);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="plantilla_clientes_kuota_cx.csv"');
  res.send(buf);
});
callingRouter.get("/lists", async (_req, res) => {
  await ensureCallingBootstrap();
  const lists = await db.all(
    `SELECT l.*,
            (SELECT COUNT(*) FROM cx_list_imports i WHERE i.list_id = l.id) AS import_count,
            (SELECT COUNT(*) FROM cx_contacts c WHERE c.list_id = l.id AND c.status = 'CONVERTED') AS converted_count,
            (SELECT COUNT(*) FROM cx_contacts c WHERE c.list_id = l.id AND c.status IN ('NEW','QUEUED','CALLBACK')) AS pending_count
     FROM cx_contact_lists l
     ORDER BY l.updated_at DESC`
  );
  res.json({ data: lists });
});
callingRouter.post("/lists", async (req, res) => {
  await ensureCallingBootstrap();
  const b = req.body ?? {};
  const name = cleanStr(b.name, 100);
  if (name.length < 2) return fail(res, 422, "LIST_NAME_REQUIRED", "Ingresa un nombre para la base de contactos.");
  const allowedSources = [
    "EXCEL_CSV",
    "KUOTA_KYC_PENDING",
    "KUOTA_MERCHANTS",
    "KUOTA_PROVIDERS",
    "KUOTA_AGENTIC_LEADS",
    "KUOTA_SUNAT_RUC",
    "KUOTA_COLLECTIONS",
    "API_SYNC"
  ];
  const sourceType = allowedSources.includes(String(b.source_type || "").toUpperCase()) ? String(b.source_type).toUpperCase() : "EXCEL_CSV";
  const allowedStrat = ["UPSERT_PHONE", "UPSERT_DOC", "APPEND", "REPLACE_PENDING"];
  const refreshStrategy = allowedStrat.includes(String(b.refresh_strategy || "").toUpperCase()) ? String(b.refresh_strategy).toUpperCase() : "UPSERT_PHONE";
  const id = randomId("lst", 8);
  const ts = nowIso();
  await db.run(
    `INSERT INTO cx_contact_lists (id, name, description, source_type, refresh_strategy, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    name,
    cleanStr(b.description, 300) || null,
    sourceType,
    refreshStrategy,
    actor(req),
    ts,
    ts
  );
  await audit({ actorType: "ADMIN", actorId: actor(req), action: "CX_LIST_CREATED", target: id, result: "OK", ip: clientIp(req) });
  const created = await db.get("SELECT * FROM cx_contact_lists WHERE id = ?", id);
  broadcastCallingEvent("list_refreshed", { list: created });
  res.status(201).json(created);
});
callingRouter.delete("/lists/:id", async (req, res) => {
  const used = await db.get("SELECT COUNT(*) AS cnt FROM cx_campaigns WHERE list_id = ?", req.params.id);
  if (Number(used?.cnt ?? 0) > 0) {
    return fail(res, 409, "LIST_IN_USE", "No puedes eliminar una base asociada a campa\xF1as activas o guardadas.");
  }
  const r = await db.run("DELETE FROM cx_contact_lists WHERE id = ?", req.params.id);
  if (!r.changes) return fail(res, 404, "LIST_NOT_FOUND", "Base de contactos no encontrada.");
  await audit({ actorType: "ADMIN", actorId: actor(req), action: "CX_LIST_DELETED", target: req.params.id, result: "OK", ip: clientIp(req) });
  res.json({ ok: true });
});
callingRouter.get("/lists/:id/imports", async (req, res) => {
  const rows = await db.all(
    "SELECT * FROM cx_list_imports WHERE list_id = ? ORDER BY created_at DESC LIMIT 30",
    req.params.id
  );
  res.json({ data: rows });
});
callingRouter.post("/lists/:id/import", async (req, res) => {
  const list = await db.get("SELECT * FROM cx_contact_lists WHERE id = ?", req.params.id);
  if (!list) return fail(res, 404, "LIST_NOT_FOUND", "Base de contactos no encontrada.");
  const b = req.body ?? {};
  try {
    const parsed = parseSpreadsheetInput({
      fileName: cleanStr(b.file_name, 140) || "clientes.csv",
      contentBase64: typeof b.file_base64 === "string" ? b.file_base64 : void 0,
      csvText: typeof b.csv_text === "string" ? b.csv_text : void 0
    });
    if (parsed.headers.length === 0 || parsed.rows.length === 0) {
      return fail(res, 422, "EMPTY_SPREADSHEET", "El archivo no contiene filas de contactos.");
    }
    const autoMap = autoMapColumns(parsed.headers);
    const mapping = b.column_mapping && typeof b.column_mapping === "object" ? { ...autoMap, ...b.column_mapping } : autoMap;
    if (b.preview_only === true) {
      const sample = parsed.rows.slice(0, 15);
      const mappedPreview = mapRowsToContacts(sample, mapping).map((c) => {
        const p = normalizePeruPhone(c.phone_raw);
        return { ...c, phone_e164: p.e164, phone_valid: p.valid };
      });
      return res.json({
        preview: true,
        format: parsed.format,
        sheet_name: parsed.sheetName,
        total_rows: parsed.rows.length,
        headers: parsed.headers,
        column_mapping: mapping,
        sample_rows: mappedPreview
      });
    }
    if (!mapping.phone_raw) {
      return fail(res, 422, "PHONE_COLUMN_REQUIRED", "Mapea cu\xE1l columna contiene el tel\xE9fono/celular del cliente.");
    }
    const allowedStrat = ["UPSERT_PHONE", "UPSERT_DOC", "APPEND", "REPLACE_PENDING"];
    const strategy = allowedStrat.includes(String(b.strategy || "").toUpperCase()) ? String(b.strategy).toUpperCase() : list.refresh_strategy;
    const contacts = mapRowsToContacts(parsed.rows, mapping);
    const result = await upsertContactsBatch({
      listId: list.id,
      contacts,
      fileName: cleanStr(b.file_name, 140) || `import.${parsed.format.toLowerCase()}`,
      format: parsed.format,
      strategy,
      columnMapping: mapping,
      importedBy: actor(req),
      maxAttempts: Number(b.max_attempts) || 5
    });
    await audit({
      actorType: "ADMIN",
      actorId: actor(req),
      action: "CX_LIST_IMPORTED",
      target: list.id,
      result: "OK",
      ip: clientIp(req),
      details: { rows_total: result.rows_total, inserted: result.rows_inserted, updated: result.rows_updated }
    });
    broadcastCallingEvent("list_refreshed", { list_id: list.id, result });
    res.json(result);
  } catch (e) {
    return fail(res, 422, "IMPORT_PARSE_FAILED", e instanceof Error ? e.message : "No se pudo leer el archivo Excel/CSV.");
  }
});
callingRouter.post("/lists/:id/sync-kuota", async (req, res) => {
  const list = await db.get("SELECT * FROM cx_contact_lists WHERE id = ?", req.params.id);
  if (!list) return fail(res, 404, "LIST_NOT_FOUND", "Base de contactos no encontrada.");
  const b = req.body ?? {};
  const validSources = [
    "KUOTA_KYC_PENDING",
    "KUOTA_MERCHANTS",
    "KUOTA_PROVIDERS",
    "KUOTA_AGENTIC_LEADS",
    "KUOTA_SUNAT_RUC",
    "KUOTA_COLLECTIONS"
  ];
  const rawSource = String(b.source || list.source_type || "").toUpperCase();
  if (!validSources.includes(rawSource)) {
    return fail(res, 422, "INVALID_SYNC_SOURCE", `Fuente Kuota inv\xE1lida. Usa: ${validSources.join(", ")}.`);
  }
  const strategy = ["UPSERT_PHONE", "UPSERT_DOC", "APPEND", "REPLACE_PENDING"].includes(String(b.strategy || "").toUpperCase()) ? String(b.strategy).toUpperCase() : list.refresh_strategy;
  const result = await syncListFromKuotaDb({
    listId: list.id,
    source: rawSource,
    strategy,
    importedBy: actor(req),
    limit: Number(b.limit) || 500
  });
  await audit({
    actorType: "ADMIN",
    actorId: actor(req),
    action: "CX_LIST_SYNCED_KUOTA",
    target: list.id,
    result: "OK",
    ip: clientIp(req),
    details: { source: rawSource, inserted: result.rows_inserted, updated: result.rows_updated }
  });
  broadcastCallingEvent("list_refreshed", { list_id: list.id, source: rawSource, result });
  res.json(result);
});
callingRouter.get("/lists/:id/export", async (req, res) => {
  const agSess = verifyAgentSession(req);
  if (agSess && agSess.role === "AGENT" && !agSess.can_export) {
    return fail(res, 403, "EXPORT_FORBIDDEN", "Tu perfil de asesor no tiene permiso para exportar bases.");
  }
  const list = await db.get("SELECT * FROM cx_contact_lists WHERE id = ?", req.params.id);
  if (!list) return fail(res, 404, "LIST_NOT_FOUND", "Base de contactos no encontrada.");
  const rows = await db.all(
    "SELECT * FROM cx_contacts WHERE list_id = ? ORDER BY priority DESC, created_at DESC LIMIT 10000",
    list.id
  );
  const headers = [
    "id",
    "nombre_completo",
    "negocio",
    "celular_e164",
    "ruc",
    "dni",
    "ciudad",
    "distrito",
    "segmento",
    "estado_kyc",
    "deuda_soles",
    "prioridad",
    "estado_calling",
    "intentos",
    "ultima_tipificacion",
    "ultimo_intento"
  ];
  const data = rows.map((r) => [
    r.id,
    r.full_name,
    r.business_name || "",
    r.phone_e164,
    r.ruc || "",
    r.dni || "",
    r.city || "",
    r.district || "",
    r.segment || "",
    r.kyc_status || "",
    Number(r.debt_cents ?? 0) / 100,
    r.priority,
    r.status,
    r.attempts,
    r.last_disposition || "",
    r.last_attempt_at || ""
  ]);
  const fmt = String(req.query.format || "xlsx").toLowerCase();
  const slug = String(list.name).toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 40) || "kuota_cx";
  if (fmt === "csv") {
    const buf2 = buildCsvBuffer(headers, data);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${slug}.csv"`);
    return res.send(buf2);
  }
  const buf = buildXlsxBuffer(list.name, headers, data);
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${slug}.xlsx"`);
  res.send(buf);
});
callingRouter.get("/contacts", async (req, res) => {
  const listId = typeof req.query.list_id === "string" ? req.query.list_id.trim() : "";
  const status = typeof req.query.status === "string" ? req.query.status.trim().toUpperCase() : "";
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 80));
  const conds = [];
  const params = [];
  if (listId) {
    conds.push("list_id = ?");
    params.push(listId);
  }
  if (status) {
    conds.push("status = ?");
    params.push(status);
  }
  if (q) {
    const like = `%${q}%`;
    conds.push("(full_name ILIKE ? OR COALESCE(business_name, '') ILIKE ? OR phone_e164 ILIKE ? OR COALESCE(ruc, '') ILIKE ?)");
    params.push(like, like, like, like);
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  params.push(limit);
  const rows = await db.all(
    `SELECT * FROM cx_contacts ${where} ORDER BY priority DESC, updated_at DESC LIMIT ?`,
    ...params
  );
  const stats = await loadHistoricalOutcomeStats();
  const enriched = rows.map((r) => {
    const s = scoreLeadConversion(r, stats);
    return {
      ...r,
      conversion_prob_pct: s.conversion_prob_pct,
      conversion_tier: s.tier,
      routing_reasons: s.reasons,
      recommended_channel: s.recommended_channel
    };
  }).sort((a, b) => b.conversion_prob_pct - a.conversion_prob_pct);
  res.json({ data: enriched });
});
callingRouter.post("/contacts", async (req, res) => {
  const b = req.body ?? {};
  const listId = cleanStr(b.list_id, 60);
  const list = await db.get("SELECT id FROM cx_contact_lists WHERE id = ?", listId);
  if (!list) return fail(res, 404, "LIST_NOT_FOUND", "Base de contactos no encontrada.");
  const result = await upsertContactsBatch({
    listId,
    contacts: [
      {
        full_name: cleanStr(b.full_name, 120) || "Cliente Kuota",
        business_name: cleanStr(b.business_name, 120) || null,
        phone_raw: cleanStr(b.phone_raw || b.phone, 40),
        ruc: cleanStr(b.ruc, 20) || null,
        dni: cleanStr(b.dni, 20) || null,
        email: cleanStr(b.email, 120) || null,
        city: cleanStr(b.city, 60) || "Lima",
        district: cleanStr(b.district, 60) || null,
        segment: cleanStr(b.segment, 60) || "GENERAL",
        kyc_status: cleanStr(b.kyc_status, 40) || null,
        debt_cents: Math.max(0, Math.round(Number(b.debt_cents ?? 0))),
        priority: Number(b.priority) || 60
      }
    ],
    fileName: "manual-entry",
    format: "JSON",
    strategy: "UPSERT_PHONE",
    importedBy: actor(req)
  });
  if (result.rows_invalid > 0) return fail(res, 422, "PHONE_INVALID", "Tel\xE9fono inv\xE1lido. Usa formato peruano (9 d\xEDgitos o +51).");
  res.status(201).json(result);
});
callingRouter.delete("/contacts/:id", async (req, res) => {
  const row = await db.get("SELECT list_id FROM cx_contacts WHERE id = ?", req.params.id);
  if (!row) return fail(res, 404, "CONTACT_NOT_FOUND", "Contacto no encontrado.");
  await db.run("DELETE FROM cx_contacts WHERE id = ?", req.params.id);
  await refreshListCounters(row.list_id);
  res.json({ ok: true });
});
callingRouter.get("/dnc", async (_req, res) => {
  const rows = await db.all("SELECT * FROM cx_dnc_numbers ORDER BY created_at DESC LIMIT 500");
  res.json({ data: rows });
});
callingRouter.post("/dnc", async (req, res) => {
  const b = req.body ?? {};
  const norm = normalizePeruPhone(String(b.phone || b.phone_e164 || ""));
  if (!norm.valid) return fail(res, 422, "PHONE_INVALID", "Tel\xE9fono inv\xE1lido para registrar en DNC.");
  const ts = nowIso();
  const reason = cleanStr(b.reason, 200) || "Solicitud del cliente (Indecopi)";
  await db.run(
    `INSERT INTO cx_dnc_numbers (phone_e164, reason, source, added_by, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (phone_e164) DO UPDATE SET reason = excluded.reason, added_by = excluded.added_by`,
    norm.e164,
    reason,
    cleanStr(b.source, 40) || "MANUAL",
    actor(req),
    b.expires_at ? cleanStr(b.expires_at, 40) : null,
    ts
  );
  await db.run("UPDATE cx_contacts SET status = 'DNC', updated_at = ? WHERE phone_e164 = ?", ts, norm.e164);
  await audit({ actorType: "ADMIN", actorId: actor(req), action: "CX_DNC_ADDED", target: norm.e164, result: "OK", ip: clientIp(req) });
  broadcastCallingEvent("dnc_updated", { phone_e164: norm.e164, action: "ADD" });
  res.status(201).json({ phone_e164: norm.e164, reason, created_at: ts });
});
callingRouter.delete("/dnc/:phone", async (req, res) => {
  const norm = normalizePeruPhone(decodeURIComponent(req.params.phone));
  const target = norm.valid ? norm.e164 : decodeURIComponent(req.params.phone);
  await db.run("DELETE FROM cx_dnc_numbers WHERE phone_e164 = ?", target);
  await audit({ actorType: "ADMIN", actorId: actor(req), action: "CX_DNC_REMOVED", target, result: "OK", ip: clientIp(req) });
  broadcastCallingEvent("dnc_updated", { phone_e164: target, action: "REMOVE" });
  res.json({ ok: true });
});
callingRouter.get("/queues", async (_req, res) => {
  await ensureCallingBootstrap();
  res.json({ data: await db.all("SELECT * FROM cx_queues ORDER BY name ASC") });
});
callingRouter.post("/queues", async (req, res) => {
  const b = req.body ?? {};
  const name = cleanStr(b.name, 100);
  if (name.length < 2) return fail(res, 422, "QUEUE_NAME_REQUIRED", "Ingresa un nombre para la cola ACD.");
  const id = randomId("que", 8);
  const ts = nowIso();
  await db.run(
    `INSERT INTO cx_queues (id, name, skill_tag, sla_target_sec, timezone, allowed_days_json, window_start, window_end, wrap_up_sec, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    name,
    cleanStr(b.skill_tag, 40).toUpperCase() || "VENTAS_KUOTA",
    Math.min(300, Math.max(5, Number(b.sla_target_sec) || 20)),
    cleanStr(b.timezone, 40) || "America/Lima",
    JSON.stringify(Array.isArray(b.allowed_days) ? b.allowed_days : [1, 2, 3, 4, 5, 6]),
    cleanStr(b.window_start, 10) || "08:00",
    cleanStr(b.window_end, 10) || "20:00",
    Math.min(300, Math.max(5, Number(b.wrap_up_sec) || 30)),
    ts,
    ts
  );
  res.status(201).json(await db.get("SELECT * FROM cx_queues WHERE id = ?", id));
});
callingRouter.get("/scripts", async (_req, res) => {
  await ensureCallingBootstrap();
  res.json({ data: await db.all("SELECT * FROM cx_scripts ORDER BY updated_at DESC") });
});
callingRouter.post("/scripts", async (req, res) => {
  const b = req.body ?? {};
  const name = cleanStr(b.name, 120);
  const greeting = cleanStr(b.greeting, 500);
  const bodyMd = String(b.body_markdown || "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, 6e3);
  if (name.length < 2 || !greeting || !bodyMd) {
    return fail(res, 422, "SCRIPT_INVALID", "Completa nombre, saludo inicial y cuerpo del guion.");
  }
  const id = randomId("scr", 8);
  const ts = nowIso();
  await db.run(
    `INSERT INTO cx_scripts (id, name, category, greeting, body_markdown, objections_json, checklist_json, whatsapp_template, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    name,
    cleanStr(b.category, 40).toUpperCase() || "SALES",
    greeting,
    bodyMd,
    JSON.stringify(Array.isArray(b.objections) ? b.objections : []),
    JSON.stringify(Array.isArray(b.checklist) ? b.checklist : []),
    cleanStr(b.whatsapp_template, 1e3) || null,
    ts,
    ts
  );
  res.status(201).json(await db.get("SELECT * FROM cx_scripts WHERE id = ?", id));
});
callingRouter.get("/agents", async (_req, res) => {
  await ensureCallingBootstrap();
  const rows = await db.all("SELECT * FROM cx_agents ORDER BY role DESC, display_name ASC");
  res.json({ data: rows.map(({ pin_hash, ...rest }) => ({ ...rest, has_pin: Boolean(pin_hash) })) });
});
function hashAgentPin(agentId, pin) {
  return crypto6.scryptSync(pin, `${secrets.pinPepper}:cx:${agentId}`, 32).toString("hex");
}
function signAgentSession(agent) {
  const payload = Buffer.from(
    JSON.stringify({
      sub: agent.id,
      code: agent.agent_code,
      role: agent.role,
      can_export: Boolean(agent.can_export || agent.role !== "AGENT"),
      exp: Math.floor(Date.now() / 1e3) + 12 * 3600
    })
  ).toString("base64url");
  const sig = crypto6.createHmac("sha256", secrets.sessionSecret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}
function verifyAgentSession(req) {
  const raw = String(req.headers["x-agent-session"] || "").trim();
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = crypto6.createHmac("sha256", secrets.sessionSecret).update(payload).digest("base64url");
  if (!safeEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed || typeof parsed.exp !== "number" || parsed.exp * 1e3 <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}
callingRouter.post("/auth/agent-login", async (req, res) => {
  await ensureCallingBootstrap();
  const b = req.body ?? {};
  const code = cleanStr(b.agent_code, 30).toUpperCase();
  const pin = String(b.pin || "").trim();
  const agent = await db.get("SELECT * FROM cx_agents WHERE UPPER(agent_code) = ? OR id = ?", code, cleanStr(b.agent_id, 60));
  if (!agent) return fail(res, 404, "AGENT_NOT_FOUND", "Asesor no encontrado.");
  if (agent.pin_hash) {
    if (!/^\d{4,6}$/.test(pin) || !safeEqual(hashAgentPin(agent.id, pin), agent.pin_hash)) {
      return fail(res, 401, "INVALID_PIN", "PIN incorrecto para este asesor.");
    }
  }
  const token = signAgentSession(agent);
  res.json({
    agent: {
      id: agent.id,
      agent_code: agent.agent_code,
      display_name: agent.display_name,
      role: agent.role,
      sip_extension: agent.sip_extension,
      can_export: Boolean(agent.can_export || agent.role !== "AGENT"),
      has_pin: Boolean(agent.pin_hash)
    },
    session_token: token
  });
});
callingRouter.patch("/agents/:id/access", async (req, res) => {
  const agSess = verifyAgentSession(req);
  if (agSess && !["SUPERVISOR", "ADMIN"].includes(String(agSess.role || "").toUpperCase())) {
    return fail(res, 403, "SUPERVISOR_REQUIRED", "Solo un Supervisor o Administrador puede modificar roles y PINs.");
  }
  const agent = await db.get("SELECT * FROM cx_agents WHERE id = ?", req.params.id);
  if (!agent) return fail(res, 404, "AGENT_NOT_FOUND", "Agente no encontrado.");
  const b = req.body ?? {};
  let nextPinHash = agent.pin_hash ?? null;
  if (b.pin === "" || b.clear_pin === true) {
    nextPinHash = null;
  } else if (typeof b.pin === "string" && b.pin.trim()) {
    const cleanPin = b.pin.trim();
    if (!/^\d{4,6}$/.test(cleanPin)) return fail(res, 422, "INVALID_PIN_FORMAT", "El PIN debe tener entre 4 y 6 d\xEDgitos.");
    nextPinHash = hashAgentPin(agent.id, cleanPin);
  }
  const nextRole = ["AGENT", "SUPERVISOR", "ADMIN"].includes(String(b.role || "").toUpperCase()) ? String(b.role).toUpperCase() : agent.role;
  const nextCanExport = typeof b.can_export === "boolean" ? b.can_export ? 1 : 0 : nextRole !== "AGENT" ? 1 : Number(agent.can_export ?? 0);
  await db.run(
    "UPDATE cx_agents SET role = ?, pin_hash = ?, can_export = ?, updated_at = ? WHERE id = ?",
    nextRole,
    nextPinHash,
    nextCanExport,
    nowIso(),
    agent.id
  );
  const updated = await db.get("SELECT * FROM cx_agents WHERE id = ?", agent.id);
  const { pin_hash, ...safe } = updated;
  res.json({ ...safe, has_pin: Boolean(pin_hash) });
});
callingRouter.post("/agents", async (req, res) => {
  const b = req.body ?? {};
  const displayName = cleanStr(b.display_name, 80);
  const agentCode = cleanStr(b.agent_code, 30).toUpperCase() || `AGT-${Math.floor(100 + Math.random() * 899)}`;
  const sipExt = cleanStr(b.sip_extension, 16) || String(1e3 + Math.floor(Math.random() * 8999));
  const role = ["AGENT", "SUPERVISOR", "ADMIN"].includes(String(b.role || "").toUpperCase()) ? String(b.role).toUpperCase() : "AGENT";
  if (displayName.length < 2) return fail(res, 422, "AGENT_NAME_REQUIRED", "Ingresa el nombre del agente.");
  const id = randomId("agt", 8);
  const ts = nowIso();
  await db.run(
    `INSERT INTO cx_agents (id, agent_code, display_name, role, sip_extension, skills_json, queue_ids_json, status, last_state_change_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'AVAILABLE', ?, ?, ?)`,
    id,
    agentCode,
    displayName,
    role,
    sipExt,
    JSON.stringify(Array.isArray(b.skills) ? b.skills : ["VENTAS_KUOTA", "KYC_ACTIVATION"]),
    JSON.stringify(Array.isArray(b.queue_ids) ? b.queue_ids : ["que_kuota_ventas"]),
    ts,
    ts,
    ts
  );
  const agent = await db.get("SELECT * FROM cx_agents WHERE id = ?", id);
  broadcastCallingEvent("agent_status", { agent_id: id, status: agent.status });
  res.status(201).json(agent);
});
callingRouter.patch("/agents/:id/status", async (req, res) => {
  const status = String(req.body?.status || "").toUpperCase();
  if (!["OFFLINE", "AVAILABLE", "ON_CALL", "WRAP_UP", "BREAK", "AWAY"].includes(status)) {
    return fail(res, 422, "AGENT_STATUS_INVALID", "Estado de agente inv\xE1lido.");
  }
  const ts = nowIso();
  const r = await db.run(
    `UPDATE cx_agents
     SET status = ?, current_call_id = CASE WHEN ? IN ('AVAILABLE','OFFLINE','BREAK','AWAY') THEN NULL ELSE current_call_id END,
         last_state_change_at = ?, last_heartbeat_at = ?, updated_at = ?
     WHERE id = ?`,
    status,
    status,
    ts,
    ts,
    ts,
    req.params.id
  );
  if (!r.changes) return fail(res, 404, "AGENT_NOT_FOUND", "Agente no encontrado.");
  const updated = await db.get("SELECT * FROM cx_agents WHERE id = ?", req.params.id);
  broadcastCallingEvent("agent_status", { agent_id: updated.id, status: updated.status, current_call_id: updated.current_call_id });
  res.json(updated);
});
callingRouter.get("/agents/:id/webrtc-credentials", async (req, res) => {
  const agent = await db.get("SELECT * FROM cx_agents WHERE id = ?", req.params.id);
  if (!agent) return fail(res, 404, "AGENT_NOT_FOUND", "Agente no encontrado.");
  const cfg = getTelephonyConfig();
  const extClean = String(agent.sip_extension || "1001").replace(/\W/g, "");
  const envPass = process.env[`ASTERISK_EXT_${extClean}_PASSWORD`] || process.env.ASTERISK_WEBRTC_EXT_PASSWORD || "";
  const sipPassword = envPass || (!config.isProd ? `kuota_ext_${extClean}_cambia` : null);
  const livekitToken = cfg.livekit.configured ? signLiveKitJwt({
    apiKey: cfg.livekit.apiKey,
    apiSecret: cfg.livekit.apiSecret,
    identity: `agent-${agent.sip_extension}`,
    name: agent.display_name,
    roomName: `agent-desk-${agent.sip_extension}`,
    ttlSec: 3600
  }) : null;
  res.json({
    agent_id: agent.id,
    display_name: agent.display_name,
    sip_extension: agent.sip_extension,
    sip_domain: cfg.asterisk.sipDomain,
    sip_uri: `sip:${agent.sip_extension}@${cfg.asterisk.sipDomain}`,
    sip_password: sipPassword,
    ws_url: cfg.asterisk.wsUrl || null,
    wss_url: cfg.asterisk.wssUrl || null,
    livekit_ws_url: cfg.livekit.configured ? cfg.livekit.wsUrl : null,
    livekit_token: livekitToken,
    livekit_sip_ready: Boolean(cfg.livekit.configured && cfg.livekit.sipTrunkId),
    provider: cfg.activeProvider
  });
});
callingRouter.get("/telephony/livekit/trunks", async (_req, res) => {
  try {
    res.json(await listLiveKitOutboundTrunks());
  } catch (e) {
    return fail(res, e?.status || 502, e?.code || "LIVEKIT_TRUNK_ERROR", e?.message || "Error listando troncales LiveKit.");
  }
});
callingRouter.post("/telephony/livekit/trunks", async (req, res) => {
  const b = req.body ?? {};
  const name = cleanStr(b.name, 80) || "Kuota Zadarma SIP Trunk";
  const address = cleanStr(b.address, 120);
  const authUsername = cleanStr(b.auth_username, 80);
  const authPassword = String(b.auth_password || "").trim();
  const numbers = Array.isArray(b.numbers) ? b.numbers.map((n) => cleanStr(n, 30)).filter(Boolean) : [];
  if (!address || !authUsername || !authPassword || numbers.length === 0) {
    return fail(res, 422, "INVALID_TRUNK_PARAMS", "Requiere address, auth_username, auth_password y numbers[].");
  }
  try {
    const out = await createLiveKitOutboundTrunk({
      name,
      address,
      numbers,
      authUsername,
      authPassword,
      transport: b.transport
    });
    res.status(201).json(out);
  } catch (e) {
    return fail(res, e?.status || 502, e?.code || "LIVEKIT_TRUNK_CREATE_ERROR", e?.message || "No se pudo crear troncal SIP en LiveKit.");
  }
});
callingRouter.get("/telephony/livekit/inbound", async (_req, res) => {
  try {
    const [trunks, rules] = await Promise.all([listLiveKitInboundTrunks(), listLiveKitDispatchRules()]);
    res.json({ inbound_trunks: trunks.items || [], dispatch_rules: rules.items || [] });
  } catch (e) {
    return fail(res, e?.status || 502, e?.code || "LIVEKIT_INBOUND_ERROR", e?.message || "Error consultando inbound LiveKit.");
  }
});
callingRouter.post("/telephony/livekit/inbound", async (req, res) => {
  const b = req.body ?? {};
  const defaultCaller = (process.env.KUOTA_CX_CALLER_ID || "").trim();
  const numbers = Array.isArray(b.numbers) && b.numbers.length ? b.numbers.map((n) => cleanStr(n, 30)).filter(Boolean) : (defaultCaller ? [defaultCaller] : []);
  if (!numbers.length) {
    return fail(res, 422, "NUMBERS_REQUIRED", "Especifica al menos un número DID o configura KUOTA_CX_CALLER_ID.");
  }
  try {
    const trunk = await createLiveKitInboundTrunk({
      name: cleanStr(b.name, 80) || "Kuota Zadarma Inbound",
      numbers,
      allowedAddresses: Array.isArray(b.allowed_addresses) ? b.allowed_addresses : void 0
    });
    const rule = await createLiveKitDispatchRule({
      name: cleanStr(b.rule_name, 80) || "Kuota Inbound Individual Rooms",
      trunkIds: trunk.sip_trunk_id ? [trunk.sip_trunk_id] : [],
      roomPrefix: cleanStr(b.room_prefix, 30) || "inbound-"
    });
    res.status(201).json({ inbound_trunk: trunk, dispatch_rule: rule });
  } catch (e) {
    return fail(res, e?.status || 502, e?.code || "LIVEKIT_INBOUND_CREATE_ERROR", e?.message || "No se pudo crear inbound LiveKit.");
  }
});
callingRouter.get("/campaigns", async (_req, res) => {
  await ensureCallingBootstrap();
  const wb = await getWallboardMetrics();
  res.json({ data: wb.campaigns });
});
callingRouter.post("/campaigns", async (req, res) => {
  await ensureCallingBootstrap();
  const b = req.body ?? {};
  const name = cleanStr(b.name, 120);
  const listId = cleanStr(b.list_id, 60);
  const queueId = cleanStr(b.queue_id, 60) || "que_kuota_ventas";
  if (name.length < 2) return fail(res, 422, "CAMPAIGN_NAME_REQUIRED", "Ingresa un nombre para la campa\xF1a.");
  const list = await db.get("SELECT id FROM cx_contact_lists WHERE id = ?", listId);
  if (!list) return fail(res, 404, "LIST_NOT_FOUND", "Selecciona una base de contactos v\xE1lida.");
  const useCase = ["SALES_ACQUISITION", "KYC_ACTIVATION", "PROVIDER_OUTREACH", "COLLECTIONS", "RETENTION"].includes(
    String(b.use_case || "").toUpperCase()
  ) ? String(b.use_case).toUpperCase() : "SALES_ACQUISITION";
  const dialingMode = ["PREVIEW", "PROGRESSIVE", "POWER", "PREDICTIVE"].includes(String(b.dialing_mode || "").toUpperCase()) ? String(b.dialing_mode).toUpperCase() : "PREDICTIVE";
  const id = randomId("cmp", 8);
  const ts = nowIso();
  await db.run(
    `INSERT INTO cx_campaigns (
       id, name, description, use_case, dialing_mode, status, list_id, queue_id, script_id,
       caller_id, trunk_name, max_attempts, retry_delay_min, pacing_ratio, target_abandon_pct,
       amd_enabled, recording_enabled, respect_calling_hours, auto_whatsapp_on_no_answer, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    name,
    cleanStr(b.description, 300) || null,
    useCase,
    dialingMode,
    listId,
    queueId,
    b.script_id ? cleanStr(b.script_id, 60) : "scr_ventas_kyc",
    cleanStr(b.caller_id, 30) || process.env.KUOTA_CX_CALLER_ID || "+5117000000",
    cleanStr(b.trunk_name, 60) || getTelephonyConfig().asterisk.defaultTrunk,
    Math.min(15, Math.max(1, Number(b.max_attempts) || 5)),
    Math.min(1440, Math.max(5, Number(b.retry_delay_min) || 60)),
    Math.min(5, Math.max(1, Number(b.pacing_ratio) || 1.8)),
    Math.min(10, Math.max(0.5, Number(b.target_abandon_pct) || 3)),
    b.amd_enabled === false ? 0 : 1,
    b.recording_enabled === false ? 0 : 1,
    b.respect_calling_hours === false ? 0 : 1,
    b.auto_whatsapp_on_no_answer === true ? 1 : 0,
    ts,
    ts
  );
  await audit({ actorType: "ADMIN", actorId: actor(req), action: "CX_CAMPAIGN_CREATED", target: id, result: "OK", ip: clientIp(req) });
  const created = await db.get("SELECT * FROM cx_campaigns WHERE id = ?", id);
  broadcastCallingEvent("campaign_updated", { campaign: created });
  res.status(201).json(created);
});
callingRouter.post("/campaigns/:id/start", async (req, res) => {
  const ts = nowIso();
  const r = await db.run(
    "UPDATE cx_campaigns SET status = 'RUNNING', started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?",
    ts,
    ts,
    req.params.id
  );
  if (!r.changes) return fail(res, 404, "CAMPAIGN_NOT_FOUND", "Campa\xF1a no encontrada.");
  const updated = await db.get("SELECT * FROM cx_campaigns WHERE id = ?", req.params.id);
  await audit({ actorType: "ADMIN", actorId: actor(req), action: "CX_CAMPAIGN_STARTED", target: req.params.id, result: "OK", ip: clientIp(req) });
  broadcastCallingEvent("campaign_updated", { campaign: updated });
  const tick = updated.dialing_mode !== "PREVIEW" ? await runCampaignDialerTick(updated.id, { actor: actor(req), bypassCallingHours: req.body?.bypass_calling_hours === true }) : null;
  res.json({ campaign: updated, initial_tick: tick });
});
callingRouter.post("/campaigns/:id/pause", async (req, res) => {
  const ts = nowIso();
  const r = await db.run("UPDATE cx_campaigns SET status = 'PAUSED', paused_at = ?, updated_at = ? WHERE id = ?", ts, ts, req.params.id);
  if (!r.changes) return fail(res, 404, "CAMPAIGN_NOT_FOUND", "Campa\xF1a no encontrada.");
  const updated = await db.get("SELECT * FROM cx_campaigns WHERE id = ?", req.params.id);
  await audit({ actorType: "ADMIN", actorId: actor(req), action: "CX_CAMPAIGN_PAUSED", target: req.params.id, result: "OK", ip: clientIp(req) });
  broadcastCallingEvent("campaign_updated", { campaign: updated });
  res.json(updated);
});
callingRouter.get("/campaigns/:id/pacing", async (req, res) => {
  try {
    res.json(await evaluateCampaignPacing(req.params.id));
  } catch (e) {
    return fail(res, e?.status || 404, e?.code || "CAMPAIGN_NOT_FOUND", e?.message || "Campa\xF1a no encontrada.");
  }
});
callingRouter.post("/campaigns/:id/tick", async (req, res) => {
  try {
    const out = await runCampaignDialerTick(req.params.id, {
      actor: actor(req),
      bypassCallingHours: req.body?.bypass_calling_hours === true
    });
    res.json(out);
  } catch (e) {
    return fail(res, e?.status || 400, e?.code || "TICK_ERROR", e?.message || "Error ejecutando ciclo del marcador.");
  }
});
callingRouter.post("/calls/next", async (req, res) => {
  const b = req.body ?? {};
  try {
    const out = await pullNextContactForAgent({
      campaignId: cleanStr(b.campaign_id, 60),
      agentId: cleanStr(b.agent_id, 60),
      autoDial: b.auto_dial === true,
      mediaMode: b.media_mode === "BROWSER_WEBRTC" ? "BROWSER_WEBRTC" : "SERVER_GATEWAY",
      bypassCallingHours: b.bypass_calling_hours === true,
      actor: actor(req)
    });
    res.json(out);
  } catch (e) {
    return fail(res, e?.status || 400, e?.code || "PULL_NEXT_ERROR", e?.message || "No se pudo obtener el siguiente contacto.");
  }
});
callingRouter.post("/calls/dial", async (req, res) => {
  const b = req.body ?? {};
  let toNumber = "";
  if (b.to_number) {
    const rawNum = String(b.to_number).trim();
    if (/^(4444|00000|\*43|10\d\d)$/.test(rawNum)) {
      toNumber = rawNum;
    } else {
      const norm = normalizePeruPhone(rawNum);
      if (!norm.valid) return fail(res, 422, "PHONE_INVALID", "N\xFAmero telef\xF3nico inv\xE1lido.");
      toNumber = norm.e164;
    }
  }
  try {
    const out = await dialContact({
      contactId: b.contact_id ? cleanStr(b.contact_id, 60) : null,
      toNumber,
      campaignId: b.campaign_id ? cleanStr(b.campaign_id, 60) : null,
      agentId: b.agent_id ? cleanStr(b.agent_id, 60) : null,
      queueId: b.queue_id ? cleanStr(b.queue_id, 60) : null,
      dialingMode: b.dialing_mode,
      mediaMode: b.media_mode === "BROWSER_WEBRTC" ? "BROWSER_WEBRTC" : "SERVER_GATEWAY",
      bypassCallingHours: b.bypass_calling_hours === true,
      actor: actor(req)
    });
    let renderedScript = null;
    if (out.call?.campaign_id) {
      const camp = await db.get("SELECT script_id FROM cx_campaigns WHERE id = ?", out.call.campaign_id);
      if (camp?.script_id) {
        const scr = await db.get("SELECT * FROM cx_scripts WHERE id = ?", camp.script_id);
        const agt = out.call.agent_id ? await db.get("SELECT display_name FROM cx_agents WHERE id = ?", out.call.agent_id) : null;
        if (scr) {
          renderedScript = {
            ...scr,
            greeting_rendered: renderDynamicScript(scr.greeting, { contact: out.contact, agentName: agt?.display_name }),
            body_rendered: renderDynamicScript(scr.body_markdown, { contact: out.contact, agentName: agt?.display_name }),
            whatsapp_rendered: renderDynamicScript(scr.whatsapp_template || "", { contact: out.contact, agentName: agt?.display_name }),
            objections: JSON.parse(scr.objections_json || "[]"),
            checklist: JSON.parse(scr.checklist_json || "[]")
          };
        }
      }
    }
    res.status(out.blocked ? 200 : 201).json({ ...out, script: renderedScript });
  } catch (e) {
    return fail(res, e?.status || 400, e?.code || "DIAL_ERROR", e?.message || "Error al originar llamada.");
  }
});
callingRouter.post("/calls/:id/action", async (req, res) => {
  const b = req.body ?? {};
  const action = String(b.action || "").toUpperCase();
  const valid = [
    "ANSWER",
    "AMD_HUMAN",
    "AMD_MACHINE",
    "HOLD",
    "RESUME",
    "MUTE",
    "UNMUTE",
    "DTMF",
    "TRANSFER",
    "HANGUP",
    "NO_ANSWER",
    "BUSY",
    "ABANDON",
    "MONITOR",
    "WHISPER",
    "BARGE"
  ];
  if (!valid.includes(action)) return fail(res, 422, "INVALID_CALL_ACTION", `Acci\xF3n inv\xE1lida. Usa: ${valid.join(", ")}.`);
  try {
    const updated = await performCallAction({
      callId: req.params.id,
      action,
      digit: b.digit ? cleanStr(b.digit, 4) : void 0,
      target: b.target ? cleanStr(b.target, 80) : void 0,
      agentId: b.agent_id ? cleanStr(b.agent_id, 60) : void 0,
      actor: actor(req)
    });
    res.json(updated);
  } catch (e) {
    return fail(res, e?.status || 400, e?.code || "CALL_ACTION_ERROR", e?.message || "Error ejecutando acci\xF3n en llamada.");
  }
});
callingRouter.post("/calls/:id/disposition", async (req, res) => {
  const b = req.body ?? {};
  const code = cleanStr(b.disposition_code, 40);
  if (!code) return fail(res, 422, "DISPOSITION_REQUIRED", "Selecciona un c\xF3digo de tipificaci\xF3n.");
  try {
    const updated = await completeCallDisposition({
      callId: req.params.id,
      dispositionCode: code,
      notes: typeof b.notes === "string" ? b.notes : void 0,
      callbackAt: typeof b.callback_at === "string" && b.callback_at.trim() ? b.callback_at.trim() : null,
      addToDnc: b.add_to_dnc === true,
      actor: actor(req)
    });
    res.json(updated);
  } catch (e) {
    return fail(res, e?.status || 400, e?.code || "DISPOSITION_ERROR", e?.message || "Error guardando tipificaci\xF3n.");
  }
});
callingRouter.post("/calls/:id/answer-inbound", async (req, res) => {
  const agentId = cleanStr(req.body?.agent_id, 60);
  if (!agentId) return fail(res, 422, "AGENT_ID_REQUIRED", "Selecciona un asesor para contestar.");
  try {
    const out = await answerInboundCall({ callId: req.params.id, agentId, actor: actor(req) });
    res.json(out);
  } catch (e) {
    return fail(res, e?.status || 400, e?.code || "ANSWER_INBOUND_ERROR", e?.message || "No se pudo contestar la llamada entrante.");
  }
});
callingRouter.post("/calls/:id/supervise", async (req, res) => {
  const b = req.body ?? {};
  const mode = ["MONITOR", "WHISPER", "BARGE"].includes(String(b.mode || "").toUpperCase()) ? String(b.mode).toUpperCase() : "MONITOR";
  const supId = cleanStr(b.supervisor_agent_id || b.agent_id, 60);
  if (!supId) return fail(res, 422, "SUPERVISOR_ID_REQUIRED", "Falta supervisor_agent_id.");
  try {
    const out = await createSupervisorRoomToken({ callId: req.params.id, supervisorAgentId: supId, mode, actor: actor(req) });
    res.json(out);
  } catch (e) {
    return fail(res, e?.status || 403, e?.code || "SUPERVISE_ERROR", e?.message || "No se pudo iniciar supervisi\xF3n en vivo.");
  }
});
callingRouter.post("/calls/:id/transcribe", async (req, res) => {
  const b = req.body ?? {};
  let audioBase64 = typeof b.audio_base64 === "string" ? b.audio_base64 : void 0;
  let mimeType = typeof b.mime_type === "string" ? b.mime_type : void 0;
  if (!audioBase64 && !b.transcript_text) {
    const stored = await readStoredRecording(req.params.id);
    if (stored) {
      audioBase64 = stored.data.toString("base64");
      mimeType = stored.mime;
    }
  }
  try {
    const out = await runCallIntelligence({
      callId: req.params.id,
      audioBase64,
      mimeType,
      transcriptText: typeof b.transcript_text === "string" ? b.transcript_text : void 0,
      segments: Array.isArray(b.segments) ? b.segments : void 0,
      actor: actor(req)
    });
    res.json(out);
  } catch (e) {
    return fail(res, e?.status || 400, e?.code || "TRANSCRIBE_ERROR", e?.message || "Error analizando transcripci\xF3n.");
  }
});
callingRouter.post("/calls/:id/whatsapp", async (req, res) => {
  const call = await db.get("SELECT * FROM cx_calls WHERE id = ?", req.params.id);
  if (!call) return fail(res, 404, "CALL_NOT_FOUND", "Llamada no encontrada.");
  const message = cleanStr(req.body?.message, 1500);
  if (message.length < 3) return fail(res, 422, "MESSAGE_REQUIRED", "Escribe el mensaje de WhatsApp.");
  const contact = call.contact_id ? await db.get("SELECT kuota_merchant_id FROM cx_contacts WHERE id = ?", call.contact_id) : null;
  const result = await sendCallWhatsApp({
    callId: call.id,
    toPhone: call.to_number,
    message,
    merchantId: contact?.kuota_merchant_id ?? null,
    actor: actor(req)
  });
  await audit({ actorType: "ADMIN", actorId: actor(req), action: "CX_CALL_WHATSAPP_SENT", target: call.id, result: result.ok ? "OK" : "FAILED", ip: clientIp(req) });
  res.json(result);
});
callingRouter.post("/calls/:id/payment-link", async (req, res) => {
  const call = await db.get("SELECT * FROM cx_calls WHERE id = ?", req.params.id);
  if (!call) return fail(res, 404, "CALL_NOT_FOUND", "Llamada no encontrada.");
  const contact = call.contact_id ? await db.get("SELECT * FROM cx_contacts WHERE id = ?", call.contact_id) : null;
  const b = req.body ?? {};
  const amountCents = Math.round(Number(b.amount_cents ?? contact?.debt_cents ?? 0));
  const out = await issueCallPaymentOrActivationLink({
    callId: call.id,
    contactName: contact?.full_name || "Cliente Kuota",
    toPhone: call.to_number,
    merchantId: b.merchant_id || contact?.kuota_merchant_id || null,
    amountCents,
    concept: cleanStr(b.concept, 120) || void 0,
    origin: requestOrigin(req),
    sendViaWhatsapp: b.send_whatsapp !== false,
    actor: actor(req)
  });
  await audit({ actorType: "ADMIN", actorId: actor(req), action: "CX_CALL_LINK_ISSUED", target: call.id, result: "OK", ip: clientIp(req) });
  res.status(201).json(out);
});
callingRouter.get("/calls", async (req, res) => {
  const campaignId = typeof req.query.campaign_id === "string" ? req.query.campaign_id.trim() : "";
  const status = typeof req.query.status === "string" ? req.query.status.trim().toUpperCase() : "";
  const agentId = typeof req.query.agent_id === "string" ? req.query.agent_id.trim() : "";
  const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
  const hasRecording = req.query.has_recording === "1" || req.query.has_recording === "true";
  const days = Number(req.query.days || 0);
  const limit = Math.min(250, Math.max(1, Number(req.query.limit) || 100));
  const conds = [];
  const params = [];
  if (campaignId) {
    conds.push("c.campaign_id = ?");
    params.push(campaignId);
  }
  if (status) {
    conds.push("(c.status = ? OR c.disposition_code = ?)");
    params.push(status, status);
  }
  if (agentId) {
    conds.push("c.agent_id = ?");
    params.push(agentId);
  }
  if (hasRecording) {
    conds.push("c.recording_url IS NOT NULL AND c.recording_url <> ''");
  }
  if (Number.isFinite(days) && days > 0) {
    conds.push("c.created_at >= ?");
    params.push(new Date(Date.now() - days * 864e5).toISOString());
  }
  if (q) {
    const like = `%${q}%`;
    conds.push("(LOWER(COALESCE(ct.full_name, '')) LIKE ? OR LOWER(COALESCE(c.to_number, '')) LIKE ? OR LOWER(COALESCE(ct.ruc, '')) LIKE ? OR LOWER(COALESCE(c.disposition_notes, '')) LIKE ?)");
    params.push(like, like, like, like);
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  params.push(limit);
  const rows = await db.all(
    `SELECT c.*, ct.full_name AS contact_name, ct.business_name, ct.ruc, ct.segment,
            a.display_name AS agent_name, cp.name AS campaign_name
     FROM cx_calls c
     LEFT JOIN cx_contacts ct ON ct.id = c.contact_id
     LEFT JOIN cx_agents a ON a.id = c.agent_id
     LEFT JOIN cx_campaigns cp ON cp.id = c.campaign_id
     ${where}
     ORDER BY c.created_at DESC
     LIMIT ?`,
    ...params
  );
  res.json({ data: rows });
});
callingRouter.get("/calls/:id", async (req, res) => {
  const call = await db.get("SELECT * FROM cx_calls WHERE id = ?", req.params.id);
  if (!call) return fail(res, 404, "CALL_NOT_FOUND", "Llamada no encontrada.");
  const [contact, events] = await Promise.all([
    call.contact_id ? db.get("SELECT * FROM cx_contacts WHERE id = ?", call.contact_id) : Promise.resolve(null),
    db.all("SELECT * FROM cx_call_events WHERE call_id = ? ORDER BY created_at ASC", call.id)
  ]);
  res.json({ call, contact, events });
});
var __routesDir = path4.dirname(fileURLToPath2(import.meta.url));
var LOCAL_RECORDINGS_DIR = process.env.KUOTA_CX_RECORDINGS_DIR ? path4.resolve(process.env.KUOTA_CX_RECORDINGS_DIR) : path4.resolve(__routesDir, "../../../calling/.local-recordings");
var hasVercelBlob = () => Boolean((process.env.BLOB_READ_WRITE_TOKEN || "").trim());
async function saveStoredRecording(callId, ext, mime, buf) {
  if (hasVercelBlob()) {
    const modName = "@vercel/blob";
    const blobMod = await import(modName);
    await blobMod.put(`recordings/${callId}.${ext}`, buf, {
      access: "private",
      allowOverwrite: true,
      contentType: mime
    });
    return;
  }
  fs3.mkdirSync(LOCAL_RECORDINGS_DIR, { recursive: true });
  const filePath = path4.join(LOCAL_RECORDINGS_DIR, `${callId}.${ext}`);
  fs3.writeFileSync(filePath, buf);
}
async function readStoredRecording(callId) {
  if (!/^[a-zA-Z0-9_-]{4,60}$/.test(callId)) return null;
  if (hasVercelBlob()) {
    const modName = "@vercel/blob";
    const blobMod = await import(modName);
    for (const [ext, mime] of [["webm", "audio/webm"], ["ogg", "audio/ogg"], ["wav", "audio/wav"]]) {
      try {
        const res = await blobMod.get(`recordings/${callId}.${ext}`, { access: "private" });
        if (res && res.statusCode === 200 && res.stream) {
          const ab = await new Response(res.stream).arrayBuffer();
          return { data: Buffer.from(ab), mime };
        }
      } catch {
      }
    }
    return null;
  }
  for (const [ext, mime] of [["webm", "audio/webm"], ["ogg", "audio/ogg"], ["wav", "audio/wav"]]) {
    const fp = path4.join(LOCAL_RECORDINGS_DIR, `${callId}.${ext}`);
    if (fs3.existsSync(fp)) return { data: fs3.readFileSync(fp), mime };
  }
  return null;
}
callingRouter.post("/calls/:id/recording", async (req, res) => {
  const callId = String(req.params.id || "").trim();
  if (!/^[a-zA-Z0-9_-]{4,60}$/.test(callId)) return fail(res, 422, "INVALID_CALL_ID", "ID de llamada inv\xE1lido.");
  const call = await db.get("SELECT id FROM cx_calls WHERE id = ?", callId);
  if (!call) return fail(res, 404, "CALL_NOT_FOUND", "Llamada no encontrada.");
  const b = req.body ?? {};
  const rawB64 = String(b.audio_base64 || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!rawB64) return fail(res, 422, "AUDIO_REQUIRED", "Falta audio_base64.");
  const buf = Buffer.from(rawB64, "base64");
  if (buf.length < 100 || buf.length > 4 * 1024 * 1024) {
    return fail(res, 413, "AUDIO_TOO_LARGE", "El audio debe pesar entre 100 bytes y 4 MB.");
  }
  const mime = String(b.mime_type || "audio/webm").toLowerCase();
  const ext = mime.includes("wav") ? "wav" : mime.includes("ogg") ? "ogg" : "webm";
  await saveStoredRecording(callId, ext, mime, buf);
  const recUrl = `/api/v1/calling/calls/${encodeURIComponent(callId)}/recording`;
  await db.run("UPDATE cx_calls SET recording_url = ?, updated_at = ? WHERE id = ?", recUrl, nowIso(), callId);
  if (b.auto_analyze !== false) {
    runBg(runCallIntelligence({ callId, audioBase64: rawB64, mimeType: mime, actor: actor(req) }));
  }
  res.status(201).json({
    ok: true,
    call_id: callId,
    recording_url: recUrl,
    bytes: buf.length,
    mime_type: mime,
    storage: hasVercelBlob() ? "VERCEL_BLOB_PRIVATE" : "LOCAL_VOLUME",
    auto_qa_queued: b.auto_analyze !== false
  });
});
callingRouter.get("/calls/:id/recording", async (req, res) => {
  const callId = String(req.params.id || "").trim();
  if (!/^[a-zA-Z0-9_-]{4,60}$/.test(callId)) return fail(res, 422, "INVALID_CALL_ID", "ID inv\xE1lido.");
  const stored = await readStoredRecording(callId);
  if (stored) {
    res.setHeader("Content-Type", stored.mime);
    res.setHeader("Content-Length", String(stored.data.length));
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, no-store");
    return res.send(stored.data);
  }
  return fail(res, 404, "RECORDING_NOT_FOUND", "A\xFAn no hay audio grabado para esta llamada.");
});
callingRouter.get("/calls/:id/recording-meta", async (req, res) => {
  const call = await db.get("SELECT id, talk_sec, status, telephony_provider, recording_url, created_at FROM cx_calls WHERE id = ?", req.params.id);
  if (!call) return fail(res, 404, "CALL_NOT_FOUND", "Llamada no encontrada.");
  res.json({
    call_id: call.id,
    duration_sec: call.talk_sec,
    provider: call.telephony_provider,
    storage: getTelephonyConfig().minio.configured ? "MINIO_S3" : "SIMULATOR_METADATA",
    note: getTelephonyConfig().minio.configured ? "Grabaci\xF3n WAV/Opus almacenada en MinIO S3." : "Grabaci\xF3n registrada en modo Simulador. Conecta Asterisk MixMonitor + MinIO (calling/docker-compose.yml) para audio WAV/Opus real."
  });
});
callingRouter.get("/routing/recommendations", async (req, res) => {
  await ensureCallingBootstrap();
  const listId = typeof req.query.list_id === "string" && req.query.list_id.trim() ? req.query.list_id.trim() : void 0;
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 15));
  const recommendations = await getPredictiveRoutingBoard({ listId, limit });
  res.json({ data: recommendations, generated_at: nowIso() });
});
callingRouter.post("/routing/assign-and-dial", async (req, res) => {
  const b = req.body ?? {};
  const contactId = cleanStr(b.contact_id, 60);
  if (!contactId) return fail(res, 422, "CONTACT_ID_REQUIRED", "Falta contact_id.");
  const board = await getPredictiveRoutingBoard({ limit: 50 });
  const match = board.find((m) => m.contact_id === contactId);
  const agentId = b.agent_id ? cleanStr(b.agent_id, 60) : match?.recommended_agent_id ?? null;
  try {
    const out = await dialContact({
      contactId,
      campaignId: b.campaign_id ? cleanStr(b.campaign_id, 60) : null,
      agentId,
      dialingMode: "PREDICTIVE",
      mediaMode: b.media_mode === "BROWSER_WEBRTC" ? "BROWSER_WEBRTC" : "SERVER_GATEWAY",
      bypassCallingHours: b.bypass_calling_hours === true,
      actor: actor(req)
    });
    res.status(out.blocked ? 200 : 201).json({ ...out, routing: match ?? null });
  } catch (e) {
    return fail(res, e?.status || 400, e?.code || "ROUTING_DIAL_ERROR", e?.message || "No se pudo asignar y marcar el lead.");
  }
});
callingRouter.get("/analytics/wallboard", async (_req, res) => {
  await ensureCallingBootstrap();
  res.json(await getWallboardMetrics());
});

// backend/src/vercelCallingApp.ts
var cachedAppPromise = null;
function getVercelCallingApp() {
  if (!cachedAppPromise) {
    cachedAppPromise = (async () => {
      if (!process.env.DATABASE_URL && process.env.POSTGRES_URL) {
        process.env.DATABASE_URL = process.env.POSTGRES_URL;
      }
      if (process.env.DATABASE_URL_UNPOOLED && /-pooler\./i.test(process.env.DATABASE_URL || "")) {
        process.env.DATABASE_URL = process.env.DATABASE_URL_UNPOOLED;
      }
      process.env.KUOTA_AUTO_MIGRATE = "1";
      await initDatabase();
      const app = express();
      app.disable("x-powered-by");
      app.set("trust proxy", 1);
      const verifyRawBody = (req, _res, buf) => {
        req.rawBody = Buffer.from(buf);
      };
      const strictJson = express.json({
        limit: "128kb",
        type: ["application/json", "application/webhook+json"],
        verify: verifyRawBody
      });
      const bigJson = express.json({
        limit: "6mb",
        type: ["application/json", "application/webhook+json"],
        verify: verifyRawBody
      });
      app.use((req, res, next) => {
        if (req.path.includes("/import") || req.path.endsWith("/recording") || req.path.endsWith("/transcribe")) {
          return bigJson(req, res, next);
        }
        return strictJson(req, res, next);
      });
      app.get("/api/v1/health", (_req, res) => {
        res.json({
          status: "ok",
          runtime: "vercel-fluid",
          db: "neon-postgres",
          blob: Boolean(process.env.BLOB_READ_WRITE_TOKEN)
        });
      });
      // CX-01: Autenticación obligatoria de operador/admin (nunca inyectar secrets.adminToken automáticamente).
      app.use("/api/v1/calling", callingRouter);
      app.use((err, _req, res, _next) => {
        console.error("[kuota-cx-vercel]", err?.message || err);
        const status = err?.status || 500;
        const hideDetail = status >= 500 && (process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL));
        res.status(status).json({
          error: {
            code: err?.code || "INTERNAL_ERROR",
            message: hideDetail ? "Error interno en Kuota CX." : (err?.message || "Error interno en Kuota CX.")
          }
        });
      });
      return app;
    })().catch((err) => {
      cachedAppPromise = null;
      throw err;
    });
  }
  return cachedAppPromise;
}
export {
  getVercelCallingApp
};
