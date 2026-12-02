/**
 * Actualiza src/content/cac.json con el último Indicador CAMARCO publicado.
 *
 * CAMARCO no expone una API del índice, pero su sitio corre WordPress y publica
 * el dato en una nota mensual. Leemos esa nota por la REST API de WP en lugar de
 * scrapear el HTML del tema: el marcado del theme cambia seguido, el JSON no.
 *
 * Si algo no se puede parsear, sale con error y NO toca el archivo: preferimos
 * quedarnos con el dato viejo antes que escribir uno inventado.
 *
 *   node tools/actualizar-cac.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";

const API = "https://www.camarco.org.ar/wp-json/wp/v2/posts";
const NOTA = "https://www.camarco.org.ar/indicadores/indicadores-de-costos/";
const DESTINO = "src/content/cac.json";

const MESES = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
];

const aNumero = (txt) => {
  // "21.960,7" y "21.960.7" conviven en el sitio. El último separador seguido
  // de una o dos cifras es el decimal; el resto son miles.
  const limpio = txt.trim();
  const m = limpio.match(/^(.*)[.,](\d{1,2})$/);
  return m ? Number(m[1].replace(/[.,]/g, "") + "." + m[2]) : Number(limpio.replace(/[.,]/g, ""));
};

const textoPlano = (html) =>
  html
    .replace(/<[^>]*>/g, " ")
    // El theme arma la nota con shortcodes de Visual Composer ([vc_row ...]) que
    // no son texto y traen comillas tipográficas escapadas; afuera.
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&#8217;|&#8216;/g, "'")
    .replace(/\s+/g, " ");

function periodoDesdeTitulo(titulo) {
  const m = titulo.match(new RegExp(`(${MESES.join("|")})\\s+(\\d{4})`, "i"));
  if (!m) return null;
  const mes = m[1].toLowerCase();
  return {
    etiqueta: `${mes[0].toUpperCase()}${mes.slice(1)} ${m[2]}`,
    orden: `${m[2]}-${String(MESES.indexOf(mes) + 1).padStart(2, "0")}`,
  };
}

const fallar = (motivo) => {
  console.error(`No se pudo actualizar el CAC: ${motivo}`);
  console.error(`Revisar a mano en ${NOTA}`);
  process.exit(1);
};

/**
 * Saca período, valor en puntos y variación mensual del indicador general de
 * una nota. Tira si no puede: preferimos no escribir antes que escribir mal.
 */
function leerNota(nota) {
  const periodo = periodoDesdeTitulo(nota.title.rendered);
  if (!periodo) throw new Error(`no pude leer el período de "${nota.title.rendered}"`);

  const texto = textoPlano(nota.content.rendered);

  // "El indicador del costo de la construcción" (septiembre 2026) y "El
  // Indicador del Costo de Construcción" (octubre 2026) son la misma serie: el
  // "la" va y viene, y eso fue lo que rompió la lectura de octubre.
  //
  // La frase aparece varias veces: primero en la explicación de arriba, que no
  // tiene números, y después en los datos del mes, a veces bajo un título
  // "DATOS DEL MES" y a veces como viñeta. Probamos todas las apariciones y nos
  // quedamos con la primera que traiga valor y variación.
  const frases = [...texto.matchAll(/indicador del costo de (?:la\s+)?construcci[oó]n/gi)].map((m) => {
    // Cortamos donde arrancan las otras dos series (Materiales, Mano de Obra,
    // con su propio valor en puntos) o el acumulado anual, para no leer esos
    // números como si fueran los del indicador general. Si no reconocemos el
    // cierre nos quedamos con 400 caracteres: alcanzan para la frase y son
    // pocos para colarse en la que sigue.
    const desde = texto.slice(m.index);
    const cierre = desde.slice(1).search(/por su parte|finalmente|de esta manera|acumulad|indicador/i);
    return cierre < 0 ? desde.slice(0, 400) : desde.slice(0, cierre + 1);
  });

  if (!frases.length) throw new Error("no apareció la frase del indicador del costo de la construcción");

  for (const frase of frases) {
    // "registró un incremento del 1,2 % respecto al mes anterior, alcanzando los 23.884,2 puntos"
    const mVariacion = frase.match(
      /(incremento|aumento|suba|alza|variaci[oó]n|descenso|ca[ií]da|baja|retroceso)\s+(?:mensual\s+)?del?\s+([\d.,]+)\s*%/i,
    );
    const mValor = frase.match(/(?:alcanzando los|alcanz[oó] los|lleg[oó] a los|se ubic[oó] en)\s+([\d.,]+)\s*puntos/i);
    if (!mVariacion || !mValor) continue;

    const signo = /descenso|ca[ií]da|baja|retroceso/i.test(mVariacion[1]) ? -1 : 1;
    const variacion = signo * aNumero(mVariacion[2]);
    const valor = aNumero(mValor[1]);

    if (!Number.isFinite(valor) || !Number.isFinite(variacion)) throw new Error("los números no se parsearon bien");
    if (Math.abs(variacion) > 25) throw new Error(`variación sospechosa: ${variacion}%`);

    return { periodo, valor, variacion };
  }

  throw new Error(`cambió la redacción y no encontré el valor o la variación en: "${frases[0].trim().slice(0, 240)}"`);
}

