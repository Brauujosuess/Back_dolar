require("dotenv").config(); // npm install dotenv
const express = require("express");
const https = require("https");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const webpush = require("web-push"); // npm install web-push

const app = express();
app.use(cors());
app.use(express.json());

// --- CONFIGURACIÓN ---
const BANXICO_TOKEN = process.env.BANXICO_TOKEN;
if (!BANXICO_TOKEN) {
    console.log("⚠️  Falta BANXICO_TOKEN en el archivo .env");
}

const SERIE_ID = "SF43718"; // Dólar FIX
const FECHA_INICIO = "1993-01-04";
const fechaFin = () => new Date().toISOString().slice(0, 10);

const SERIES = {
    dolar: "SF43718",
    tiie28: "SF43783",
    cetes28: "SF43936",
    inpc: "SP1",
    reservas: "SF110168"
};

// --- CACHÉ (6 horas) ---
const CACHE_MS = 6 * 60 * 60 * 1000;
const cache = {};

function obtenerSerie(id, forzar = false) {
    return new Promise((resolve) => {
        const guardado = cache[id];
        if (!forzar && guardado && Date.now() - guardado.hora < CACHE_MS) {
            return resolve(guardado.datos);
        }

        if (!BANXICO_TOKEN) {
            console.log("No se puede consultar Banxico: falta BANXICO_TOKEN");
            return resolve(null);
        }

        const url = `https://www.banxico.org.mx/SieAPIRest/service/v1/series/${id}/datos/${FECHA_INICIO}/${fechaFin()}`;
        const options = {
            headers: {
                "Bmx-Token": BANXICO_TOKEN,
                "Accept": "application/json"
            }
        };

        https.get(url, options, (res) => {
            let data = "";
            res.on("data", chunk => data += chunk);
            res.on("end", () => {
                try {
                    const json = JSON.parse(data);
                    const datos = json.bmx.series[0].datos;
                    cache[id] = { hora: Date.now(), datos };
                    resolve(datos);
                } catch (e) {
                    console.log(`Error parseando Banxico (${id}):`, e.message);
                    resolve(null);
                }
            });
        }).on("error", (err) => {
            console.log(`Error de conexión (${id}):`, err.message);
            resolve(null);
        });
    });
}

function obtenerDatosBanxico(callback) {
    obtenerSerie(SERIE_ID).then(callback);
}

function formatearFecha(fecha) {
    const [dia, mes, anio] = fecha.split("/");
    return `${anio}-${mes}-${dia}`;
}

function parsearValor(dato) {
    if (dato === "N/E") return null;
    const valor = parseFloat(String(dato).replace(/,/g, ""));
    return isNaN(valor) ? null : valor;
}

function procesarDatos(serie) {
    let diario = [];
    let anual = {};

    serie.forEach(item => {
        const valor = parsearValor(item.dato);
        if (valor === null) return;

        const anio = item.fecha.split("/")[2];

        diario.push({
            fecha: formatearFecha(item.fecha),
            valor: valor
        });

        if (!anual[anio]) anual[anio] = { suma: 0, count: 0 };
        anual[anio].suma += valor;
        anual[anio].count++;
    });

    let anualFinal = Object.keys(anual).map(year => ({
        anio: year,
        promedio: anual[year].suma / anual[year].count
    }));

    return { diario, anualFinal };
}

async function obtenerCompleto() {
    const nombres = Object.keys(SERIES);
    const resultados = await Promise.all(nombres.map(n => obtenerSerie(SERIES[n])));

    const porFecha = {};
    nombres.forEach((nombre, i) => {
        (resultados[i] || []).forEach(item => {
            const valor = parsearValor(item.dato);
            if (valor === null) return;
            const fecha = formatearFecha(item.fecha);
            if (!porFecha[fecha]) porFecha[fecha] = { fecha };
            porFecha[fecha][nombre] = valor;
        });
    });

    const lista = Object.values(porFecha).sort((a, b) => a.fecha.localeCompare(b.fecha));
    return { lista, nombres, fallidas: nombres.filter((n, i) => !resultados[i]) };
}

// 👉 Endpoint diario
app.get("/api/dolar/diario", (req, res) => {
    obtenerDatosBanxico((serie) => {
        if (!serie) return res.status(500).json({ error: "No se pudo obtener datos" });
        const { diario } = procesarDatos(serie);
        res.json(diario);
    });
});

