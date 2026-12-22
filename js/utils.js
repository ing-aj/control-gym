/**
 * js/utils.js
 * Utilidades puras de formateo (MXN/fechas), compresión de imágenes <canvas>,
 * generación de credencial digital QR, exportación CSV y alertas UI.
 */

const MXN_FORMATTER = new Intl.NumberFormat('es-MX', {
  style: 'currency',
  currency: 'MXN',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

const SHORT_DATE_FORMATTER = new Intl.DateTimeFormat('es-MX', {
  day: '2-digit',
  month: 'short',
  year: 'numeric'
});

const DATE_TIME_FORMATTER = new Intl.DateTimeFormat('es-MX', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

const TIME_ONLY_FORMATTER = new Intl.DateTimeFormat('es-MX', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

/**
 * Genera un UUID v4 compatible con navegadores modernos y contextos sin HTTPS.
 * @returns {string}
 */
export function generateUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Formatea una cantidad numérica como moneda MXN.
 * @param {number} amount
 * @returns {string}
 */
export function formatCurrency(amount) {
  const num = Number(amount);
  return MXN_FORMATTER.format(Number.isFinite(num) ? num : 0);
}

/**
 * Escapa caracteres HTML para evitar inyección al renderizar plantillas.
 * @param {string} value
 * @returns {string}
 */
export function escapeHTML(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Convierte un objeto Date local a cadena 'YYYY-MM-DD' sin desfase UTC.
 * @param {Date} [date=new Date()]
 * @returns {string}
 */
export function toLocalISODate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Devuelve la fecha actual local en formato 'YYYY-MM-DD'.
 * @returns {string}
 */
export function getTodayISO() {
  return toLocalISODate(new Date());
}

/**
 * Parsea una fecha 'YYYY-MM-DD' como medianoche local.
 * @param {string} isoDate
 * @returns {Date}
 */
export function parseLocalISODate(isoDate) {
  const [y, m, d] = String(isoDate).slice(0, 10).split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0);
}

/**
 * Suma o resta días a una fecha 'YYYY-MM-DD' y devuelve 'YYYY-MM-DD'.
 * @param {string} isoDate
 * @param {number} days
 * @returns {string}
 */
export function addDaysToISO(isoDate, days) {
  const date = parseLocalISODate(isoDate);
  date.setDate(date.getDate() + Number(days || 0));
  return toLocalISODate(date);
}

/**
 * Calcula los días restantes entre hoy y la fecha de vencimiento ('YYYY-MM-DD').
 * Positivo: días restantes. 0: vence hoy. Negativo: días vencidos.
 * @param {string} expiresAtISO
 * @returns {number}
 */
export function getDaysRemaining(expiresAtISO) {
  if (!expiresAtISO) return -999;
  const today = parseLocalISODate(getTodayISO());
  const expiry = parseLocalISODate(expiresAtISO);
  const diffMs = expiry.getTime() - today.getTime();
  return Math.round(diffMs / 86400000);
}

/**
 * Calcula el semáforo de vigencia de un cliente.
 * VERDE: > 3 días restantes | AMARILLO: 0 a 3 días | ROJO: vencido (< 0)
 * @param {string} expiresAtISO
 * @returns {{ code: 'active'|'warning'|'expired', label: string, days: number, detail: string }}
 */
export function getMembershipStatus(expiresAtISO) {
  const days = getDaysRemaining(expiresAtISO);
  if (days > 3) {
    return {
      code: 'active',
      label: 'ACTIVO',
      days,
      detail: `${days} días restantes`
    };
  }
  if (days >= 0) {
    return {
      code: 'warning',
      label: 'POR VENCER',
      days,
      detail: days === 0 ? 'Vence hoy' : days === 1 ? '1 día restante' : `${days} días restantes`
    };
  }
  const overdue = Math.abs(days);
  return {
    code: 'expired',
    label: 'VENCIDO',
    days,
    detail: overdue === 1 ? 'Venció ayer' : `Vencido hace ${overdue} días`
  };
}

/**
 * Calcula nueva fecha de vencimiento al renovar:
 * - Si está vencido: suma días desde hoy.
 * - Si aún está vigente: suma días desde su vencimiento actual.
 * @param {string|null} currentExpiresAt
 * @param {number} daysToAdd
 * @returns {string}
 */
export function calculateRenewalExpiry(currentExpiresAt, daysToAdd) {
  const days = Number(daysToAdd) || 0;
  const today = getTodayISO();
  if (!currentExpiresAt) {
    return addDaysToISO(today, days);
  }
  const remaining = getDaysRemaining(currentExpiresAt);
  const baseDate = remaining < 0 ? today : currentExpiresAt;
  return addDaysToISO(baseDate, days);
}

/**
 * Formatea una fecha 'YYYY-MM-DD' o timestamp ISO en formato corto legible.
 * @param {string} dateStr
 * @returns {string}
 */
export function formatDateShort(dateStr) {
  if (!dateStr) return '—';
  const d = dateStr.length === 10 ? parseLocalISODate(dateStr) : new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '—';
  return SHORT_DATE_FORMATTER.format(d);
}

/**
 * Formatea un timestamp ISO con fecha y hora local.
 * @param {string} isoTimestamp
 * @returns {string}
 */
export function formatDateTime(isoTimestamp) {
  if (!isoTimestamp) return '—';
  const d = new Date(isoTimestamp);
  if (Number.isNaN(d.getTime())) return '—';
  return DATE_TIME_FORMATTER.format(d);
}

/**
 * Formatea solo hora local HH:mm de un timestamp ISO.
 * @param {string} isoTimestamp
 * @returns {string}
 */
export function formatTime(isoTimestamp) {
  if (!isoTimestamp) return '—';
  const d = new Date(isoTimestamp);
  if (Number.isNaN(d.getTime())) return '—';
  return TIME_ONLY_FORMATTER.format(d);
}

/**
 * Devuelve el rango de fechas {'start', 'end'} en 'YYYY-MM-DD' para reportes.
 * @param {'daily'|'weekly'|'monthly'|'annual'} period
 * @returns {{ start: string, end: string }}
 */
export function getDateRangeForPeriod(period) {
  const now = new Date();
  const end = toLocalISODate(now);

  if (period === 'daily') {
    return { start: end, end };
  }
  if (period === 'weekly') {
    return { start: addDaysToISO(end, -6), end };
  }
  if (period === 'annual') {
    const startYear = new Date(now.getFullYear(), 0, 1);
    return { start: toLocalISODate(startYear), end };
  }
  // monthly (por defecto: del día 1 del mes en curso hasta hoy)
  const startMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  return { start: toLocalISODate(startMonth), end };
}

/**
 * Verifica si un timestamp ISO cae dentro de un rango local [startISO, endISO] inclusivo.
 * @param {string} isoTimestamp
 * @param {string} startISO
 * @param {string} endISO
 * @returns {boolean}
 */
export function isWithinDateRange(isoTimestamp, startISO, endISO) {
  if (!isoTimestamp) return false;
  const localDay = toLocalISODate(new Date(isoTimestamp));
  if (startISO && localDay < startISO) return false;
  if (endISO && localDay > endISO) return false;
  return true;
}

/**
 * Verifica soporte de codificación WebP en Canvas.
 * @returns {boolean}
 */
let _webpSupportedCache = null;
function supportsCanvasWebP() {
  if (_webpSupportedCache !== null) return _webpSupportedCache;
  try {
    const c = document.createElement('canvas');
    c.width = 2;
    c.height = 2;
    _webpSupportedCache = c.toDataURL('image/webp').startsWith('data:image/webp');
  } catch {
    _webpSupportedCache = false;
  }
  return _webpSupportedCache;
}

/**
 * Calcula el tamaño aproximado en bytes de un Data URL Base64.
 * @param {string} dataUrl
 * @returns {number}
 */
export function estimateDataUrlBytes(dataUrl) {
  const base64 = dataUrl.split(',')[1] || '';
  const padding = (base64.match(/=+$/) || [''])[0].length;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/**
 * Carga una imagen desde URL o Data URL como promesa.
 * @param {string} src
 * @returns {Promise<HTMLImageElement>}
 */
export function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('No se pudo cargar la imagen proporcionada.'));
    img.src = src;
  });
}

/**
 * Comprime una imagen (File/Blob, HTMLVideoElement, HTMLImageElement o DataURL)
 * mediante <canvas> a WebP/JPEG (máx. 400px de ancho, calidad inicial 0.7, objetivo < 80 KB).
 * @param {File|Blob|HTMLVideoElement|HTMLImageElement|string} source
 * @param {object} [options]
 * @param {number} [options.maxWidth=400]
 * @param {number} [options.quality=0.7]
 * @param {number} [options.maxBytes=81920]
 * @returns {Promise<{ dataUrl: string, sizeKB: number, width: number, height: number, mimeType: string }>}
 */
export async function compressImageToDataURL(
  source,
  { maxWidth = 400, quality = 0.7, maxBytes = 80 * 1024 } = {}
) {
  let drawTarget = null;
  let naturalWidth = 0;
  let naturalHeight = 0;
  let objectUrlToRevoke = null;

  try {
    if (source instanceof HTMLVideoElement) {
      if (!source.videoWidth || !source.videoHeight) {
        throw new Error('La cámara todavía no está lista para capturar.');
      }
      drawTarget = source;
      naturalWidth = source.videoWidth;
      naturalHeight = source.videoHeight;
    } else if (source instanceof HTMLImageElement) {
      drawTarget = source;
      naturalWidth = source.naturalWidth || source.width;
      naturalHeight = source.naturalHeight || source.height;
    } else if (source instanceof Blob) {
      objectUrlToRevoke = URL.createObjectURL(source);
      const img = await loadImageElement(objectUrlToRevoke);
      drawTarget = img;
      naturalWidth = img.naturalWidth || img.width;
      naturalHeight = img.naturalHeight || img.height;
    } else if (typeof source === 'string') {
      const img = await loadImageElement(source);
      drawTarget = img;
      naturalWidth = img.naturalWidth || img.width;
      naturalHeight = img.naturalHeight || img.height;
    } else {
      throw new Error('Formato de origen de imagen no soportado.');
    }

    if (!naturalWidth || !naturalHeight) {
      throw new Error('Dimensiones de imagen inválidas.');
    }

    let targetWidth = naturalWidth;
    let targetHeight = naturalHeight;

    if (targetWidth > maxWidth) {
      targetHeight = Math.round((targetHeight * maxWidth) / targetWidth);
      targetWidth = maxWidth;
    }
    // Evitar imágenes exageradamente altas (fotos verticales panorámicas)
    const maxHeight = Math.round(maxWidth * 1.35);
    if (targetHeight > maxHeight) {
      targetWidth = Math.round((targetWidth * maxHeight) / targetHeight);
      targetHeight = maxHeight;
    }

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, targetWidth);
    canvas.height = Math.max(1, targetHeight);

    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('El navegador no soporta contexto Canvas 2D.');

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(drawTarget, 0, 0, canvas.width, canvas.height);

    const mimeType = supportsCanvasWebP() ? 'image/webp' : 'image/jpeg';
    let currentQuality = quality;
    let dataUrl = canvas.toDataURL(mimeType, currentQuality);
    let bytes = estimateDataUrlBytes(dataUrl);

    // Ajuste iterativo si excede el peso objetivo (80 KB)
    while (bytes > maxBytes && currentQuality > 0.32) {
      currentQuality = Math.max(0.3, Number((currentQuality - 0.08).toFixed(2)));
      dataUrl = canvas.toDataURL(mimeType, currentQuality);
      bytes = estimateDataUrlBytes(dataUrl);
    }

    return {
      dataUrl,
      sizeKB: Number((bytes / 1024).toFixed(1)),
      width: canvas.width,
      height: canvas.height,
      mimeType
    };
  } finally {
    if (objectUrlToRevoke) {
      URL.revokeObjectURL(objectUrlToRevoke);
    }
  }
}

