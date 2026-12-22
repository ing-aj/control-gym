/**
 * js/app.js
 * Controlador principal de GymOS (Mostrador, Acceso QR/HID, POS, Caja y Admin).
 * Consume exclusivamente js/db.js (Patrón Repository) y js/utils.js.
 */

import { db } from './db.js';
import {
  formatCurrency,
  escapeHTML,
  getTodayISO,
  getMembershipStatus,
  calculateRenewalExpiry,
  formatDateShort,
  formatDateTime,
  formatTime,
  getDateRangeForPeriod,
  isWithinDateRange,
  compressImageToDataURL,
  generateAvatarDataURL,
  renderMemberCredential,
  triggerFileDownload,
  shareOrDownloadCanvas,
  buildWhatsAppLink,
  exportTransactionsToCSV,
  showToast,
  playFeedbackTone,
  toLocalISODate
} from './utils.js';

/* ============================================================================
   HOOK CENTRALIZADO PARA HARDWARE FUTURO (TORNIQUETE / CHAPA MAGNÉTICA ESP32)
============================================================================ */

/**
 * Se dispara automáticamente en cada acceso válido (VERDE o AMARILLO).
 *
 * INTEGRACIÓN FUTURA (FASE 2 - ESP32 / RELÉ DE TORNIQUETE):
 * 1. Vía HTTP local en red Wi-Fi del gimnasio:
 *    fetch('http://192.168.1.50/relay/open?ms=1500', { method: 'POST', mode: 'no-cors' });
 * 2. Vía Web Serial API (ESP32 conectado por USB al mostrador):
 *    enviar byte 'OPEN\n' al puerto serie activo.
 * 3. También emite el evento DOM 'gymos:access-granted' para scripts externos.
 *
 * @param {object} member Registro completo del socio con UUID único.
 */
export function onAccessGranted(member) {
  console.info(
    `[GymOS Hardware Hook] onAccessGranted -> Socio: ${member.name} | UUID: ${member.id} | Vigencia: ${member.expiresAt}`
  );

  window.dispatchEvent(
    new CustomEvent('gymos:access-granted', {
      detail: {
        memberId: member.id,
        memberName: member.name,
        expiresAt: member.expiresAt,
        timestamp: new Date().toISOString()
      }
    })
  );
}

window.onAccessGranted = onAccessGranted;

/* ============================================================================
   ESTADO GLOBAL DE LA APLICACIÓN
============================================================================ */

const ANTI_PASSBACK_MS = 2 * 60 * 60 * 1000; // 2 horas en milisegundos

const state = {
  config: { gymName: 'IRON PULSE GYM', adminPin: '1234' },
  role: 'counter', // 'counter' | 'admin'
  currentView: 'checkin',
  pendingViewAfterPin: null,
  pinBuffer: '',

  // Caches locales sincronizados con IndexedDB
  members: [],
  plans: [],
  products: [],

  // Escáner QR Cámara & HID
  qrScanner: null,
  cameraActive: false,
  lastScanCode: '',
  lastScanTime: 0,
  hidBuffer: '',
  hidLastKeyTime: 0,
  lastCheckedInMember: null,

  // Nuevo Cliente
  nmPhotoDataUrl: null,
  nmCameraStream: null,
  nmSelectedPlanId: null,
  nmPaymentMethod: 'Efectivo',

  // Credencial Digital
  credentialMember: null,

  // Directorio & Renovación
  memberFilter: 'all',
  memberSearchQuery: '',
  renewMember: null,
  renewPlanId: null,
  renewPaymentMethod: 'Efectivo',

  // POS
  posCart: [], // [{ productId, qty }]
  posPaymentMethod: 'Efectivo',

  // Caja & Corte
  currentShiftSummary: null,

  // Reportes & Gráficas Chart.js
  reportPeriod: 'monthly',
  chartIncomeTrend: null,
  chartCategoryDist: null
};

/* ============================================================================
   HELPERS DOM Y MODALES
============================================================================ */

const $ = (id) => document.getElementById(id);

function openModal(modalId) {
  const el = $(modalId);
  if (el) el.classList.remove('hidden');
}

function closeModal(modalId) {
  const el = $(modalId);
  if (el) el.classList.add('hidden');
}

function isAnyOverlayOrModalOpen() {
  const overlays = [
    'checkin-result-overlay',
    'modal-pin',
    'modal-renew',
    'modal-credential',
    'modal-expense',
    'modal-void',
    'modal-shift-cut',
    'modal-product',
    'modal-plan'
  ];
  return overlays.some((id) => {
    const el = $(id);
    return el && !el.classList.contains('hidden');
  });
}

async function refreshCoreCaches() {
  const [config, members, plans, products] = await Promise.all([
    db.getConfig(),
    db.getMembers(),
    db.getPlans(false),
    db.getProducts(false)
  ]);
  state.config = config;
  state.members = members;
  state.plans = plans;
  state.products = products;

  $('header-gym-name').textContent = state.config.gymName || 'IRON PULSE GYM';
}

/* ============================================================================
   NAVEGACIÓN Y SEGURIDAD DE ROLES (MOSTRADOR VS DUEÑO/ADMIN)
============================================================================ */

function updateRoleUI() {
  const badge = $('role-badge');
  const btnLabel = $('btn-toggle-role-label');
  const btn = $('btn-toggle-role');

  if (state.role === 'admin') {
    badge.textContent = 'MODO DUEÑO / ADMIN';
    badge.className =
      'px-2 py-0.5 rounded-md font-semibold bg-zinc-900 text-white border border-zinc-900';
    btnLabel.textContent = 'Salir Admin';
    btn.classList.remove('bg-white', 'border-zinc-300');
    btn.classList.add('bg-zinc-100', 'border-zinc-900');
  } else {
    badge.textContent = 'MODO MOSTRADOR';
    badge.className =
      'px-2 py-0.5 rounded-md font-semibold bg-zinc-100 text-zinc-700 border border-zinc-200';
    btnLabel.textContent = 'Dueño';
    btn.classList.remove('bg-zinc-100', 'border-zinc-900');
    btn.classList.add('bg-white', 'border-zinc-300');
  }
}

async function navigateTo(viewName) {
  if (viewName === 'admin' && state.role !== 'admin') {
    state.pendingViewAfterPin = 'admin';
    openPinModal();
    return;
  }

  // Liberar cámaras si se cambia de vista
  if (state.currentView === 'checkin' && viewName !== 'checkin') {
    await stopQrCamera();
  }
  if (state.currentView === 'new-member' && viewName !== 'new-member') {
    stopNewMemberCamera();
  }

  state.currentView = viewName;

  document.querySelectorAll('.app-view').forEach((sec) => {
    sec.classList.toggle('hidden', sec.id !== `view-${viewName}`);
  });

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });

  // Indicador HID visible en desktop solo cuando estamos en Acceso QR
  const hidIndicator = $('hid-indicator');
  if (hidIndicator) {
    hidIndicator.classList.toggle('sm:inline-flex', viewName === 'checkin');
  }

  try {
    await refreshCoreCaches();
    if (viewName === 'checkin') await renderCheckInView();
    if (viewName === 'new-member') renderNewMemberView();
    if (viewName === 'members') renderMembersView();
    if (viewName === 'pos') renderPosView();
    if (viewName === 'cash') await renderCashView();
    if (viewName === 'admin') await renderAdminView();
  } catch (err) {
    showToast(err.message || 'Error al cargar la vista.', 'error');
  }
}

function openPinModal() {
  state.pinBuffer = '';
  $('pin-display').textContent = '';
  $('pin-error').classList.add('hidden');
  openModal('modal-pin');
}

function updatePinDisplay() {
  $('pin-display').textContent = '•'.repeat(state.pinBuffer.length);
  $('pin-error').classList.add('hidden');
}

async function validatePinSubmit() {
  const expectedPin = String(state.config.adminPin || '1234');
  if (state.pinBuffer === expectedPin) {
    state.role = 'admin';
    updateRoleUI();
    closeModal('modal-pin');
    showToast('Modo Dueño / Admin activado.', 'success');
    const target = state.pendingViewAfterPin || 'admin';
    state.pendingViewAfterPin = null;
    await navigateTo(target);
  } else {
    $('pin-error').classList.remove('hidden');
    state.pinBuffer = '';
    $('pin-display').textContent = '';
    playFeedbackTone('error');
  }
}

function handleToggleRoleClick() {
  if (state.role === 'admin') {
    state.role = 'counter';
    updateRoleUI();
    showToast('Regresaste a Modo Mostrador.', 'info');
    if (state.currentView === 'admin') {
      navigateTo('checkin');
    }
  } else {
    state.pendingViewAfterPin = 'admin';
    openPinModal();
  }
}

/* ============================================================================
   VISTA 1: ESCANEAR ACCESO (CÁMARA, HID USB/BT, MANUAL, ANTI-PASSBACK)
============================================================================ */