// 👉 Endpoint anual
app.get("/api/dolar/anual", (req, res) => {
    obtenerDatosBanxico((serie) => {
        if (!serie) return res.status(500).json({ error: "No se pudo obtener datos" });
        const { anualFinal } = procesarDatos(serie);
        res.json(anualFinal);
    });
});

// 👉 Endpoint completo
app.get("/api/dolar/completo", async (req, res) => {
    const { lista, fallidas } = await obtenerCompleto();
    if (lista.length === 0) {
        return res.status(500).json({ error: "No se pudo obtener datos" });
    }
    if (fallidas.length) console.log("Series que fallaron:", fallidas.join(", "));
    res.json(lista);
});

const FECHA_MIN_DATASET = "2000-01-01";
const REZAGO_DIAS = { tiie28: 1, cetes28: 1, inpc: 40, reservas: 40 };

function sumarDias(fecha, dias) {
    const d = new Date(fecha + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + dias);
    return d.toISOString().slice(0, 10);
}

function construirDataset(lista) {
    const columnas = Object.keys(REZAGO_DIAS);

    const series = {};
    columnas.forEach(col => {
        series[col] = lista
            .filter(f => f[col] !== undefined)
            .map(f => ({ fecha: sumarDias(f.fecha, REZAGO_DIAS[col]), valor: f[col] }))
            .sort((a, b) => a.fecha.localeCompare(b.fecha));
    });

    const punteros = {};
    columnas.forEach(col => (punteros[col] = -1));

    const filas = [];
    lista.forEach(f => {
        if (f.dolar === undefined || f.fecha < FECHA_MIN_DATASET) return;

        const fila = { fecha: f.fecha, dolar: f.dolar };
        let completa = true;

        columnas.forEach(col => {
            while (
                punteros[col] + 1 < series[col].length &&
                series[col][punteros[col] + 1].fecha <= f.fecha
            ) {
                punteros[col]++;
            }
            if (punteros[col] === -1) completa = false;
            else fila[col] = series[col][punteros[col]].valor;
        });

        if (completa) filas.push(fila);
    });

    return filas;
}

app.get("/api/dolar/csv", async (req, res) => {
    const { lista } = await obtenerCompleto();
    if (lista.length === 0) {
        return res.status(500).json({ error: "No se pudo obtener datos" });
    }
    const cols = ["fecha", "dolar", ...Object.keys(REZAGO_DIAS)];
    const filas = construirDataset(lista).map(f => cols.map(c => f[c]).join(","));
    res.header("Content-Type", "text/csv");
    res.attachment("dataset_limpio.csv");
    res.send([cols.join(","), ...filas].join("\n"));
});

app.get("/api/dolar/csv-crudo", async (req, res) => {
    const { lista, nombres } = await obtenerCompleto();
    if (lista.length === 0) {
        return res.status(500).json({ error: "No se pudo obtener datos" });
    }
    const encabezado = ["fecha", ...nombres].join(",");
    const filas = lista.map(f => [f.fecha, ...nombres.map(n => f[n] ?? "")].join(","));
    res.header("Content-Type", "text/csv");
    res.attachment("dataset_crudo.csv");
    res.send([encabezado, ...filas].join("\n"));
});