/**
 * Genera un avatar ligero SVG Data URL con las iniciales del cliente (ideal para demo o sin foto).
 * @param {string} name
 * @param {string} [accentHex]
 * @returns {string}
 */
export function generateAvatarDataURL(name, accentHex) {
  const palette = [
    '#059669', '#0284c7', '#7c3aed', '#d97706',
    '#e11d48', '#0d9488', '#4f46e5', '#ea580c'
  ];
  const cleanName = String(name || 'Gym').trim();
  const parts = cleanName.split(/\s+/).filter(Boolean);
  const initials =
    parts.length >= 2
      ? `${parts[0][0]}${parts[1][0]}`.toUpperCase()
      : cleanName.slice(0, 2).toUpperCase();

  let hash = 0;
  for (let i = 0; i < cleanName.length; i += 1) {
    hash = cleanName.charCodeAt(i) + ((hash << 5) - hash);
  }
  const color = accentHex || palette[Math.abs(hash) % palette.length];

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${color}"/>
        <stop offset="100%" stop-color="#0f172a"/>
      </linearGradient>
    </defs>
    <rect width="320" height="320" fill="url(#g)"/>
    <circle cx="160" cy="160" r="126" fill="rgba(255,255,255,0.08)"/>
    <text x="160" y="182" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="108" font-weight="800" fill="#ffffff" letter-spacing="4">${escapeHTML(initials)}</text>
  </svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * Dibuja un rectángulo con esquinas redondeadas en Canvas 2D.
 */
function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Genera el gráfico QR en un canvas temporal usando la librería qrcodejs.
 * @param {string} text
 * @param {number} [size=260]
 * @returns {Promise<HTMLCanvasElement|HTMLImageElement>}
 */
async function generateQRGraphic(text, size = 260) {
  if (typeof window.QRCode !== 'function') {
    throw new Error('La librería QRCode no cargó correctamente. Verifica tu conexión a internet.');
  }
  const host = document.getElementById('qr-hidden-host') || document.createElement('div');
  host.innerHTML = '';

  new window.QRCode(host, {
    text: String(text),
    width: size,
    height: size,
    colorDark: '#0f172a',
    colorLight: '#ffffff',
    correctLevel: window.QRCode.CorrectLevel.M
  });

  const qrCanvas = host.querySelector('canvas');
  if (qrCanvas) return qrCanvas;

  const qrImg = host.querySelector('img');
  if (qrImg) {
    if (qrImg.complete && qrImg.naturalWidth > 0) return qrImg;
    return new Promise((resolve, reject) => {
      qrImg.onload = () => resolve(qrImg);
      qrImg.onerror = () => reject(new Error('Error al renderizar imagen QR.'));
    });
  }

  throw new Error('No fue posible generar el código QR.');
}

/**
 * Renderiza la Credencial Digital completa del cliente en un <canvas> descargable.
 * @param {HTMLCanvasElement} canvas
 * @param {object} member
 * @param {string} gymName
 * @returns {Promise<string>} DataURL PNG de la credencial
 */
export async function renderMemberCredential(canvas, member, gymName = 'IRON PULSE GYM') {
  const W = 680;
  const H = 1040;
  canvas.width = W;
  canvas.height = H;

  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Contexto Canvas 2D no disponible.');

  // Fondo blanco puro tipo pase físico / Apple Wallet
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, W, H);

  // Encabezado negro carbón limpio (#18181B)
  ctx.fillStyle = '#18181B';
  ctx.fillRect(0, 0, W, 228);

  // Línea superior sutil de acento verde bosque
  ctx.fillStyle = '#15803D';
  ctx.fillRect(0, 0, W, 10);

  // Etiqueta y nombre del gimnasio
  ctx.textAlign = 'center';
  ctx.fillStyle = '#A1A1AA';
  ctx.font = '600 17px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillText('PASE DE ACCESO OFICIAL', W / 2, 62);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '800 34px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillText(String(gymName).toUpperCase().slice(0, 24), W / 2, 110);

  // Foto del socio centrada superpuesta entre encabezado y cuerpo blanco
  const photoSize = 200;
  const photoX = (W - photoSize) / 2;
  const photoY = 136;

  let photoImg = null;
  try {
    photoImg = await loadImageElement(member.photo || generateAvatarDataURL(member.name));
  } catch {
    photoImg = await loadImageElement(generateAvatarDataURL(member.name));
  }

  // Aro blanco exterior + borde sutil
  ctx.save();
  ctx.beginPath();
  ctx.arc(W / 2, photoY + photoSize / 2, photoSize / 2 + 8, 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#E4E4E7';
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.arc(W / 2, photoY + photoSize / 2, photoSize / 2, 0, Math.PI * 2);
  ctx.clip();
  const srcW = photoImg.naturalWidth || photoImg.width || 300;
  const srcH = photoImg.naturalHeight || photoImg.height || 300;
  const scale = Math.max(photoSize / srcW, photoSize / srcH);
  const drawW = srcW * scale;
  const drawH = srcH * scale;
  const offsetX = photoX + (photoSize - drawW) / 2;
  const offsetY = photoY + (photoSize - drawH) / 2;
  ctx.drawImage(photoImg, offsetX, offsetY, drawW, drawH);
  ctx.restore();

  // Nombre del socio
  const memberName = String(member.name || 'Socio').trim();
  ctx.fillStyle = '#18181B';
  ctx.font = memberName.length > 22
    ? '800 32px Inter, system-ui, -apple-system, sans-serif'
    : '800 38px Inter, system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(memberName.slice(0, 32), W / 2, 405);

  // Tarjeta de plan y vigencia en gris muy claro (#F4F4F5)
  drawRoundedRect(ctx, 56, 432, W - 112, 114, 18);
  ctx.fillStyle = '#F4F4F5';
  ctx.fill();
  ctx.strokeStyle = '#E4E4E7';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = '#52525B';
  ctx.font = '700 17px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillText(`PLAN: ${String(member.planName || 'Membresía').toUpperCase()}`, W / 2, 474);

  const status = getMembershipStatus(member.expiresAt);
  ctx.fillStyle =
    status.code === 'expired' ? '#B91C1C' : status.code === 'warning' ? '#B45309' : '#15803D';
  ctx.font = '800 26px Inter, system-ui, -apple-system, sans-serif';
  ctx.fillText(`VIGENTE HASTA: ${formatDateShort(member.expiresAt).toUpperCase()}`, W / 2, 520);

  // Contenedor de Código QR de alto contraste sobre bloque blanco puro
  const qrBoxSize = 324;
  const qrBoxX = (W - qrBoxSize) / 2;
  const qrBoxY = 582;

  drawRoundedRect(ctx, qrBoxX, qrBoxY, qrBoxSize, qrBoxSize, 22);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.strokeStyle = '#18181B';
  ctx.lineWidth = 3;
  ctx.stroke();

  const qrGraphic = await generateQRGraphic(member.id, 268);
  ctx.drawImage(qrGraphic, qrBoxX + 28, qrBoxY + 28, 268, 268);

  // Separador inferior y pie de página técnico
  ctx.strokeStyle = '#E4E4E7';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(56, 944);
  ctx.lineTo(W - 56, 944);
  ctx.stroke();

  ctx.fillStyle = '#52525B';
  ctx.font = '600 18px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(`ID: ${String(member.id).slice(0, 8).toUpperCase()}  •  PRESENTAR EN RECEPCIÓN`, W / 2, 988);

  // Borde exterior limpio de la tarjeta
  ctx.strokeStyle = '#E4E4E7';
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, W - 4, H - 4);

  return canvas.toDataURL('image/png');
}