async function renderCheckInView() {
  const todayList = await db.getTodayCheckIns();
  $('today-checkins-count').textContent = `${todayList.length} hoy`;

  const listEl = $('recent-checkins-list');
  if (todayList.length === 0) {
    listEl.innerHTML = '<p class="text-sm text-zinc-400 text-center py-8">Sin registros hoy.</p>';
  } else {
    const statusMap = {
      granted: { label: 'OK', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
      warning: { label: 'POR VENCER', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
      denied_expired: { label: 'VENCIDO', cls: 'bg-red-50 text-red-800 border-red-200' },
      denied_antipassback: { label: 'DUPLICADO <2H', cls: 'bg-orange-50 text-orange-800 border-orange-200' }
    };
    const methodLabels = { camera: 'Cámara', hid: 'Lector QR', manual: 'Manual' };

    listEl.innerHTML = todayList
      .slice(0, 30)
      .map((item) => {
        const badge = statusMap[item.status] || statusMap.granted;
        const methodText = methodLabels[item.method] || 'Cámara';
        return `
          <div class="flex items-center justify-between gap-2 p-3 rounded-xl bg-zinc-50 border border-zinc-200">
            <div class="min-w-0">
              <p class="font-semibold text-sm text-zinc-900 truncate">${escapeHTML(item.memberName)}</p>
              <p class="text-xs text-zinc-500 tabular-nums">${methodText} • ${formatTime(item.timestamp)}</p>
            </div>
            <span class="px-2.5 py-1 rounded-md border text-[11px] font-bold shrink-0 ${badge.cls}">
              ${badge.label}
            </span>
          </div>
        `;
      })
      .join('');
  }

  renderCheckInManualResults($('checkin-search-input').value);
}

function renderCheckInManualResults(rawQuery) {
  const container = $('checkin-search-results');
  const query = String(rawQuery || '').trim().toLowerCase();

  if (!query) {
    container.innerHTML = '';
    return;
  }

  const matches = state.members
    .filter(
      (m) =>
        m.name.toLowerCase().includes(query) ||
        String(m.phone || '').toLowerCase().includes(query) ||
        String(m.id || '').toLowerCase().startsWith(query)
    )
    .slice(0, 8);

  if (matches.length === 0) {
    container.innerHTML =
      '<p class="text-xs text-zinc-500 px-2 py-2">No se encontraron clientes con ese criterio.</p>';
    return;
  }

  container.innerHTML = matches
    .map((m) => {
      const st = getMembershipStatus(m.expiresAt);
      const dotCls =
        st.code === 'active'
          ? 'bg-emerald-600'
          : st.code === 'warning'
            ? 'bg-amber-500'
            : 'bg-red-600';
      return `
        <button type="button" data-checkin-member-id="${escapeHTML(m.id)}"
          class="checkin-manual-hit touch-btn w-full flex items-center justify-between gap-3 p-3 rounded-xl bg-white hover:bg-zinc-50 border border-zinc-200 text-left shadow-sm">
          <div class="flex items-center gap-3 min-w-0">
            <img src="${m.photo || generateAvatarDataURL(m.name)}" alt="" class="w-11 h-11 rounded-xl object-cover shrink-0 bg-zinc-100 border border-zinc-200" />
            <div class="min-w-0">
              <p class="font-semibold text-sm text-zinc-900 truncate">${escapeHTML(m.name)}</p>
              <p class="text-xs text-zinc-500 tabular-nums">${escapeHTML(m.phone)} • ${escapeHTML(m.planName)}</p>
            </div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="w-2.5 h-2.5 rounded-full ${dotCls}"></span>
            <span class="text-xs font-semibold text-zinc-800">Validar →</span>
          </div>
        </button>
      `;
    })
    .join('');
}

async function startQrCamera() {
  const errBox = $('camera-error-box');
  errBox.classList.add('hidden');
  errBox.textContent = '';

  if (typeof window.Html5Qrcode !== 'function') {
    errBox.textContent =
      'No se pudo cargar la librería html5-qrcode. Verifica tu conexión a internet o usa búsqueda manual / lector USB.';
    errBox.classList.remove('hidden');
    return;
  }

  if (state.cameraActive) return;

  try {
    $('camera-wrapper').classList.remove('hidden');
    if (!state.qrScanner) {
      state.qrScanner = new window.Html5Qrcode('qr-reader');
    }

    await state.qrScanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: { width: 230, height: 230 } },
      (decodedText) => {
        handleDecodedAccessCode(decodedText, 'camera');
      },
      () => {
        // Lecturas sin QR en el cuadro actual (comportamiento normal)
      }
    );

    state.cameraActive = true;
    $('btn-start-camera').classList.add('hidden');
    $('btn-stop-camera').classList.remove('hidden');
  } catch (err) {
    $('camera-wrapper').classList.add('hidden');
    const msg = String(err?.message || err || '');
    if (/NotAllowedError|Permission|denied/i.test(msg)) {
      errBox.textContent =
        'Permiso de cámara denegado. Habilita el acceso a la cámara en tu navegador o usa el lector QR USB / búsqueda manual.';
    } else if (/NotFoundError|Requested device not found/i.test(msg)) {
      errBox.textContent =
        'No se detectó ninguna cámara disponible en este dispositivo. Usa el lector USB/Bluetooth o la búsqueda manual.';
    } else {
      errBox.textContent = `No se pudo iniciar la cámara (${msg || 'error desconocido'}). Recuerda que las cámaras requieren HTTPS o localhost.`;
    }
    errBox.classList.remove('hidden');
  }
}

async function stopQrCamera() {
  if (!state.cameraActive || !state.qrScanner) return;
  try {
    await state.qrScanner.stop();
    await state.qrScanner.clear();
  } catch {
    // Ignorar error menor al detener stream ya cerrado
  } finally {
    state.cameraActive = false;
    $('camera-wrapper').classList.add('hidden');
    $('btn-start-camera').classList.remove('hidden');
    $('btn-stop-camera').classList.add('hidden');
  }
}

async function handleDecodedAccessCode(rawCode, method) {
  const code = String(rawCode || '').trim();
  if (!code) return;

  // Evitar lecturas duplicadas consecutivas mientras el semáforo está abierto
  if (!$('checkin-result-overlay').classList.contains('hidden')) return;

  const now = Date.now();
  if (code === state.lastScanCode && now - state.lastScanTime < 3000) {
    return;
  }
  state.lastScanCode = code;
  state.lastScanTime = now;

  await processMemberCheckIn(code, method);
}

/**
 * Valida acceso de un socio por UUID, aplica regla anti-passback (2 horas),
 * muestra pantalla gigante tipo semáforo y dispara onAccessGranted(member).
 */
async function processMemberCheckIn(memberId, method = 'camera') {
  try {
    const member = await db.getMemberById(memberId);
    if (!member) {
      playFeedbackTone('error');
      showToast('Código QR no reconocido en la base de clientes.', 'error');
      return;
    }

    state.lastCheckedInMember = member;
    const status = getMembershipStatus(member.expiresAt);
    const lastValid = await db.getLastValidCheckIn(member.id);

    // 1. Verificar regla Anti-Préstamo (Anti-passback < 2 horas)
    if (lastValid) {
      const elapsedMs = Date.now() - new Date(lastValid.timestamp).getTime();
      if (elapsedMs >= 0 && elapsedMs < ANTI_PASSBACK_MS) {
        const minsAgo = Math.max(1, Math.round(elapsedMs / 60000));
        await db.recordCheckIn({
          memberId: member.id,
          memberName: member.name,
          status: 'denied_antipassback',
          method
        });
        playFeedbackTone('warning');
        showTrafficOverlay({
          theme: 'traffic-antipassback',
          badge: '⚠️ ALERTA ANTI-PRÉSTAMO',
          member,
          daysText: `Ya ingresó hace ${minsAgo} min (${formatTime(lastValid.timestamp)})`,
          daysClass: 'text-orange-200',
          extraMsg:
            'Este QR ya fue usado en las últimas 2 horas. Verifica identidad en mostrador para evitar préstamo de credencial.',
          showRenewBtn: status.code === 'expired'
        });
        await renderCheckInView();
        return;
      }
    }

    // 2. Evaluar semáforo de vigencia
    if (status.code === 'expired') {
      await db.recordCheckIn({
        memberId: member.id,
        memberName: member.name,
        status: 'denied_expired',
        method
      });
      playFeedbackTone('error');
      showTrafficOverlay({
        theme: 'traffic-red',
        badge: '🔴 ACCESO DENEGADO — VENCIDO',
        member,
        daysText: status.detail,
        daysClass: 'text-rose-200',
        extraMsg: `Venció el ${formatDateShort(member.expiresAt)}. Puedes renovar su plan ahora mismo.`,
        showRenewBtn: true
      });
    } else if (status.code === 'warning') {
      await db.recordCheckIn({
        memberId: member.id,
        memberName: member.name,
        status: 'warning',
        method
      });
      onAccessGranted(member);
      playFeedbackTone('warning');
      showTrafficOverlay({
        theme: 'traffic-yellow',
        badge: '🟡 ACCESO PERMITIDO — POR VENCER',
        member,
        daysText: status.detail,
        daysClass: 'text-amber-200',
        extraMsg: `Recuérdale al cliente que su plan vence el ${formatDateShort(member.expiresAt)}.`,
        showRenewBtn: true
      });
    } else {
      await db.recordCheckIn({
        memberId: member.id,
        memberName: member.name,
        status: 'granted',
        method
      });
      onAccessGranted(member);
      playFeedbackTone('success');
      showTrafficOverlay({
        theme: 'traffic-green',
        badge: '🟢 ACCESO PERMITIDO',
        member,
        daysText: status.detail,
        daysClass: 'text-emerald-200',
        extraMsg: '',
        showRenewBtn: false
      });
    }

    $('checkin-search-input').value = '';
    $('checkin-search-results').innerHTML = '';
    await renderCheckInView();
  } catch (err) {
    showToast(err.message || 'Error al validar acceso.', 'error');
  }
}

function showTrafficOverlay({ theme, badge, member, daysText, daysClass, extraMsg, showRenewBtn }) {
  const card = $('checkin-result-card');
  card.classList.remove('traffic-green', 'traffic-yellow', 'traffic-red', 'traffic-antipassback');
  card.classList.add(theme);

  $('checkin-status-badge').textContent = badge;
  $('checkin-member-photo').src = member.photo || generateAvatarDataURL(member.name);
  $('checkin-member-name').textContent = member.name;
  $('checkin-member-plan').textContent = `${member.planName} • Vence: ${formatDateShort(member.expiresAt)}`;

  const daysEl = $('checkin-member-days');
  daysEl.textContent = daysText;
  daysEl.className = `text-xl sm:text-2xl font-extrabold pt-1 ${daysClass}`;

  const extraEl = $('checkin-extra-msg');
  if (extraMsg) {
    extraEl.textContent = extraMsg;
    extraEl.classList.remove('hidden');
  } else {
    extraEl.textContent = '';
    extraEl.classList.add('hidden');
  }

  $('btn-checkin-renew').classList.toggle('hidden', !showRenewBtn);
  $('checkin-result-overlay').classList.remove('hidden');
}

function closeTrafficOverlay() {
  $('checkin-result-overlay').classList.add('hidden');
}

/**
 * Escucha global de teclado para lectores QR físicos USB / Bluetooth en modo HID.
 */
function handleGlobalHidKeydown(event) {
  if (state.currentView !== 'checkin') return;
  if (isAnyOverlayOrModalOpen()) return;

  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') return;
  if (event.ctrlKey || event.altKey || event.metaKey) return;

  const now = Date.now();
  // Si pasó más de 150ms entre teclas, reiniciar buffer (evita capturar tecleo casual)
  if (now - state.hidLastKeyTime > 150) {
    state.hidBuffer = '';
  }
  state.hidLastKeyTime = now;

  if (event.key === 'Enter') {
    const scanned = state.hidBuffer.trim();
    state.hidBuffer = '';
    if (scanned.length >= 6) {
      event.preventDefault();
      handleDecodedAccessCode(scanned, 'hid');
    }
    return;
  }

  if (event.key.length === 1) {
    state.hidBuffer += event.key;
  }
}

/* ============================================================================
   VISTA 2: NUEVO CLIENTE, CÁMARA/COMPRESIÓN Y CREDENCIAL DIGITAL
============================================================================ */