// ================== PANEL DE RANGO Y RIESGO ==================
function media(arr) {
    return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function calcularPanel(diario) {
    const precios = diario.map(d => d.valor);
    const n = precios.length;
    if (n < 300) return null;

    const ret = [0];
    for (let i = 1; i < n; i++) ret.push(Math.log(precios[i] / precios[i - 1]));

    const sigma = [];
    let varianza = ret[1] * ret[1];
    for (let i = 1; i < n; i++) {
        varianza = 0.94 * varianza + 0.06 * ret[i] * ret[i];
        sigma[i] = Math.sqrt(varianza);
    }
    const sigmaHoy = sigma[n - 1];

    const ventana = sigma.slice(-1260).filter(v => v !== undefined);
    const percentilVol = (ventana.filter(v => v <= sigmaHoy).length / ventana.length) * 100;
    const nivel = percentilVol < 33 ? "tranquila" : percentilVol < 67 ? "normal" : "volátil";

    const hoy = precios[n - 1];
    const m20 = media(precios.slice(-20));
    const m60 = media(precios.slice(-60));
    const anio = precios.slice(-252);
    const min = Math.min(...anio);
    const max = Math.max(...anio);

    const Z80 = 1.2816;
    const rango = dias => ({
        dias,
        bajo: hoy * Math.exp(-Z80 * sigmaHoy * Math.sqrt(dias)),
        alto: hoy * Math.exp(Z80 * sigmaHoy * Math.sqrt(dias))
    });

    return {
        fecha: diario[n - 1].fecha,
        precio: hoy,
        cambio_1d_pct: (hoy / precios[n - 2] - 1) * 100,
        medias: {
            m20, m60,
            dist_m20_pct: (hoy / m20 - 1) * 100,
            dist_m60_pct: (hoy / m60 - 1) * 100
        },
        ultimo_anio: {
            min, max,
            posicion_pct: ((hoy - min) / (max - min)) * 100
        },
        volatilidad: {
            diaria_pct: sigmaHoy * 100,
            anualizada_pct: sigmaHoy * Math.sqrt(252) * 100,
            percentil_5_anios: percentilVol,
            nivel
        },
        rangos: [rango(5), rango(20)],
        nota: "Rango con ~80% de probabilidad histórica. No es una predicción de hacia dónde irá el dólar."
    };
}

app.get("/api/dolar/panel", (req, res) => {
    obtenerDatosBanxico((serie) => {
        if (!serie) return res.status(500).json({ error: "No se pudo obtener datos" });
        const { diario } = procesarDatos(serie);
        const panel = calcularPanel(diario);
        if (!panel) return res.status(500).json({ error: "Datos insuficientes" });
        res.json(panel);
    });
});

// ================== NOTIFICACIONES PUSH Y ALERTAS ==================
const DATA_DIR = process.env.DATA_DIR || __dirname;
const ARCHIVO_SUSCRIPCIONES = path.join(DATA_DIR, "suscripciones.json");
const ARCHIVO_ESTADO = path.join(DATA_DIR, "estado.json");

const PUSH_ACTIVO = !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
if (PUSH_ACTIVO) {
    webpush.setVapidDetails(
        process.env.VAPID_SUBJECT || "mailto:tu_correo@ejemplo.com",
        process.env.VAPID_PUBLIC_KEY,
        process.env.VAPID_PRIVATE_KEY
    );
} else {
    console.log("⚠️  Faltan VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY: las notificaciones están desactivadas");
}

function leerJSON(archivo, porDefecto) {
    try {
        return JSON.parse(fs.readFileSync(archivo, "utf8"));
    } catch (e) {
        return porDefecto;
    }
}
function guardarJSON(archivo, datos) {
    fs.writeFileSync(archivo, JSON.stringify(datos, null, 2));
}

const PREFS_POR_DEFECTO = {
    resumenDiario: true,
    baratoCaro: true,
    umbralBarato: 3,
    umbralCaro: 3,
    volatilidad: true,
    precios: []
};

function limpiarPrefs(entrada) {
    const e = entrada || {};
    const num = (v, def) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : def);
    return {
        resumenDiario: e.resumenDiario !== false,
        baratoCaro: e.baratoCaro !== false,
        umbralBarato: num(e.umbralBarato, PREFS_POR_DEFECTO.umbralBarato),
        umbralCaro: num(e.umbralCaro, PREFS_POR_DEFECTO.umbralCaro),
        volatilidad: e.volatilidad !== false,
        precios: (Array.isArray(e.precios) ? e.precios : [])
            .filter(p => (p.tipo === "debajo" || p.tipo === "encima") && Number(p.precio) > 0)
            .slice(0, 10)
            .map(p => ({ tipo: p.tipo, precio: Number(p.precio) }))
    };
}