/**
 * Descarga un Data URL o Blob como archivo local.
 * @param {string} urlOrDataUrl
 * @param {string} filename
 */
export function triggerFileDownload(urlOrDataUrl, filename) {
  const link = document.createElement('a');
  link.href = urlOrDataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

/**
 * Convierte un <canvas> en Blob de forma asíncrona.
 * @param {HTMLCanvasElement} canvas
 * @param {string} [mimeType='image/png']
 * @returns {Promise<Blob>}
 */
function canvasToBlob(canvas, mimeType = 'image/png') {
  return new Promise((resolve, reject) => {
    if (!canvas || typeof canvas.toBlob !== 'function') {
      reject(new Error('El navegador no soporta la exportación de imagen desde Canvas.'));
      return;
    }
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('No se pudo generar el archivo PNG del pase.'));
        return;
      }
      resolve(blob);
    }, mimeType);
  });
}

/**
 * Comparte un <canvas> como archivo PNG mediante Web Share API (iOS PWA standalone)
 * o hace fallback a descarga por Blob URL en escritorio.
 * @param {HTMLCanvasElement} canvas
 * @param {string} filename
 * @returns {Promise<{ method: 'share'|'download', cancelled: boolean }>}
 */
export async function shareOrDownloadCanvas(canvas, filename) {
  const blob = await canvasToBlob(canvas, 'image/png');
  const file = new File([blob], filename, { type: blob.type || 'image/png' });

  let canShareFiles = false;
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function'
  ) {
    try {
      canShareFiles = navigator.canShare({ files: [file] });
    } catch {
      canShareFiles = false;
    }
  }

  if (canShareFiles) {
    try {
      await navigator.share({ files: [file] });
      return { method: 'share', cancelled: false };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return { method: 'share', cancelled: true };
      }
      throw err;
    }
  }

  const objectUrl = URL.createObjectURL(blob);
  triggerFileDownload(objectUrl, filename);
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
  return { method: 'download', cancelled: false };
}