function renderNewMemberView() {
  const activePlans = state.plans.filter((p) => p.active !== false);
  const grid = $('nm-plans-grid');

  if (activePlans.length === 0) {
    grid.innerHTML =
      '<p class="col-span-full text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3">No hay planes activos. Crea uno en Admin.</p>';
    state.nmSelectedPlanId = null;
    $('nm-plan-id').value = '';
    return;
  }

  if (!activePlans.some((p) => p.id === state.nmSelectedPlanId)) {
    state.nmSelectedPlanId = activePlans[0].id;
  }
  $('nm-plan-id').value = state.nmSelectedPlanId;

  grid.innerHTML = activePlans
    .map((p) => {
      const selected = p.id === state.nmSelectedPlanId ? 'selected' : '';
      return `
        <button type="button" data-nm-plan="${escapeHTML(p.id)}"
          class="nm-plan-option option-card ${selected} touch-btn rounded-xl border border-zinc-200 bg-white hover:bg-zinc-50 p-3.5 text-left flex flex-col justify-between shadow-sm">
          <span class="font-semibold text-sm text-zinc-900 leading-tight">${escapeHTML(p.name)}</span>
          <span class="text-xs text-zinc-500 mt-1 tabular-nums">${p.days} días</span>
          <span class="text-lg font-extrabold text-[#15803D] mt-2 tabular-nums">${formatCurrency(p.price)}</span>
        </button>
      `;
    })
    .join('');

  updateNewMemberSubmitText();
}

function updateNewMemberSubmitText() {
  const plan = state.plans.find((p) => p.id === state.nmSelectedPlanId);
  const btn = $('btn-nm-submit');
  if (plan) {
    btn.textContent = `Registrar Cliente y Cobrar ${formatCurrency(plan.price)}`;
  } else {
    btn.textContent = 'Registrar Cliente y Cobrar';
  }
}

function setNewMemberPhotoPreview(dataUrl, infoText) {
  state.nmPhotoDataUrl = dataUrl;
  const img = $('nm-photo-preview');
  const placeholder = $('nm-photo-placeholder');

  if (dataUrl) {
    img.src = dataUrl;
    img.classList.remove('hidden');
    placeholder.classList.add('hidden');
  } else {
    img.src = '';
    img.classList.add('hidden');
    placeholder.classList.remove('hidden');
  }
  $('nm-photo-info').textContent = infoText || 'Se comprime automáticamente (<80 KB)';
}

async function openNewMemberCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast('Tu navegador no permite abrir la cámara aquí. Usa el botón "Subir".', 'error');
    return;
  }

  try {
    stopNewMemberCamera();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 640 } },
      audio: false
    });
    state.nmCameraStream = stream;
    const video = $('nm-camera-video');
    video.srcObject = stream;
    video.classList.remove('hidden');
    $('nm-photo-preview').classList.add('hidden');
    $('nm-photo-placeholder').classList.add('hidden');
    $('nm-cam-controls').classList.remove('hidden');
  } catch (err) {
    showToast(
      `No se pudo acceder a la cámara (${err?.name || 'permiso denegado'}). Puedes subir una foto desde archivo.`,
      'error'
    );
  }
}

function stopNewMemberCamera() {
  if (state.nmCameraStream) {
    state.nmCameraStream.getTracks().forEach((t) => t.stop());
    state.nmCameraStream = null;
  }
  const video = $('nm-camera-video');
  if (video) {
    video.srcObject = null;
    video.classList.add('hidden');
  }
  $('nm-cam-controls')?.classList.add('hidden');

  if (state.nmPhotoDataUrl) {
    $('nm-photo-preview').classList.remove('hidden');
  } else {
    $('nm-photo-placeholder').classList.remove('hidden');
  }
}

async function captureNewMemberSnapshot() {
  try {
    const video = $('nm-camera-video');
    const result = await compressImageToDataURL(video, {
      maxWidth: 400,
      quality: 0.7,
      maxBytes: 80 * 1024
    });
    stopNewMemberCamera();
    setNewMemberPhotoPreview(
      result.dataUrl,
      `Foto lista: ${result.width}×${result.height}px (${result.sizeKB} KB)`
    );
    showToast(`Foto capturada y comprimida (${result.sizeKB} KB).`, 'success');
  } catch (err) {
    showToast(err.message || 'Error al capturar foto.', 'error');
  }
}

async function handleNewMemberPhotoFile(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  if (!file.type.startsWith('image/')) {
    showToast('Selecciona un archivo de imagen válido (JPG, PNG, WebP).', 'error');
    event.target.value = '';
    return;
  }

  try {
    stopNewMemberCamera();
    const result = await compressImageToDataURL(file, {
      maxWidth: 400,
      quality: 0.7,
      maxBytes: 80 * 1024
    });
    setNewMemberPhotoPreview(
      result.dataUrl,
      `Foto optimizada: ${result.width}×${result.height}px (${result.sizeKB} KB)`
    );
    showToast(`Imagen comprimida a ${result.sizeKB} KB.`, 'success');
  } catch (err) {
    showToast(err.message || 'No se pudo procesar la imagen.', 'error');
  } finally {
    event.target.value = '';
  }
}

async function handleNewMemberSubmit(event) {
  event.preventDefault();
  const name = $('nm-name').value.trim();
  const phone = $('nm-phone').value.trim();
  const plan = state.plans.find((p) => p.id === state.nmSelectedPlanId);

  if (!name) {
    showToast('Escribe el nombre completo del cliente.', 'warning');
    $('nm-name').focus();
    return;
  }
  if (phone.replace(/\D/g, '').length < 8) {
    showToast('Ingresa un número de teléfono válido (10 dígitos).', 'warning');
    $('nm-phone').focus();
    return;
  }
  if (!plan) {
    showToast('Selecciona un plan de membresía.', 'warning');
    return;
  }

  try {
    const { member } = await db.registerNewMember({
      name,
      phone,
      photo: state.nmPhotoDataUrl,
      plan,
      paymentMethod: state.nmPaymentMethod
    });

    await refreshCoreCaches();
    playFeedbackTone('success');
    showToast(`Cliente registrado y cobro de ${formatCurrency(plan.price)} guardado.`, 'success');

    // Reset formulario
    $('form-new-member').reset();
    stopNewMemberCamera();
    setNewMemberPhotoPreview(null);
    state.nmPaymentMethod = 'Efectivo';
    document.querySelectorAll('[data-nm-pay]').forEach((b) => {
      b.classList.toggle('selected', b.dataset.nmPay === 'Efectivo');
    });

    // Abrir credencial digital lista para descargar / enviar por WhatsApp
    await openCredentialModal(member);
  } catch (err) {
    showToast(err.message || 'Error al registrar cliente.', 'error');
  }
}

async function openCredentialModal(member) {
  try {
    state.credentialMember = member;
    const canvas = $('credential-canvas');
    const previewImg = $('credential-preview-img');

    if (previewImg) {
      previewImg.classList.add('hidden');
      previewImg.removeAttribute('src');
    }

    openModal('modal-credential');
    const dataUrl = await renderMemberCredential(canvas, member, state.config.gymName);

    if (previewImg) {
      previewImg.src = dataUrl;
      previewImg.classList.remove('hidden');
      canvas.classList.add('hidden');
    } else {
      canvas.classList.remove('hidden');
    }

    const waMessage = `¡Hola ${member.name}! Bienvenido(a) a ${state.config.gymName}. Aquí tienes tu credencial digital con código QR (Plan: ${member.planName}, vigente hasta el ${formatDateShort(member.expiresAt)}). Preséntala en recepción al llegar.`;
    $('btn-cred-whatsapp').href = buildWhatsAppLink(member.phone, waMessage);
  } catch (err) {
    showToast(err.message || 'No se pudo generar la credencial QR.', 'error');
  }
}