function evaluarReglas(panel, sub) {
    const prefs = sub.prefs;
    const est = sub.estado || (sub.estado = { disparados: {} });
    est.disparados = est.disparados || {};
    const mensajes = [];
    const precio = panel.precio;
    const dist60 = panel.medias.dist_m60_pct;
    const nivel = panel.volatilidad.nivel;
    const fmt = n => `$${n.toFixed(2)}`;

    if (prefs.resumenDiario) {
        const r5 = panel.rangos[0];
        const signo = panel.cambio_1d_pct > 0 ? "+" : "";
        mensajes.push({
            tag: "resumen",
            titulo: `Dólar hoy: ${fmt(precio)}`,
            cuerpo: `${signo}${panel.cambio_1d_pct.toFixed(2)}% vs. ayer. Rango a 5 días: ${fmt(r5.bajo)} a ${fmt(r5.alto)}. Riesgo: ${nivel}.`
        });
    }

    if (prefs.baratoCaro) {
        const zona = dist60 <= -prefs.umbralBarato ? "barato" : dist60 >= prefs.umbralCaro ? "caro" : "normal";
        if (est.zona !== undefined && zona !== est.zona) {
            if (zona === "barato") {
                mensajes.push({
                    tag: "zona",
                    titulo: "Dólar barato frente a su promedio",
                    cuerpo: `${fmt(precio)} está ${Math.abs(dist60).toFixed(1)}% por debajo de su promedio de 60 días. Para quien compra, es un nivel favorable frente a su historial reciente.`
                });
            } else if (zona === "caro") {
                mensajes.push({
                    tag: "zona",
                    titulo: "Dólar caro frente a su promedio",
                    cuerpo: `${fmt(precio)} está ${dist60.toFixed(1)}% por encima de su promedio de 60 días. Para quien vende, es un nivel favorable frente a su historial reciente.`
                });
            }
        }
        est.zona = zona;
    }

    if (prefs.volatilidad) {
        if (est.nivel !== undefined && nivel === "volátil" && est.nivel !== "volátil") {
            mensajes.push({
                tag: "volatilidad",
                titulo: "Semana volátil",
                cuerpo: `El dólar se está moviendo más de lo habitual (${panel.volatilidad.diaria_pct.toFixed(2)}% diario). Conviene comprar o vender por partes.`
            });
        }
        est.nivel = nivel;
    }

    prefs.precios.forEach(obj => {
        const clave = `${obj.tipo}_${obj.precio}`;
        const cumple = obj.tipo === "debajo" ? precio <= obj.precio : precio >= obj.precio;
        if (cumple && est.disparados[clave] === false) {
            mensajes.push({
                tag: `precio_${clave}`,
                titulo: obj.tipo === "debajo" ? `El dólar bajó de ${fmt(obj.precio)}` : `El dólar superó ${fmt(obj.precio)}`,
                cuerpo: `Precio actual: ${fmt(precio)}.`
            });
        }
        est.disparados[clave] = cumple;
    });
    Object.keys(est.disparados).forEach(k => {
        if (!prefs.precios.some(o => `${o.tipo}_${o.precio}` === k)) delete est.disparados[k];
    });

    return mensajes;
}

function inicializarObjetivos(panel, sub) {
    const est = sub.estado || (sub.estado = { disparados: {} });
    est.disparados = est.disparados || {};
    sub.prefs.precios.forEach(obj => {
        const clave = `${obj.tipo}_${obj.precio}`;
        if (est.disparados[clave] === undefined) {
            est.disparados[clave] = obj.tipo === "debajo" ? panel.precio <= obj.precio : panel.precio >= obj.precio;
        }
    });
}

async function enviarPush(sub, mensaje) {
    try {
        await webpush.sendNotification(sub.subscription, JSON.stringify({ ...mensaje, url: "/dolar" }));
        return true;
    } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) return "expirada";
        console.log("Error enviando push:", e.statusCode || e.message);
        return false;
    }
}

function enHorarioDeRevision() {
    const partes = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Mexico_City", weekday: "short", hour: "numeric", minute: "numeric", hour12: false
    }).formatToParts(new Date());
    const dia = partes.find(p => p.type === "weekday").value;
    const minutos = Number(partes.find(p => p.type === "hour").value) % 24 * 60 + Number(partes.find(p => p.type === "minute").value);
    return !["Sat", "Sun"].includes(dia) && minutos >= 11 * 60 + 30 && minutos <= 20 * 60;
}