/**
 * Construye enlace directo a WhatsApp (wa.me) normalizando teléfonos de 10 dígitos a México (+52).
 * @param {string} phone
 * @param {string} message
 * @returns {string}
 */
export function buildWhatsAppLink(phone, message) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) {
    digits = `52${digits}`;
  }
  const encodedMsg = encodeURIComponent(message);
  return `https://wa.me/${digits}?text=${encodedMsg}`;
}

/**
 * Exporta un arreglo de transacciones a archivo CSV compatible con Excel (UTF-8 con BOM).
 * @param {Array<object>} transactions
 * @param {string} [filename]
 */
export function exportTransactionsToCSV(transactions, filename) {
  const headers = [
    'ID',
    'Fecha y Hora',
    'Tipo',
    'Categoria',
    'Concepto',
    'Metodo de Pago',
    'Monto (MXN)',
    'Anulado',
    'Motivo Anulacion',
    'ID Corte'
  ];

  const escapeCSV = (val) => {
    const str = String(val ?? '').replace(/\r?\n/g, ' ');
    if (/[",]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const rows = transactions.map((tx) => [
    tx.id,
    formatDateTime(tx.createdAt),
    tx.type,
    tx.category || '',
    tx.concept || '',
    tx.paymentMethod || '',
    Number(tx.amount || 0).toFixed(2),
    tx.voided ? 'SI' : 'NO',
    tx.voidReason || '',
    tx.shiftCutId || 'TURNO_ABIERTO'
  ]);

  const csvContent =
    '\uFEFF' +
    [headers, ...rows].map((row) => row.map(escapeCSV).join(',')).join('\r\n');

  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const finalName = filename || `GymOS_Movimientos_${getTodayISO()}.csv`;
  triggerFileDownload(url, finalName);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Muestra una notificación flotante (toast) en pantalla.
 * @param {string} message
 * @param {'success'|'error'|'warning'|'info'} [type='info']
 */
export function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const styles = {
    success: 'bg-emerald-950/95 border-emerald-500 text-emerald-100',
    error: 'bg-rose-950/95 border-rose-500 text-rose-100',
    warning: 'bg-amber-950/95 border-amber-500 text-amber-100',
    info: 'bg-slate-900/95 border-sky-500 text-slate-100'
  };

  const icons = {
    success: '✅',
    error: '❌',
    warning: '⚠️',
    info: 'ℹ️'
  };

  const toast = document.createElement('div');
  toast.className = `pointer-events-auto animate-pop flex items-start gap-2.5 px-4 py-3 rounded-2xl border shadow-xl text-sm font-semibold ${styles[type] || styles.info}`;
  toast.innerHTML = `<span class="text-base leading-none mt-0.5">${icons[type] || icons.info}</span><span class="flex-1">${escapeHTML(message)}</span>`;

  container.appendChild(toast);
  setTimeout(() => {
    toast.style.transition = 'opacity 0.25s ease, transform 0.25s ease';
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-6px)';
    setTimeout(() => toast.remove(), 260);
  }, 3600);
}

/**
 * Emite un tono corto de retroalimentación auditiva para el mostrador (sin archivos MP3).
 * @param {'success'|'warning'|'error'} type
 */
export function playFeedbackTone(type) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    const now = ctx.currentTime;
    if (type === 'success') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(740, now);
      osc.frequency.setValueAtTime(988, now + 0.08);
      gain.gain.setValueAtTime(0.14, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
      osc.start(now);
      osc.stop(now + 0.25);
    } else if (type === 'warning') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.setValueAtTime(440, now + 0.12);
      gain.gain.setValueAtTime(0.15, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
      osc.start(now);
      osc.stop(now + 0.34);
    } else {
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(220, now);
      osc.frequency.setValueAtTime(160, now + 0.14);
      gain.gain.setValueAtTime(0.16, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.38);
      osc.start(now);
      osc.stop(now + 0.4);
    }
    setTimeout(() => ctx.close().catch(() => {}), 500);
  } catch {
    // Silencioso si el navegador bloquea Web Audio antes de interacción
  }
}