const url = `${API}?search=${encodeURIComponent("Indicador CAMARCO")}&per_page=20&_fields=slug,date,title,content`;
// camarco.org.ar no manda el intermedio de su certificado, así que en Linux Node
// corta la conexión con UNABLE_TO_VERIFY_LEAF_SIGNATURE. En CI se lo pasamos por
// NODE_EXTRA_CA_CERTS (ver tools/camarco-intermedio.pem).
const resp = await fetch(url, { headers: { "user-agent": "la-ribera/actualizador-cac" } }).catch((e) =>
  fallar(`no pude llegar a la API (${e.cause?.code ?? e.cause?.message ?? e.message})`),
);
if (!resp.ok) fallar(`la API respondió ${resp.status}`);

const notas = (await resp.json())
  .filter((p) => /^indicador-camarco-/.test(p.slug))
  .sort((a, b) => b.date.localeCompare(a.date));

if (!notas.length) fallar("no apareció ninguna nota con slug indicador-camarco-*");

// `--probar` lee todas las notas que devuelve la API y muestra qué entendió de
// cada una, sin escribir nada. Es la forma rápida de ver si la redacción cambió
// otra vez, y de comprobar que un arreglo sigue leyendo bien los meses viejos.
if (process.argv.includes("--probar")) {
  for (const n of notas) {
    try {
      const d = leerNota(n);
      console.log(`${d.periodo.etiqueta.padEnd(17)} ${String(d.valor).padStart(9)} puntos  ${d.variacion}% mensual`);
    } catch (e) {
      console.log(`${n.slug}: ${e.message}`);
    }
  }
  process.exit(0);
}

const nota = notas[0];
let datos;
try {
  datos = leerNota(nota);
} catch (e) {
  fallar(e.message);
}
const { periodo, valor, variacion } = datos;

const previo = JSON.parse(readFileSync(DESTINO, "utf8"));
if (previo.periodoOrden === periodo.orden && previo.valor === valor) {
  console.log(`Sin cambios: ${periodo.etiqueta} sigue en ${valor}.`);
  process.exit(0);
}

// Quedarnos sin dato se ve (falla y avisa); leer el número de otra serie no. Si
// el período nuevo es el que sigue al que teníamos, el valor tiene que ser el
// anterior más la variación: si no cierra, leímos la fila equivocada.
const mesSiguiente = (orden) => {
  const [anio, mes] = orden.split("-").map(Number);
  return mes === 12 ? `${anio + 1}-01` : `${anio}-${String(mes + 1).padStart(2, "0")}`;
};
if (mesSiguiente(previo.periodoOrden) === periodo.orden) {
  const esperado = previo.valor * (1 + variacion / 100);
  if (Math.abs(valor - esperado) / esperado > 0.01) {
    fallar(
      `${valor} no cierra con los ${previo.valor} de ${previo.periodo} más ${variacion}% (esperaba ~${esperado.toFixed(1)})`,
    );
  }
}

const nuevo = {
  periodo: periodo.etiqueta,
  periodoOrden: periodo.orden,
  valor,
  variacionMensual: variacion,
  fuente: `https://www.camarco.org.ar/${nota.slug}/`,
  actualizado: new Date().toISOString().slice(0, 10),
};

writeFileSync(DESTINO, JSON.stringify(nuevo, null, 2) + "\n");
console.log(`Actualizado: ${nuevo.periodo} · ${nuevo.valor} puntos · ${nuevo.variacionMensual}% mensual`);