let revisando = false;
async function revisarDolar({ forzarHorario = false } = {}) {
    if (revisando) return { ok: false, motivo: "ya hay una revisión en curso" };
    if (!forzarHorario && !enHorarioDeRevision()) return { ok: true, motivo: "fuera de horario" };
    revisando = true;
    try {
        const serie = await obtenerSerie(SERIE_ID, true);
        if (!serie) return { ok: false, motivo: "no se pudo consultar Banxico" };
        const { diario } = procesarDatos(serie);
        const panel = calcularPanel(diario);
        if (!panel) return { ok: false, motivo: "datos insuficientes" };

        const estado = leerJSON(ARCHIVO_ESTADO, {});
        if (estado.ultimaFecha === panel.fecha) return { ok: true, motivo: "sin dato nuevo", fecha: panel.fecha };

        const subs = leerJSON(ARCHIVO_SUSCRIPCIONES, []);
        let enviadas = 0;
        const vigentes = [];
        for (const sub of subs) {
            const mensajes = PUSH_ACTIVO ? evaluarReglas(panel, sub) : [];
            let expirada = false;
            for (const m of mensajes) {
                const r = await enviarPush(sub, m);
                if (r === true) enviadas++;
                if (r === "expirada") { expirada = true; break; }
            }
            if (!expirada) vigentes.push(sub);
        }
        guardarJSON(ARCHIVO_SUSCRIPCIONES, vigentes);
        guardarJSON(ARCHIVO_ESTADO, { ultimaFecha: panel.fecha });
        console.log(`📣 Dato nuevo (${panel.fecha}): ${enviadas} notificaciones enviadas`);
        return { ok: true, fecha: panel.fecha, enviadas };
    } finally {
        revisando = false;
    }
}

app.get("/api/push/clave", (req, res) => {
    if (!PUSH_ACTIVO) return res.status(503).json({ error: "Notificaciones no configuradas en el servidor" });
    res.json({ clave: process.env.VAPID_PUBLIC_KEY });
});

app.post("/api/push/suscribir", async (req, res) => {
    const { subscription, prefs } = req.body || {};
    if (!subscription || !subscription.endpoint) return res.status(400).json({ error: "Suscripción inválida" });

    const subs = leerJSON(ARCHIVO_SUSCRIPCIONES, []);
    const nueva = { subscription, prefs: limpiarPrefs(prefs) };
    const i = subs.findIndex(s => s.subscription.endpoint === subscription.endpoint);
    nueva.estado = i >= 0 ? subs[i].estado : { disparados: {} };

    const serie = await obtenerSerie(SERIE_ID);
    const panel = serie ? calcularPanel(procesarDatos(serie).diario) : null;
    if (panel) inicializarObjetivos(panel, nueva);

    if (i >= 0) subs[i] = nueva; else subs.push(nueva);
    guardarJSON(ARCHIVO_SUSCRIPCIONES, subs);
    res.json({ ok: true, prefs: nueva.prefs });
});

app.post("/api/push/desuscribir", (req, res) => {
    const { endpoint } = req.body || {};
    const subs = leerJSON(ARCHIVO_SUSCRIPCIONES, []).filter(s => s.subscription.endpoint !== endpoint);
    guardarJSON(ARCHIVO_SUSCRIPCIONES, subs);
    res.json({ ok: true });
});

app.post("/api/push/probar", async (req, res) => {
    const { endpoint } = req.body || {};
    const sub = leerJSON(ARCHIVO_SUSCRIPCIONES, []).find(s => s.subscription.endpoint === endpoint);
    if (!sub) return res.status(404).json({ error: "Suscripción no encontrada. Guarda tus alertas primero." });
    const r = await enviarPush(sub, {
        tag: "prueba",
        titulo: "Notificación de prueba",
        cuerpo: "Si ves esto, las alertas del dólar funcionan en este dispositivo."
    });
    res.json({ ok: r === true });
});

app.get("/api/revisar", async (req, res) => {
    if (!process.env.CRON_SECRET || req.query.clave !== process.env.CRON_SECRET) {
        return res.status(401).json({ error: "No autorizado" });
    }
    res.json(await revisarDolar({ forzarHorario: req.query.forzar === "1" }));
});

// ================== DIVISAS Y METALES ==================
const DIVISAS_EXTRA = [
    { codigo: "EUR", nombre: "Euro", bandera: "🇪🇺", unidad: 1 },
    { codigo: "GBP", nombre: "Libra esterlina", bandera: "🇬🇧", unidad: 1 },
    { codigo: "CAD", nombre: "Dólar canadiense", bandera: "🇨🇦", unidad: 1 },
    { codigo: "JPY", nombre: "Yen japonés", bandera: "🇯🇵", unidad: 100 },
    { codigo: "CNY", nombre: "Yuan chino", bandera: "🇨🇳", unidad: 1 }
];
const GRAMOS_POR_ONZA = 31.1035;
const GRAMOS_ORO_CENTENARIO = 37.5;