async function downloadCurrentCredential() {
  if (!state.credentialMember) return;

  const btn = $('btn-cred-download');
  const canvas = $('credential-canvas');
  const safeName = state.credentialMember.name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_');
  const filename = `Credencial_${safeName}.png`;

  if (btn) btn.disabled = true;

  try {
    const result = await shareOrDownloadCanvas(canvas, filename);
    if (result.cancelled) return;

    if (result.method === 'share') {
      showToast('Pase compartido / guardado correctamente.', 'success');
    } else {
      showToast('Pase descargado en PNG.', 'success');
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    showToast(err?.message || 'No se pudo compartir ni guardar el pase.', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ============================================================================
   VISTA 3: DIRECTORIO DE CLIENTES Y RENOVACIÓN EN 2 TOQUES
============================================================================ */

function renderMembersView() {
  const counts = { all: state.members.length, active: 0, warning: 0, expired: 0 };
  const enriched = state.members.map((m) => {
    const status = getMembershipStatus(m.expiresAt);
    counts[status.code] += 1;
    return { member: m, status };
  });

  $('count-all').textContent = String(counts.all);
  $('count-active').textContent = String(counts.active);
  $('count-warning').textContent = String(counts.warning);
  $('count-expired').textContent = String(counts.expired);

  const query = state.memberSearchQuery.trim().toLowerCase();
  const filtered = enriched.filter(({ member, status }) => {
    if (state.memberFilter !== 'all' && status.code !== state.memberFilter) return false;
    if (!query) return true;
    return (
      member.name.toLowerCase().includes(query) ||
      String(member.phone || '').toLowerCase().includes(query)
    );
  });

  const listEl = $('members-list');
  if (filtered.length === 0) {
    listEl.innerHTML =
      '<div class="col-span-full bg-white border border-zinc-200 shadow-sm rounded-2xl p-8 text-center text-zinc-500">No hay clientes que coincidan con el filtro actual.</div>';
    return;
  }

  const badgeStyles = {
    active: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    warning: 'bg-amber-50 text-amber-800 border-amber-200',
    expired: 'bg-red-50 text-red-800 border-red-200'
  };

  listEl.innerHTML = filtered
    .map(({ member, status }) => {
      return `
        <article class="bg-white border border-zinc-200 shadow-sm rounded-2xl p-4 flex flex-col justify-between gap-3.5">
          <div class="flex items-start gap-3">
            <img src="${member.photo || generateAvatarDataURL(member.name)}" alt=""
              class="w-16 h-16 rounded-xl object-cover shrink-0 border border-zinc-200 bg-zinc-100" />
            <div class="min-w-0 flex-1">
              <div class="flex items-start justify-between gap-2">
                <h3 class="font-bold text-zinc-900 text-base leading-tight truncate">${escapeHTML(member.name)}</h3>
                <span class="px-2 py-0.5 rounded-md border text-[10px] font-bold shrink-0 ${badgeStyles[status.code]}">${status.label}</span>
              </div>
              <p class="text-xs text-zinc-500 mt-1 tabular-nums">${escapeHTML(member.phone)}</p>
              <p class="text-xs text-zinc-700 font-medium mt-0.5 tabular-nums">${escapeHTML(member.planName)} • Vence ${formatDateShort(member.expiresAt)}</p>
              <p class="text-xs font-semibold mt-1 tabular-nums ${status.code === 'expired' ? 'text-[#B91C1C]' : status.code === 'warning' ? 'text-amber-700' : 'text-[#15803D]'}">
                ${escapeHTML(status.detail)}
              </p>
            </div>
          </div>

          <div class="grid grid-cols-3 gap-2 pt-1 border-t border-zinc-100">
            <button type="button" data-action-renew="${escapeHTML(member.id)}"
              class="touch-btn btn-money col-span-2 py-2.5 px-3 rounded-xl font-semibold text-xs shadow-sm">
              Renovar
            </button>
            <button type="button" data-action-cred="${escapeHTML(member.id)}"
              class="touch-btn py-2.5 px-3 rounded-xl bg-zinc-50 hover:bg-zinc-100 border border-zinc-200 text-zinc-800 font-semibold text-xs">
              Credencial
            </button>
          </div>
        </article>
      `;
    })
    .join('');
}

function openRenewModal(member) {
  const activePlans = state.plans.filter((p) => p.active !== false);
  if (activePlans.length === 0) {
    showToast('No hay planes activos disponibles para renovar.', 'warning');
    return;
  }

  state.renewMember = member;
  state.renewPlanId =
    activePlans.some((p) => p.id === member.planId) ? member.planId : activePlans[0].id;
  state.renewPaymentMethod = 'Efectivo';

  const st = getMembershipStatus(member.expiresAt);
  $('renew-member-info').innerHTML = `
    <img src="${member.photo || generateAvatarDataURL(member.name)}" alt="" class="w-14 h-14 rounded-xl object-cover shrink-0 bg-zinc-100 border border-zinc-200" />
    <div class="min-w-0">
      <p class="font-bold text-zinc-900 truncate">${escapeHTML(member.name)}</p>
      <p class="text-xs text-zinc-500 tabular-nums">Vencimiento actual: <strong class="text-zinc-900">${formatDateShort(member.expiresAt)}</strong> (${escapeHTML(st.detail)})</p>
    </div>
  `;

  $('renew-plans-grid').innerHTML = activePlans
    .map((p) => {
      const selected = p.id === state.renewPlanId ? 'selected' : '';
      return `
        <button type="button" data-renew-plan="${escapeHTML(p.id)}"
          class="renew-plan-option option-card ${selected} touch-btn rounded-xl border border-zinc-200 bg-white hover:bg-zinc-50 p-3 text-left shadow-sm">
          <div class="font-semibold text-sm text-zinc-900">${escapeHTML(p.name)}</div>
          <div class="text-xs text-zinc-500 tabular-nums">${p.days} días</div>
          <div class="text-base font-extrabold text-[#15803D] mt-1 tabular-nums">${formatCurrency(p.price)}</div>
        </button>
      `;
    })
    .join('');

  document.querySelectorAll('.renew-pay-btn').forEach((b) => {
    b.classList.toggle('selected', b.dataset.renewPay === 'Efectivo');
  });

  updateRenewPreview();
  openModal('modal-renew');
}

function updateRenewPreview() {
  const plan = state.plans.find((p) => p.id === state.renewPlanId);
  if (!plan || !state.renewMember) return;
  const newExpiry = calculateRenewalExpiry(state.renewMember.expiresAt, plan.days);
  $('renew-new-expiry-preview').innerHTML = `Nueva vigencia: <strong>${formatDateShort(newExpiry)}</strong> • Total a cobrar: <strong>${formatCurrency(plan.price)}</strong>`;
}

async function confirmRenewal() {
  const plan = state.plans.find((p) => p.id === state.renewPlanId);
  if (!state.renewMember || !plan) return;

  try {
    const { member } = await db.renewMember({
      memberId: state.renewMember.id,
      plan,
      paymentMethod: state.renewPaymentMethod
    });

    await refreshCoreCaches();
    closeModal('modal-renew');
    closeTrafficOverlay();
    playFeedbackTone('success');
    showToast(
      `Renovación exitosa: ${member.name} vigente hasta ${formatDateShort(member.expiresAt)}.`,
      'success'
    );

    if (state.currentView === 'members') renderMembersView();
    if (state.currentView === 'checkin') await renderCheckInView();
    if (state.currentView === 'cash') await renderCashView();
  } catch (err) {
    showToast(err.message || 'No se pudo completar la renovación.', 'error');
  }
}

/* ============================================================================
   VISTA 4: PUNTO DE VENTA (POS) E INVENTARIO
============================================================================ */

function renderPosView() {
  const activeProducts = state.products.filter((p) => p.active !== false);

  // Alerta visual de stock mínimo
  const lowStockItems = activeProducts.filter(
    (p) => p.trackStock && Number(p.stock) <= Number(p.minStock)
  );
  const alertBox = $('pos-low-stock-alert');
  if (lowStockItems.length > 0) {
    $('pos-low-stock-text').textContent = `Stock bajo o agotado: ${lowStockItems
      .map((p) => `${p.name} (${p.stock})`)
      .join(', ')}.`;
    alertBox.classList.remove('hidden');
  } else {
    alertBox.classList.add('hidden');
  }

  // Cuadrícula táctil de productos
  const grid = $('pos-products-grid');
  if (activeProducts.length === 0) {
    grid.innerHTML =
      '<div class="col-span-full bg-white border border-zinc-200 shadow-sm rounded-2xl p-8 text-center text-zinc-500">No hay productos activos. Agrégalos desde el panel Admin.</div>';
  } else {
    grid.innerHTML = activeProducts
      .map((p) => {
        const inCart = state.posCart.find((i) => i.productId === p.id)?.qty || 0;
        const remaining = p.trackStock ? Math.max(0, Number(p.stock) - inCart) : Infinity;
        const isOut = p.trackStock && remaining <= 0;
        const isLow = p.trackStock && Number(p.stock) <= Number(p.minStock);

        const stockBadge = !p.trackStock
          ? '<span class="text-[11px] font-semibold text-zinc-600 bg-zinc-100 border border-zinc-200 px-2 py-0.5 rounded-md">Servicio</span>'
          : isOut
            ? '<span class="text-[11px] font-semibold text-red-800 bg-red-50 border border-red-200 px-2 py-0.5 rounded-md">Agotado</span>'
            : isLow
              ? `<span class="text-[11px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-md tabular-nums">Stock: ${p.stock} (Bajo)</span>`
              : `<span class="text-[11px] font-medium text-zinc-600 bg-zinc-100 border border-zinc-200 px-2 py-0.5 rounded-md tabular-nums">Stock: ${p.stock}</span>`;

        return `
          <button type="button" data-pos-add="${escapeHTML(p.id)}" ${isOut ? 'disabled' : ''}
            class="pos-product-btn touch-btn relative bg-white hover:bg-zinc-50 disabled:opacity-45 disabled:cursor-not-allowed border ${
              inCart > 0
                ? 'border-zinc-900 ring-1 ring-zinc-900'
                : isLow
                  ? 'border-amber-300'
                  : 'border-zinc-200'
            } shadow-sm rounded-2xl p-4 text-left flex flex-col justify-between min-h-[126px]">
            ${
              inCart > 0
                ? `<span class="absolute -top-2 -right-2 w-7 h-7 rounded-full bg-zinc-900 text-white font-bold text-xs flex items-center justify-center shadow-md tabular-nums">${inCart}</span>`
                : ''
            }
            <div class="space-y-1.5">
              <p class="font-bold text-zinc-900 text-sm sm:text-base leading-snug">${escapeHTML(p.name)}</p>
              <div>${stockBadge}</div>
            </div>
            <p class="text-xl font-extrabold text-[#15803D] mt-3 tabular-nums">${formatCurrency(p.price)}</p>
          </button>
        `;
      })
      .join('');
  }

  renderPosCart();
}

function addToPosCart(productId) {
  const product = state.products.find((p) => p.id === productId);
  if (!product) return;

  const existing = state.posCart.find((item) => item.productId === productId);
  const currentQty = existing ? existing.qty : 0;

  if (product.trackStock && currentQty + 1 > Number(product.stock)) {
    showToast(`No hay más existencias de "${product.name}".`, 'warning');
    return;
  }

  if (existing) {
    existing.qty += 1;
  } else {
    state.posCart.push({ productId, qty: 1 });
  }

  renderPosView();
}

function updatePosCartQty(productId, delta) {
  const idx = state.posCart.findIndex((i) => i.productId === productId);
  if (idx === -1) return;

  const product = state.products.find((p) => p.id === productId);
  const nextQty = state.posCart[idx].qty + delta;

  if (nextQty <= 0) {
    state.posCart.splice(idx, 1);
  } else {
    if (product?.trackStock && nextQty > Number(product.stock)) {
      showToast(`Stock máximo alcanzado (${product.stock}).`, 'warning');
      return;
    }
    state.posCart[idx].qty = nextQty;
  }

  renderPosView();
}

function renderPosCart() {
  const container = $('pos-cart-items');
  const checkoutBtn = $('btn-pos-checkout');

  // Filtrar productos que pudieran haberse desactivado
  state.posCart = state.posCart.filter((item) =>
    state.products.some((p) => p.id === item.productId)
  );

  if (state.posCart.length === 0) {
    container.innerHTML =
      '<p class="text-sm text-zinc-400 text-center py-6">Toca un producto para agregarlo.</p>';
    $('pos-cart-total').textContent = formatCurrency(0);
    checkoutBtn.disabled = true;
    checkoutBtn.textContent = 'Cobrar Venta';
    return;
  }

  let total = 0;
  container.innerHTML = state.posCart
    .map((item) => {
      const prod = state.products.find((p) => p.id === item.productId);
      const lineTotal = Number(prod.price) * item.qty;
      total += lineTotal;
      return `
        <div class="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-zinc-50 border border-zinc-200">
          <div class="min-w-0 flex-1">
            <p class="font-semibold text-sm text-zinc-900 truncate">${escapeHTML(prod.name)}</p>
            <p class="text-xs text-zinc-500 tabular-nums">${formatCurrency(prod.price)} c/u • <strong class="text-[#15803D]">${formatCurrency(lineTotal)}</strong></p>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" data-cart-dec="${escapeHTML(prod.id)}"
              class="w-9 h-9 rounded-lg bg-white hover:bg-zinc-100 border border-zinc-300 text-zinc-900 font-bold text-base">−</button>
            <span class="w-6 text-center font-bold text-sm text-zinc-900 tabular-nums">${item.qty}</span>
            <button type="button" data-cart-inc="${escapeHTML(prod.id)}"
              class="w-9 h-9 rounded-lg bg-white hover:bg-zinc-100 border border-zinc-300 text-zinc-900 font-bold text-base">+</button>
          </div>
        </div>
      `;
    })
    .join('');

  $('pos-cart-total').textContent = formatCurrency(total);
  checkoutBtn.disabled = false;
  checkoutBtn.textContent = `Cobrar ${formatCurrency(total)}`;
}

async function handlePosCheckout() {
  if (state.posCart.length === 0) return;

  try {
    const { transaction } = await db.recordPosSale({
      items: state.posCart.map((i) => ({ productId: i.productId, qty: i.qty })),
      paymentMethod: state.posPaymentMethod
    });

    state.posCart = [];
    await refreshCoreCaches();
    renderPosView();
    playFeedbackTone('success');
    showToast(
      `Venta cobrada (${transaction.paymentMethod}): ${formatCurrency(transaction.amount)}.`,
      'success'
    );
  } catch (err) {
    showToast(err.message || 'No se pudo completar la venta.', 'error');
  }
}

/* ============================================================================
   VISTA 5: CAJA, GASTOS, ANULACIONES Y CORTE DE TURNO
============================================================================ */

async function renderCashView() {
  const [summary, cuts] = await Promise.all([
    db.getCurrentShiftSummary(),
    db.getShiftCuts()
  ]);
  state.currentShiftSummary = summary;

  $('cash-shift-efectivo').textContent = formatCurrency(summary.cashIncome);
  $('cash-shift-digital').textContent = formatCurrency(summary.digitalIncome);
  $('cash-shift-gastos').textContent = formatCurrency(summary.cashExpenses);
  $('cash-shift-esperado').textContent = formatCurrency(summary.expectedCash);

  // Movimientos del turno abierto
  const movList = $('cash-movements-list');
  if (summary.transactions.length === 0) {
    movList.innerHTML =
      '<p class="text-sm text-zinc-400 text-center py-8">No hay movimientos abiertos en el turno actual.</p>';
  } else {
    movList.innerHTML = summary.transactions
      .map((tx) => {
        const isPositive = Number(tx.amount) >= 0;
        const amountCls =
          tx.type === 'cancellation'
            ? 'text-amber-700'
            : isPositive
              ? 'text-[#15803D]'
              : 'text-[#B91C1C]';

        const canVoid = !tx.voided && tx.type !== 'cancellation';

        return `
          <div class="p-3.5 rounded-xl bg-zinc-50 border ${
            tx.voided
              ? 'border-zinc-200 opacity-65'
              : tx.type === 'cancellation'
                ? 'border-amber-300 bg-amber-50/40'
                : 'border-zinc-200'
          } flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div class="min-w-0 space-y-0.5">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-xs font-semibold px-2 py-0.5 rounded-md bg-white border border-zinc-200 text-zinc-700">${escapeHTML(tx.category)}</span>
                <span class="text-xs text-zinc-500 tabular-nums">${escapeHTML(tx.paymentMethod)} • ${formatTime(tx.createdAt)}</span>
                ${
                  tx.voided
                    ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded-md bg-red-50 text-red-800 border border-red-200">ANULADO</span>'
                    : ''
                }
              </div>
              <p class="font-semibold text-sm ${tx.voided ? 'line-through text-zinc-400' : 'text-zinc-900'}">${escapeHTML(tx.concept)}</p>
              ${
                tx.voided && tx.voidReason
                  ? `<p class="text-xs text-[#991B1B]">Motivo: ${escapeHTML(tx.voidReason)}</p>`
                  : ''
              }
            </div>

            <div class="flex items-center justify-between sm:justify-end gap-3 shrink-0">
              <span class="text-base font-extrabold tabular-nums ${amountCls}">
                ${isPositive ? '+' : ''}${formatCurrency(tx.amount)}
              </span>
              ${
                canVoid
                  ? `<button type="button" data-action-void="${escapeHTML(tx.id)}"
                      class="touch-btn px-3 py-1.5 rounded-lg bg-[#FEE2E2] hover:bg-[#FECACA] border border-[#FCA5A5] text-[#991B1B] text-xs font-semibold">
                      Anular
                    </button>`
                  : ''
              }
            </div>
          </div>
        `;
      })
      .join('');
  }

  // Historial de cortes cerrados
  const cutsList = $('cash-cuts-history-list');
  if (cuts.length === 0) {
    cutsList.innerHTML =
      '<p class="text-sm text-zinc-400 text-center py-8">Aún no se ha registrado ningún corte de turno.</p>';
  } else {
    cutsList.innerHTML = cuts
      .map((cut) => {
        const diff = Number(cut.difference || 0);
        const diffLabel =
          diff === 0
            ? 'Cuadrado ($0.00)'
            : diff > 0
              ? `Sobrante +${formatCurrency(diff)}`
              : `Faltante ${formatCurrency(diff)}`;
        const diffCls =
          diff === 0
            ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
            : diff > 0
              ? 'bg-zinc-100 text-zinc-800 border-zinc-300'
              : 'bg-red-50 text-red-800 border-red-200';

        return `
          <div class="p-4 rounded-xl bg-zinc-50 border border-zinc-200 space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p class="font-bold text-zinc-900 text-sm tabular-nums">Corte • ${formatDateTime(cut.createdAt)}</p>
                <p class="text-xs text-zinc-500">${cut.transactionCount} movimientos${cut.notes ? ` • ${escapeHTML(cut.notes)}` : ''}</p>
              </div>
              <span class="px-2.5 py-1 rounded-md border text-xs font-bold tabular-nums ${diffCls}">${diffLabel}</span>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs pt-2 border-t border-zinc-200 tabular-nums">
              <div><span class="text-zinc-500 block">Efectivo Ing.</span><strong class="text-[#15803D]">${formatCurrency(cut.cashIncome)}</strong></div>
              <div><span class="text-zinc-500 block">Digital</span><strong class="text-zinc-900">${formatCurrency(cut.digitalIncome)}</strong></div>
              <div><span class="text-zinc-500 block">Gastos</span><strong class="text-[#B91C1C]">${formatCurrency(cut.cashExpenses)}</strong></div>
              <div><span class="text-zinc-500 block">Contado / Esp.</span><strong class="text-zinc-900">${formatCurrency(cut.countedCash)} / ${formatCurrency(cut.expectedCash)}</strong></div>
            </div>
          </div>
        `;
      })
      .join('');
  }
}

function switchCashTab(tabName) {
  document.querySelectorAll('.cash-tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cashTab === tabName);
  });
  $('cash-panel-movements').classList.toggle('hidden', tabName !== 'movements');
  $('cash-panel-cuts').classList.toggle('hidden', tabName !== 'cuts');
}

async function handleExpenseSubmit(event) {
  event.preventDefault();
  const concept = $('exp-concept').value.trim();
  const amount = $('exp-amount').value;

  try {
    await db.recordExpense({ concept, amount });
    $('form-expense').reset();
    closeModal('modal-expense');
    await renderCashView();
    showToast('Gasto registrado y descontado de caja.', 'success');
  } catch (err) {
    showToast(err.message || 'Error al registrar el gasto.', 'error');
  }
}

function openVoidModal(txId) {
  const tx = state.currentShiftSummary?.transactions?.find((t) => t.id === txId);
  if (!tx) return;

  $('void-tx-id').value = tx.id;
  $('void-reason-input').value = '';
  $('void-tx-summary').innerHTML = `
    <p class="font-semibold text-zinc-900">${escapeHTML(tx.concept)}</p>
    <p class="text-xs text-zinc-500 mt-1 tabular-nums">${escapeHTML(tx.paymentMethod)} • Monto: <strong class="text-[#15803D]">${formatCurrency(tx.amount)}</strong></p>
  `;
  openModal('modal-void');
}

async function handleVoidSubmit(event) {
  event.preventDefault();
  const txId = $('void-tx-id').value;
  const reason = $('void-reason-input').value.trim();

  try {
    await db.voidTransaction(txId, reason);
    closeModal('modal-void');
    await refreshCoreCaches();
    await renderCashView();
    showToast('Movimiento anulado y registrado en bitácora de auditoría.', 'warning');
  } catch (err) {
    showToast(err.message || 'No se pudo anular el movimiento.', 'error');
  }
}

function openShiftCutModal() {
  const s = state.currentShiftSummary;
  if (!s || s.transactionCount === 0) {
    showToast('No hay movimientos abiertos en el turno actual para hacer corte.', 'warning');
    return;
  }

  $('cut-summary-box').innerHTML = `
    <div class="flex justify-between"><span class="text-zinc-500">Ingresos en Efectivo:</span><strong class="text-[#15803D]">${formatCurrency(s.cashIncome)}</strong></div>
    <div class="flex justify-between"><span class="text-zinc-500">Ingresos Transf. / Tarjeta:</span><strong class="text-zinc-900">${formatCurrency(s.digitalIncome)}</strong></div>
    <div class="flex justify-between"><span class="text-zinc-500">Gastos en Efectivo:</span><strong class="text-[#B91C1C]">-${formatCurrency(s.cashExpenses)}</strong></div>
    ${
      s.cashCancellations !== 0
        ? `<div class="flex justify-between"><span class="text-zinc-500">Ajustes por Anulación (Efvo.):</span><strong class="text-amber-700">${formatCurrency(s.cashCancellations)}</strong></div>`
        : ''
    }
    <div class="flex justify-between pt-2 border-t border-zinc-200 text-base">
      <span class="font-bold text-zinc-900">Efectivo Esperado en Cajón:</span>
      <strong class="text-zinc-900">${formatCurrency(s.expectedCash)}</strong>
    </div>
  `;

  $('cut-counted-cash').value = '';
  $('cut-notes').value = '';
  $('cut-diff-display').textContent = 'Captura el efectivo físico contado para ver la diferencia.';
  $('cut-diff-display').className =
    'p-3 rounded-xl bg-zinc-50 border border-zinc-200 text-center font-semibold text-sm text-zinc-500 tabular-nums';

  openModal('modal-shift-cut');
  setTimeout(() => $('cut-counted-cash').focus(), 80);
}

function updateShiftCutDifference() {
  const s = state.currentShiftSummary;
  if (!s) return;
  const raw = $('cut-counted-cash').value;
  const diffEl = $('cut-diff-display');

  if (raw === '') {
    diffEl.textContent = 'Captura el efectivo físico contado para ver la diferencia.';
    diffEl.className =
      'p-3 rounded-xl bg-zinc-50 border border-zinc-200 text-center font-semibold text-sm text-zinc-500 tabular-nums';
    return;
  }

  const counted = Number(raw);
  if (!Number.isFinite(counted) || counted < 0) return;

  const diff = Number((counted - s.expectedCash).toFixed(2));
  if (diff === 0) {
    diffEl.textContent = 'Caja exactamente cuadrada ($0.00)';
    diffEl.className =
      'p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-center font-bold text-base text-emerald-800 tabular-nums';
  } else if (diff > 0) {
    diffEl.textContent = `Sobrante: +${formatCurrency(diff)}`;
    diffEl.className =
      'p-3 rounded-xl bg-zinc-100 border border-zinc-300 text-center font-bold text-base text-zinc-900 tabular-nums';
  } else {
    diffEl.textContent = `Faltante: ${formatCurrency(diff)}`;
    diffEl.className =
      'p-3 rounded-xl bg-red-50 border border-red-200 text-center font-bold text-base text-[#991B1B] tabular-nums';
  }
}

async function handleShiftCutSubmit(event) {
  event.preventDefault();
  const countedCash = $('cut-counted-cash').value;
  const notes = $('cut-notes').value.trim();

  try {
    await db.closeShiftCut({ countedCash, notes });
    closeModal('modal-shift-cut');
    await renderCashView();
    switchCashTab('cuts');
    playFeedbackTone('success');
    showToast('Corte de turno guardado de forma inmutable.', 'success');
  } catch (err) {
    showToast(err.message || 'No se pudo guardar el corte de turno.', 'error');
  }
}

/* ============================================================================
   VISTA 6: REPORTES FINANCIEROS Y ADMINISTRACIÓN (MODO DUEÑO)
============================================================================ */

async function renderAdminView() {
  // Asegurar fechas iniciales en reportes
  if (!$('report-date-start').value || !$('report-date-end').value) {
    const range = getDateRangeForPeriod(state.reportPeriod);
    $('report-date-start').value = range.start;
    $('report-date-end').value = range.end;
  }

  await renderFinancialReports();
  renderAdminInventory();
  renderAdminPlans();
  renderAdminSystem();
}

function switchAdminTab(tabName) {
  document.querySelectorAll('.admin-tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.adminTab === tabName);
  });
  document.querySelectorAll('.admin-panel').forEach((panel) => {
    panel.classList.toggle('hidden', panel.id !== `admin-panel-${tabName}`);
  });

  if (tabName === 'reports') {
    renderFinancialReports();
  }
}

function setReportPeriod(period) {
  state.reportPeriod = period;
  document.querySelectorAll('.period-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.period === period);
  });

  const range = getDateRangeForPeriod(period);
  $('report-date-start').value = range.start;
  $('report-date-end').value = range.end;
  renderFinancialReports();
}

async function renderFinancialReports() {
  const startISO = $('report-date-start').value;
  const endISO = $('report-date-end').value;

  if (startISO && endISO && startISO > endISO) {
    showToast('La fecha inicial no puede ser mayor a la fecha final.', 'warning');
    return;
  }

  const allTxs = await db.getTransactions();
  const filtered = allTxs.filter((tx) => isWithinDateRange(tx.createdAt, startISO, endISO));

  let membershipNet = 0;
  let posNet = 0;
  let cashIncomeNet = 0;
  let digitalIncomeNet = 0;
  let expensesNet = 0;

  // Determinar granularidad de gráfica según rango de días
  const diffDays =
    startISO && endISO
      ? Math.max(
          1,
          Math.round(
            (new Date(`${endISO}T00:00:00`) - new Date(`${startISO}T00:00:00`)) / 86400000
          ) + 1
        )
      : 30;
  const groupByMonth = diffDays > 45;

  const bucketMap = new Map();

  for (const tx of filtered) {
    const amt = Number(tx.amount || 0);
    const localDay = toLocalISODate(new Date(tx.createdAt));
    const bucketKey = groupByMonth ? localDay.slice(0, 7) : localDay;

    if (!bucketMap.has(bucketKey)) {
      bucketMap.set(bucketKey, { income: 0, expense: 0 });
    }
    const bucket = bucketMap.get(bucketKey);

    if (tx.type === 'membership') {
      membershipNet += amt;
      bucket.income += amt;
      if (tx.paymentMethod === 'Efectivo') cashIncomeNet += amt;
      else digitalIncomeNet += amt;
    } else if (tx.type === 'pos') {
      posNet += amt;
      bucket.income += amt;
      if (tx.paymentMethod === 'Efectivo') cashIncomeNet += amt;
      else digitalIncomeNet += amt;
    } else if (tx.type === 'expense') {
      const absAmt = Math.abs(amt);
      expensesNet += absAmt;
      bucket.expense += absAmt;
    } else if (tx.type === 'cancellation') {
      if (tx.category === 'Gasto Caja') {
        expensesNet -= amt;
        bucket.expense -= amt;
      } else {
        if (tx.category === 'Membresía') membershipNet += amt;
        else posNet += amt;
        bucket.income += amt;
        if (tx.paymentMethod === 'Efectivo') cashIncomeNet += amt;
        else digitalIncomeNet += amt;
      }
    }
  }

  const totalIncome = Number((membershipNet + posNet).toFixed(2));
  const totalExpenses = Number(Math.max(0, expensesNet).toFixed(2));
  const netProfit = Number((totalIncome - totalExpenses).toFixed(2));

  // KPI Cartera de clientes
  let activeMembers = 0;
  let expiredMembers = 0;
  for (const m of state.members) {
    const st = getMembershipStatus(m.expiresAt);
    if (st.code === 'expired') expiredMembers += 1;
    else activeMembers += 1;
  }

  $('kpi-total-income').textContent = formatCurrency(totalIncome);
  $('kpi-payment-split').innerHTML = `<span class="text-[#15803D]">${formatCurrency(cashIncomeNet)}</span> <span class="text-zinc-400">vs</span> <span class="text-zinc-900">${formatCurrency(digitalIncomeNet)}</span>`;
  $('kpi-source-split').innerHTML = `<span class="text-[#15803D]">${formatCurrency(membershipNet)}</span> <span class="text-zinc-400">vs</span> <span class="text-zinc-700">${formatCurrency(posNet)}</span>`;
  $('kpi-expenses').textContent = formatCurrency(totalExpenses);

  const profitEl = $('kpi-net-profit');
  profitEl.textContent = formatCurrency(netProfit);
  profitEl.className = `text-2xl font-extrabold mt-1 tabular-nums ${netProfit >= 0 ? 'text-zinc-900' : 'text-[#B91C1C]'}`;

  $('kpi-members-status').innerHTML = `<span class="text-[#15803D]">${activeMembers} activos</span> <span class="text-zinc-400">/</span> <span class="text-[#B91C1C]">${expiredMembers} vencidos</span>`;

  renderReportCharts(bucketMap, groupByMonth, Math.max(0, membershipNet), Math.max(0, posNet));
}

function renderReportCharts(bucketMap, groupByMonth, membershipTotal, posTotal) {
  if (typeof window.Chart !== 'function') {
    showToast('Chart.js no cargó (verifica conexión para ver las gráficas).', 'warning');
    return;
  }

  const sortedKeys = Array.from(bucketMap.keys()).sort();
  const labels = sortedKeys.map((k) => {
    if (groupByMonth) {
      const [y, m] = k.split('-');
      const d = new Date(Number(y), Number(m) - 1, 1);
      return d.toLocaleDateString('es-MX', { month: 'short', year: '2-digit' });
    }
    const [, m, d] = k.split('-');
    return `${d}/${m}`;
  });
  const incomeData = sortedKeys.map((k) => Number(Math.max(0, bucketMap.get(k).income).toFixed(2)));
  const expenseData = sortedKeys.map((k) =>
    Number(Math.max(0, bucketMap.get(k).expense).toFixed(2))
  );

  // Gráfica 1: Tendencia Ingresos vs Gastos
  if (state.chartIncomeTrend) {
    state.chartIncomeTrend.destroy();
    state.chartIncomeTrend = null;
  }
  const trendCanvas = $('chart-income-trend');
  if (trendCanvas) {
    state.chartIncomeTrend = new window.Chart(trendCanvas.getContext('2d'), {
      type: 'bar',
      data: {
        labels: labels.length ? labels : ['Sin datos'],
        datasets: [
          {
            label: 'Ingresos',
            data: incomeData.length ? incomeData : [0],
            backgroundColor: '#15803D',
            borderColor: '#15803D',
            borderWidth: 0,
            borderRadius: 6
          },
          {
            label: 'Gastos',
            data: expenseData.length ? expenseData : [0],
            backgroundColor: '#DC2626',
            borderColor: '#DC2626',
            borderWidth: 0,
            borderRadius: 6
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            labels: {
              color: '#52525B',
              font: { family: 'Inter, sans-serif', weight: '600' }
            }
          },
          tooltip: {
            backgroundColor: '#18181B',
            titleColor: '#FFFFFF',
            bodyColor: '#F4F4F5',
            padding: 10,
            cornerRadius: 8,
            callbacks: {
              label: (ctx) => `${ctx.dataset.label}: ${formatCurrency(ctx.parsed.y)}`
            }
          }
        },
        scales: {
          x: {
            ticks: { color: '#52525B', font: { family: 'Inter, sans-serif' } },
            grid: { color: '#E4E4E7' }
          },
          y: {
            beginAtZero: true,
            ticks: {
              color: '#52525B',
              font: { family: 'Inter, sans-serif' },
              callback: (val) => `$${val}`
            },
            grid: { color: '#E4E4E7' }
          }
        }
      }
    });
  }

  // Gráfica 2: Distribución Membresías vs Inventario
  if (state.chartCategoryDist) {
    state.chartCategoryDist.destroy();
    state.chartCategoryDist = null;
  }
  const distCanvas = $('chart-category-dist');
  if (distCanvas) {
    const hasValues = membershipTotal > 0 || posTotal > 0;
    state.chartCategoryDist = new window.Chart(distCanvas.getContext('2d'), {
      type: 'doughnut',
      data: {
        labels: hasValues ? ['Membresías', 'Inventario / POS'] : ['Sin ingresos en el periodo'],
        datasets: [
          {
            data: hasValues ? [membershipTotal, posTotal] : [1],
            backgroundColor: hasValues ? ['#15803D', '#18181B'] : ['#E4E4E7'],
            hoverBackgroundColor: hasValues ? ['#166534', '#52525B'] : ['#D4D4D8'],
            borderColor: '#FFFFFF',
            borderWidth: 3
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '64%',
        plugins: {
          legend: {
            position: 'bottom',
            labels: {
              color: '#52525B',
              padding: 16,
              font: { family: 'Inter, sans-serif', weight: '600' }
            }
          },
          tooltip: {
            backgroundColor: '#18181B',
            titleColor: '#FFFFFF',
            bodyColor: '#F4F4F5',
            padding: 10,
            cornerRadius: 8,
            callbacks: {
              label: (ctx) =>
                hasValues ? `${ctx.label}: ${formatCurrency(ctx.parsed)}` : 'Sin movimientos'
            }
          }
        }
      }
    });
  }
}

/* ============================================================================
   ADMIN: GESTIÓN DE PRODUCTOS Y STOCK
============================================================================ */

function renderAdminInventory() {
  const container = $('admin-products-list');
  if (state.products.length === 0) {
    container.innerHTML =
      '<div class="col-span-full bg-white border border-zinc-200 shadow-sm rounded-2xl p-6 text-center text-zinc-500">Sin productos registrados.</div>';
    return;
  }

  container.innerHTML = state.products
    .map((p) => {
      const isLow = p.trackStock && Number(p.stock) <= Number(p.minStock);
      const active = p.active !== false;
      return `
        <div class="bg-white border ${
          isLow && active ? 'border-amber-300' : 'border-zinc-200'
        } shadow-sm rounded-2xl p-4 flex flex-col justify-between gap-3 ${active ? '' : 'opacity-60'}">
          <div class="flex items-start justify-between gap-2">
            <div>
              <h4 class="font-bold text-zinc-900 text-base">${escapeHTML(p.name)}</h4>
              <p class="text-sm font-extrabold text-[#15803D] tabular-nums">${formatCurrency(p.price)}</p>
              <p class="text-xs text-zinc-500 mt-1 tabular-nums">
                ${
                  p.trackStock
                    ? `Stock actual: <strong class="${isLow ? 'text-amber-700' : 'text-zinc-900'}">${p.stock}</strong> (mínimo: ${p.minStock})`
                    : 'Servicio sin control de inventario físico'
                }
              </p>
            </div>
            <span class="px-2 py-0.5 rounded-md border text-[10px] font-bold ${
              active
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-zinc-100 text-zinc-500 border-zinc-200'
            }">${active ? 'ACTIVO' : 'OCULTO'}</span>
          </div>

          <div class="flex flex-wrap gap-2 pt-2 border-t border-zinc-100">
            ${
              p.trackStock
                ? `<button type="button" data-prod-restock="${escapeHTML(p.id)}"
                    class="touch-btn flex-1 px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-white text-xs font-semibold">
                    + Reabastecer
                  </button>`
                : ''
            }
            <button type="button" data-prod-edit="${escapeHTML(p.id)}"
              class="touch-btn flex-1 px-3 py-2 rounded-xl bg-white hover:bg-zinc-50 border border-zinc-300 text-zinc-800 text-xs font-semibold">
              Editar
            </button>
            <button type="button" data-prod-toggle="${escapeHTML(p.id)}"
              class="touch-btn px-3 py-2 rounded-xl bg-zinc-100 hover:bg-zinc-200 border border-zinc-200 text-zinc-700 text-xs font-semibold">
              ${active ? 'Ocultar' : 'Activar'}
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

function openProductModal(product = null) {
  $('modal-product-title').textContent = product ? 'Editar Producto' : 'Nuevo Producto POS';
  $('prod-id').value = product ? product.id : '';
  $('prod-name').value = product ? product.name : '';
  $('prod-price').value = product ? product.price : '';
  $('prod-stock').value = product ? product.stock : 10;
  $('prod-min-stock').value = product ? product.minStock : 5;
  $('prod-track-stock').checked = product ? product.trackStock !== false : true;
  openModal('modal-product');
}

async function handleProductSubmit(event) {
  event.preventDefault();
  const id = $('prod-id').value || undefined;
  const existing = id ? state.products.find((p) => p.id === id) : null;

  try {
    await db.saveProduct({
      id,
      name: $('prod-name').value.trim(),
      price: Number($('prod-price').value),
      stock: Number($('prod-stock').value),
      minStock: Number($('prod-min-stock').value),
      trackStock: $('prod-track-stock').checked,
      active: existing ? existing.active !== false : true
    });
    closeModal('modal-product');
    await refreshCoreCaches();
    renderAdminInventory();
    showToast('Producto guardado correctamente.', 'success');
  } catch (err) {
    showToast(err.message || 'Error al guardar el producto.', 'error');
  }
}

async function handleQuickRestock(productId) {
  const prod = state.products.find((p) => p.id === productId);
  if (!prod) return;

  const input = window.prompt(
    `¿Cuántas unidades deseas SUMAR al inventario de "${prod.name}"? (Stock actual: ${prod.stock})`,
    '12'
  );
  if (input === null) return;

  const qty = parseInt(input, 10);
  if (!Number.isFinite(qty) || qty <= 0) {
    showToast('Ingresa un número entero mayor a 0.', 'warning');
    return;
  }

  try {
    await db.restockProduct(productId, qty);
    await refreshCoreCaches();
    renderAdminInventory();
    showToast(`Se agregaron +${qty} unidades a ${prod.name}.`, 'success');
  } catch (err) {
    showToast(err.message || 'Error al reabastecer stock.', 'error');
  }
}

/* ============================================================================
   ADMIN: GESTIÓN DE PLANES DE MEMBRESÍA
============================================================================ */

function renderAdminPlans() {
  const container = $('admin-plans-list');
  if (state.plans.length === 0) {
    container.innerHTML =
      '<div class="col-span-full bg-white border border-zinc-200 shadow-sm rounded-2xl p-6 text-center text-zinc-500">Sin planes registrados.</div>';
    return;
  }

  container.innerHTML = state.plans
    .map((p) => {
      const active = p.active !== false;
      return `
        <div class="bg-white border border-zinc-200 shadow-sm rounded-2xl p-4 flex items-center justify-between gap-3 ${
          active ? '' : 'opacity-60'
        }">
          <div>
            <div class="flex items-center gap-2">
              <h4 class="font-bold text-zinc-900 text-base">${escapeHTML(p.name)}</h4>
              <span class="px-2 py-0.5 rounded-md border text-[10px] font-bold ${
                active
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  : 'bg-zinc-100 text-zinc-500 border-zinc-200'
              }">${active ? 'ACTIVO' : 'INACTIVO'}</span>
            </div>
            <p class="text-xs text-zinc-500 mt-0.5 tabular-nums">Duración: ${p.days} días</p>
            <p class="text-lg font-extrabold text-[#15803D] mt-1 tabular-nums">${formatCurrency(p.price)}</p>
          </div>
          <div class="flex flex-col gap-2 shrink-0">
            <button type="button" data-plan-edit="${escapeHTML(p.id)}"
              class="touch-btn px-3.5 py-2 rounded-xl bg-white hover:bg-zinc-50 border border-zinc-300 text-zinc-800 text-xs font-semibold">
              Editar
            </button>
            <button type="button" data-plan-toggle="${escapeHTML(p.id)}"
              class="touch-btn px-3.5 py-2 rounded-xl bg-zinc-100 hover:bg-zinc-200 border border-zinc-200 text-zinc-700 text-xs font-semibold">
              ${active ? 'Desactivar' : 'Activar'}
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

function openPlanModal(plan = null) {
  $('modal-plan-title').textContent = plan ? 'Editar Plan de Membresía' : 'Nuevo Plan de Membresía';
  $('plan-id').value = plan ? plan.id : '';
  $('plan-name').value = plan ? plan.name : '';
  $('plan-days').value = plan ? plan.days : 30;
  $('plan-price').value = plan ? plan.price : '';
  openModal('modal-plan');
}

async function handlePlanSubmit(event) {
  event.preventDefault();
  const id = $('plan-id').value || undefined;
  const existing = id ? state.plans.find((p) => p.id === id) : null;

  try {
    await db.savePlan({
      id,
      name: $('plan-name').value.trim(),
      days: Number($('plan-days').value),
      price: Number($('plan-price').value),
      active: existing ? existing.active !== false : true
    });
    closeModal('modal-plan');
    await refreshCoreCaches();
    renderAdminPlans();
    showToast('Plan de membresía guardado.', 'success');
  } catch (err) {
    showToast(err.message || 'Error al guardar el plan.', 'error');
  }
}

/* ============================================================================
   ADMIN: CONFIGURACIÓN, EXPORTACIONES, RESPALDOS Y ENTORNO DEMO/REAL
============================================================================ */

function renderAdminSystem() {
  $('cfg-gym-name').value = state.config.gymName || 'IRON PULSE GYM';
  $('cfg-admin-pin').value = state.config.adminPin || '1234';
}

async function handleGymConfigSubmit(event) {
  event.preventDefault();
  const gymName = $('cfg-gym-name').value.trim();
  const adminPin = $('cfg-admin-pin').value.trim();

  if (!gymName) {
    showToast('El nombre del gimnasio no puede estar vacío.', 'warning');
    return;
  }
  if (!/^\d{4,6}$/.test(adminPin)) {
    showToast('El PIN debe tener entre 4 y 6 dígitos numéricos.', 'warning');
    return;
  }

  try {
    await db.saveConfig({ gymName, adminPin });
    await refreshCoreCaches();
    showToast('Configuración del gimnasio actualizada.', 'success');
  } catch (err) {
    showToast(err.message || 'No se pudo guardar la configuración.', 'error');
  }
}

async function handleExportCSV() {
  try {
    const transactions = await db.getTransactions();
    if (transactions.length === 0) {
      showToast('No hay movimientos para exportar.', 'warning');
      return;
    }
    exportTransactionsToCSV(transactions);
    showToast(`CSV exportado (${transactions.length} movimientos).`, 'success');
  } catch (err) {
    showToast(err.message || 'Error al exportar CSV.', 'error');
  }
}

async function handleExportJSON() {
  try {
    const backup = await db.exportAllData();
    const jsonString = JSON.stringify(backup, null, 2);
    const blob = new Blob([jsonString], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    triggerFileDownload(url, `GymOS_Respaldo_${getTodayISO()}.json`);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Respaldo completo JSON descargado.', 'success');
  } catch (err) {
    showToast(err.message || 'Error al generar el respaldo JSON.', 'error');
  }
}

async function handleImportJSON(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const ok = window.confirm(
      'Al importar este respaldo se reemplazará toda la base de datos actual en este navegador. ¿Deseas continuar?'
    );
    if (!ok) return;

    await db.importAllData(parsed);
    await refreshCoreCaches();
    await renderAdminView();
    showToast('Respaldo JSON restaurado correctamente.', 'success');
  } catch (err) {
    showToast(err.message || 'El archivo JSON está dañado o no es un respaldo válido.', 'error');
  } finally {
    event.target.value = '';
  }
}

async function handleRestoreDemo() {
  const ok = window.confirm(
    '¿Restaurar los datos de demostración (12 clientes, 6 productos y 3 meses de movimientos)? Se reemplazarán los datos actuales.'
  );
  if (!ok) return;

  try {
    await db.seedDemoData();
    state.posCart = [];
    await refreshCoreCaches();
    await renderAdminView();
    showToast('Datos de demostración restaurados.', 'success');
  } catch (err) {
    showToast(err.message || 'Error al restaurar datos demo.', 'error');
  }
}

async function handleWipeProduction() {
  const ok = window.confirm(
    '¿Vaciar clientes, ventas, check-ins y cortes para iniciar en producción? Se conservarán tu configuración y catálogos base de planes/productos.'
  );
  if (!ok) return;

  try {
    await db.wipeForProduction();
    state.posCart = [];
    await refreshCoreCaches();
    await renderAdminView();
    showToast('Base vaciada y lista para operación real.', 'success');
  } catch (err) {
    showToast(err.message || 'Error al vaciar la base de datos.', 'error');
  }
}

/* ============================================================================
   REGISTRO DE EVENTOS GLOBALES Y ARRANQUE DE LA APLICACIÓN
============================================================================ */

function bindEvents() {
  // Navegación Desktop y Móvil
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.view));
  });

  // Cambio de Rol (Mostrador <-> Dueño)
  $('btn-toggle-role').addEventListener('click', handleToggleRoleClick);

  // Teclado PIN Modal
  document.querySelectorAll('.pin-key').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.pinBuffer.length < 6) {
        state.pinBuffer += btn.dataset.pinKey;
        updatePinDisplay();
      }
    });
  });
  $('btn-pin-back').addEventListener('click', () => {
    state.pinBuffer = state.pinBuffer.slice(0, -1);
    updatePinDisplay();
  });
  $('btn-pin-cancel').addEventListener('click', () => {
    state.pendingViewAfterPin = null;
    closeModal('modal-pin');
  });
  $('btn-pin-submit').addEventListener('click', validatePinSubmit);

  // Cierre genérico de modales con botón [data-close-modal]
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });

  // Cierre al hacer clic fuera del cuadro modal
  [
    'modal-renew',
    'modal-credential',
    'modal-expense',
    'modal-void',
    'modal-shift-cut',
    'modal-product',
    'modal-plan'
  ].forEach((modalId) => {
    const el = $(modalId);
    el?.addEventListener('click', (e) => {
      if (e.target === el) closeModal(modalId);
    });
  });

  // --- VISTA 1: CHECK-IN ---
  $('btn-start-camera').addEventListener('click', startQrCamera);
  $('btn-stop-camera').addEventListener('click', stopQrCamera);
  $('checkin-search-input').addEventListener('input', (e) => {
    renderCheckInManualResults(e.target.value);
  });
  $('checkin-search-results').addEventListener('click', (e) => {
    const btn = e.target.closest('.checkin-manual-hit');
    if (btn?.dataset.checkinMemberId) {
      processMemberCheckIn(btn.dataset.checkinMemberId, 'manual');
    }
  });
  $('btn-checkin-close').addEventListener('click', closeTrafficOverlay);
  $('btn-checkin-renew').addEventListener('click', () => {
    if (state.lastCheckedInMember) {
      openRenewModal(state.lastCheckedInMember);
    }
  });

  // --- VISTA 2: NUEVO CLIENTE ---
  $('btn-nm-open-cam').addEventListener('click', openNewMemberCamera);
  $('btn-nm-take-snap').addEventListener('click', captureNewMemberSnapshot);
  $('btn-nm-close-cam').addEventListener('click', stopNewMemberCamera);
  $('nm-photo-file').addEventListener('change', handleNewMemberPhotoFile);
  $('nm-plans-grid').addEventListener('click', (e) => {
    const card = e.target.closest('.nm-plan-option');
    if (!card) return;
    state.nmSelectedPlanId = card.dataset.nmPlan;
    $('nm-plan-id').value = state.nmSelectedPlanId;
    document.querySelectorAll('.nm-plan-option').forEach((el) => {
      el.classList.toggle('selected', el.dataset.nmPlan === state.nmSelectedPlanId);
    });
    updateNewMemberSubmitText();
  });
  document.querySelectorAll('[data-nm-pay]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.nmPaymentMethod = btn.dataset.nmPay;
      $('nm-payment-method').value = state.nmPaymentMethod;
      document.querySelectorAll('[data-nm-pay]').forEach((b) => {
        b.classList.toggle('selected', b.dataset.nmPay === state.nmPaymentMethod);
      });
    });
  });
  $('form-new-member').addEventListener('submit', handleNewMemberSubmit);
  $('btn-cred-download').addEventListener('click', downloadCurrentCredential);

  // --- VISTA 3: DIRECTORIO Y RENOVACIONES ---
  $('members-search').addEventListener('input', (e) => {
    state.memberSearchQuery = e.target.value;
    renderMembersView();
  });
  $('btn-go-new-member').addEventListener('click', () => navigateTo('new-member'));
  document.querySelectorAll('.member-filter-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.memberFilter = btn.dataset.memberFilter;
      document.querySelectorAll('.member-filter-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.memberFilter === state.memberFilter);
      });
      renderMembersView();
    });
  });
  $('members-list').addEventListener('click', (e) => {
    const renewBtn = e.target.closest('[data-action-renew]');
    if (renewBtn) {
      const m = state.members.find((x) => x.id === renewBtn.dataset.actionRenew);
      if (m) openRenewModal(m);
      return;
    }
    const credBtn = e.target.closest('[data-action-cred]');
    if (credBtn) {
      const m = state.members.find((x) => x.id === credBtn.dataset.actionCred);
      if (m) openCredentialModal(m);
    }
  });
  $('renew-plans-grid').addEventListener('click', (e) => {
    const card = e.target.closest('.renew-plan-option');
    if (!card) return;
    state.renewPlanId = card.dataset.renewPlan;
    document.querySelectorAll('.renew-plan-option').forEach((el) => {
      el.classList.toggle('selected', el.dataset.renewPlan === state.renewPlanId);
    });
    updateRenewPreview();
  });
  document.querySelectorAll('.renew-pay-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.renewPaymentMethod = btn.dataset.renewPay;
      document.querySelectorAll('.renew-pay-btn').forEach((b) => {
        b.classList.toggle('selected', b.dataset.renewPay === state.renewPaymentMethod);
      });
    });
  });
  $('btn-confirm-renew').addEventListener('click', confirmRenewal);

  // --- VISTA 4: POS ---
  $('pos-products-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pos-add]');
    if (btn && !btn.disabled) {
      addToPosCart(btn.dataset.posAdd);
    }
  });
  $('pos-cart-items').addEventListener('click', (e) => {
    const dec = e.target.closest('[data-cart-dec]');
    if (dec) {
      updatePosCartQty(dec.dataset.cartDec, -1);
      return;
    }
    const inc = e.target.closest('[data-cart-inc]');
    if (inc) {
      updatePosCartQty(inc.dataset.cartInc, 1);
    }
  });
  $('btn-pos-clear').addEventListener('click', () => {
    state.posCart = [];
    renderPosView();
  });
  document.querySelectorAll('.pos-pay-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.posPaymentMethod = btn.dataset.posPay;
      document.querySelectorAll('.pos-pay-btn').forEach((b) => {
        b.classList.toggle('selected', b.dataset.posPay === state.posPaymentMethod);
      });
    });
  });
  $('btn-pos-checkout').addEventListener('click', handlePosCheckout);

  // --- VISTA 5: CAJA Y CORTES ---
  $('btn-open-expense-modal').addEventListener('click', () => {
    $('form-expense').reset();
    openModal('modal-expense');
  });
  $('form-expense').addEventListener('submit', handleExpenseSubmit);
  $('btn-open-cut-modal').addEventListener('click', openShiftCutModal);
  $('cut-counted-cash').addEventListener('input', updateShiftCutDifference);
  $('form-shift-cut').addEventListener('submit', handleShiftCutSubmit);
  document.querySelectorAll('.cash-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchCashTab(btn.dataset.cashTab));
  });
  $('cash-movements-list').addEventListener('click', (e) => {
    const voidBtn = e.target.closest('[data-action-void]');
    if (voidBtn) {
      openVoidModal(voidBtn.dataset.actionVoid);
    }
  });
  $('form-void').addEventListener('submit', handleVoidSubmit);

  // --- VISTA 6: ADMIN ---
  document.querySelectorAll('.admin-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchAdminTab(btn.dataset.adminTab));
  });
  document.querySelectorAll('.period-btn').forEach((btn) => {
    btn.addEventListener('click', () => setReportPeriod(btn.dataset.period));
  });
  $('btn-report-apply').addEventListener('click', () => {
    document.querySelectorAll('.period-btn').forEach((b) => b.classList.remove('active'));
    renderFinancialReports();
  });

  // Admin Productos
  $('btn-admin-add-product').addEventListener('click', () => openProductModal(null));
  $('form-product').addEventListener('submit', handleProductSubmit);
  $('admin-products-list').addEventListener('click', async (e) => {
    const restockBtn = e.target.closest('[data-prod-restock]');
    if (restockBtn) {
      await handleQuickRestock(restockBtn.dataset.prodRestock);
      return;
    }
    const editBtn = e.target.closest('[data-prod-edit]');
    if (editBtn) {
      const p = state.products.find((x) => x.id === editBtn.dataset.prodEdit);
      if (p) openProductModal(p);
      return;
    }
    const toggleBtn = e.target.closest('[data-prod-toggle]');
    if (toggleBtn) {
      try {
        await db.toggleProductActive(toggleBtn.dataset.prodToggle);
        await refreshCoreCaches();
        renderAdminInventory();
        showToast('Estado del producto actualizado.', 'info');
      } catch (err) {
        showToast(err.message || 'Error al actualizar producto.', 'error');
      }
    }
  });

  // Admin Planes
  $('btn-admin-add-plan').addEventListener('click', () => openPlanModal(null));
  $('form-plan').addEventListener('submit', handlePlanSubmit);
  $('admin-plans-list').addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-plan-edit]');
    if (editBtn) {
      const p = state.plans.find((x) => x.id === editBtn.dataset.planEdit);
      if (p) openPlanModal(p);
      return;
    }
    const toggleBtn = e.target.closest('[data-plan-toggle]');
    if (toggleBtn) {
      try {
        await db.togglePlanActive(toggleBtn.dataset.planToggle);
        await refreshCoreCaches();
        renderAdminPlans();
        showToast('Estado del plan actualizado.', 'info');
      } catch (err) {
        showToast(err.message || 'Error al actualizar plan.', 'error');
      }
    }
  });

  // Admin Sistema y Respaldos
  $('form-gym-config').addEventListener('submit', handleGymConfigSubmit);
  $('btn-export-csv').addEventListener('click', handleExportCSV);
  $('btn-export-json').addEventListener('click', handleExportJSON);
  $('input-import-json').addEventListener('change', handleImportJSON);
  $('btn-restore-demo').addEventListener('click', handleRestoreDemo);
  $('btn-wipe-production').addEventListener('click', handleWipeProduction);

  // Teclado Global: Lector QR HID + Atajos PIN + Escape
  window.addEventListener('keydown', (event) => {
    // Soporte de teclado físico cuando el modal de PIN está abierto
    if (!$('modal-pin').classList.contains('hidden')) {
      if (/^[0-9]$/.test(event.key) && state.pinBuffer.length < 6) {
        event.preventDefault();
        state.pinBuffer += event.key;
        updatePinDisplay();
        return;
      }
      if (event.key === 'Backspace') {
        event.preventDefault();
        state.pinBuffer = state.pinBuffer.slice(0, -1);
        updatePinDisplay();
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        validatePinSubmit();
        return;
      }
      if (event.key === 'Escape') {
        state.pendingViewAfterPin = null;
        closeModal('modal-pin');
        return;
      }
    }

    if (event.key === 'Escape') {
      if (!$('checkin-result-overlay').classList.contains('hidden')) {
        closeTrafficOverlay();
        return;
      }
      [
        'modal-renew',
        'modal-credential',
        'modal-expense',
        'modal-void',
        'modal-shift-cut',
        'modal-product',
        'modal-plan'
      ].forEach(closeModal);
      return;
    }

    handleGlobalHidKeydown(event);
  });
}

async function initApp() {
  try {
    await db.init();
    await refreshCoreCaches();
    updateRoleUI();
    bindEvents();
    await navigateTo('checkin');
  } catch (err) {
    console.error('[GymOS Init Error]', err);
    showToast(
      err?.message || 'Error crítico al inicializar IndexedDB. Recarga la página.',
      'error'
    );
  }
}

document.addEventListener('DOMContentLoaded', initApp);