const ARCHIVO_METALES = path.join(DATA_DIR, "metales.json");
const cacheDivisas = { expira: 0, datos: null };
const cacheMetales = { expira: 0, datos: null };
let erroresMetales = [];

async function pedirJSON(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

function fechaMexico() {
    return new Date().toLocaleDateString("en-CA", { timeZone: "America/Mexico_City" });
}

const HOSTS_FRANKFURTER = ["https://api.frankfurter.dev/v1", "https://api.frankfurter.app"];
let erroresDivisas = [];

async function obtenerDivisas() {
    if (cacheDivisas.datos && Date.now() < cacheDivisas.expira) return cacheDivisas.datos;

    const lista = [];
    erroresDivisas = [];

    const serie = await obtenerSerie(SERIE_ID);
    if (serie) {
        const { diario } = procesarDatos(serie);
        const hoy = diario[diario.length - 1];
        const ayer = diario[diario.length - 2];
        lista.push({
            codigo: "USD", nombre: "Dólar estadounidense", bandera: "🇺🇸", unidad: 1,
            precio_mxn: hoy.valor, cambio_pct: (hoy.valor / ayer.valor - 1) * 100,
            fecha: hoy.fecha, fuente: "Banxico (FIX)"
        });
    } else {
        erroresDivisas.push("Banxico: sin datos");
    }

    const desde = new Date(Date.now() - 12 * 86400000).toISOString().slice(0, 10);
    const hasta = new Date().toISOString().slice(0, 10);
    const simbolos = ["MXN", ...DIVISAS_EXTRA.map(d => d.codigo)].join(",");
    let json = null;
    for (const host of HOSTS_FRANKFURTER) {
        try {
            json = await pedirJSON(`${host}/${desde}..${hasta}?base=USD&symbols=${simbolos}`);
            break;
        } catch (e) {
            const msg = `${host}: ${e.message}`;
            erroresDivisas.push(msg);
            console.log("Error consultando divisas ->", msg);
        }
    }
    if (json && json.rates) {
        const fechas = Object.keys(json.rates).sort();
        const ultima = json.rates[fechas[fechas.length - 1]];
        const previa = fechas.length > 1 ? json.rates[fechas[fechas.length - 2]] : null;
        DIVISAS_EXTRA.forEach(d => {
            if (!ultima[d.codigo] || !ultima.MXN) return;
            const mxn = ultima.MXN / ultima[d.codigo];
            const mxnPrevio = previa && previa[d.codigo] && previa.MXN ? previa.MXN / previa[d.codigo] : null;
            lista.push({
                ...d,
                precio_mxn: mxn * d.unidad,
                cambio_pct: mxnPrevio ? (mxn / mxnPrevio - 1) * 100 : null,
                fecha: fechas[fechas.length - 1],
                fuente: "BCE (referencia)"
            });
        });
    }

    const completa = lista.length === DIVISAS_EXTRA.length + 1;
    if (lista.length) {
        cacheDivisas.datos = lista;
        cacheDivisas.expira = Date.now() + (completa ? 30 * 60 * 1000 : 60 * 1000);
    }
    return lista;
}

async function obtenerMetales(fixUSD) {
    if (cacheMetales.datos && Date.now() < cacheMetales.expira) return cacheMetales.datos;
    erroresMetales = [];

    const definicion = [
        { codigo: "XAU", nombre: "Oro", emoji: "🥇" },
        { codigo: "XAG", nombre: "Plata", emoji: "🥈" }
    ];
    const historial = leerJSON(ARCHIVO_METALES, { dias: {} });
    const hoy = fechaMexico();
    const lista = [];

    for (const m of definicion) {
        try {
            const json = await pedirJSON(`https://api.gold-api.com/price/${m.codigo}`);
            const usd = Number(json.price);
            if (!usd) continue;

            const diasPrevios = Object.keys(historial.dias).filter(d => d < hoy).sort();
            const previo = diasPrevios.length ? historial.dias[diasPrevios[diasPrevios.length - 1]][m.codigo] : null;
            historial.dias[hoy] = { ...(historial.dias[hoy] || {}), [m.codigo]: usd };

            lista.push({
                ...m,
                usd_onza: usd,
                mxn_onza: fixUSD ? usd * fixUSD : null,
                mxn_gramo: fixUSD ? (usd * fixUSD) / GRAMOS_POR_ONZA : null,
                cambio_pct: previo ? (usd / previo - 1) * 100 : null,
                actualizado: json.updatedAt || null
            });
        } catch (e) {
            erroresMetales.push(`${m.nombre}: ${e.message}`);
            console.log(`Error consultando ${m.nombre}:`, e.message);
        }
    }

    Object.keys(historial.dias).sort().slice(0, -10).forEach(d => delete historial.dias[d]);
    try { guardarJSON(ARCHIVO_METALES, historial); } catch (e) { /* se ignora */ }

    if (lista.length) {
        cacheMetales.datos = lista;
        cacheMetales.expira = Date.now() + (lista.length === definicion.length ? 10 * 60 * 1000 : 60 * 1000);
    }
    return lista;
}

app.get("/api/divisas", async (req, res) => {
    const divisas = await obtenerDivisas();
    const usd = divisas.find(d => d.codigo === "USD");
    const metales = await obtenerMetales(usd ? usd.precio_mxn : null);

    if (!divisas.length && !metales.length) {
        return res.status(502).json({ error: "No se pudieron obtener divisas ni metales" });
    }

    const oro = metales.find(m => m.codigo === "XAU");
    const plata = metales.find(m => m.codigo === "XAG");
    res.json({
        actualizado: new Date().toISOString(),
        divisas,
        metales,
        errores: [...erroresDivisas, ...erroresMetales],
        referencias: {
            centenario_mxn: oro && oro.mxn_gramo ? oro.mxn_gramo * GRAMOS_ORO_CENTENARIO : null,
            onza_plata_mxn: plata ? plata.mxn_onza : null
        },
        nota: "Precios de referencia. En casas de cambio y joyerías el precio de compra y de venta es distinto e incluye su margen."
    });
});

// 👉 Historial diario (~1.5 años) por divisa para la gráfica
const cacheHistorialDivisa = {};

app.get("/api/divisas/historial/:codigo", async (req, res) => {
    const codigo = String(req.params.codigo || "USD").toUpperCase();

    if (codigo === "USD") {
        const serie = await obtenerSerie(SERIE_ID);
        if (!serie) return res.status(500).json({ error: "No se pudo obtener datos de USD" });
        const { diario } = procesarDatos(serie);
        return res.json(diario.slice(-400));
    }

    const meta = DIVISAS_EXTRA.find(d => d.codigo === codigo);
    if (!meta) return res.status(400).json({ error: "Divisa no soportada" });

    const guardado = cacheHistorialDivisa[codigo];
    if (guardado && Date.now() < guardado.expira) {
        return res.json(guardado.datos);
    }

    const desde = new Date(Date.now() - 420 * 86400000).toISOString().slice(0, 10);
    const hasta = new Date().toISOString().slice(0, 10);

    let json = null;
    for (const host of HOSTS_FRANKFURTER) {
        try {
            json = await pedirJSON(`${host}/${desde}..${hasta}?base=USD&symbols=MXN,${codigo}`);
            break;
        } catch (e) {
            console.log(`Error historial ${codigo} en ${host}:`, e.message);
        }
    }

    if (!json || !json.rates) {
        return res.status(502).json({ error: `No se pudo obtener historial de ${codigo}` });
    }

    const fechas = Object.keys(json.rates).sort();
    const diario = [];
    fechas.forEach(fecha => {
        const r = json.rates[fecha];
        if (r && r.MXN && r[codigo]) {
            const valor = (r.MXN / r[codigo]) * meta.unidad;
            diario.push({ fecha, valor });
        }
    });

    cacheHistorialDivisa[codigo] = {
        expira: Date.now() + 60 * 60 * 1000,
        datos: diario
    };

    res.json(diario);
});

// Servidor
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
    console.log(`🚀 Backend corriendo en http://localhost:${PORT}`);
    setInterval(() => revisarDolar().catch(e => console.log("Error en revisión:", e.message)), 15 * 60 * 1000);
});