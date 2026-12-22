/**
 * js/db.js
 * Capa de persistencia IndexedDB encapsulada bajo el Patrón Repository.
 * Base de datos: GymPOS_DB v1 (7 Object Stores).
 *
 * NOTA DE ARQUITECTURA (FASE 2 -> SUPABASE):
 * Toda la interfaz (js/app.js) consume exclusivamente los métodos asíncronos
 * públicos de este repositorio. Para migrar a Supabase, basta reemplazar la
 * implementación interna de esta clase manteniendo las mismas firmas.
 */

import {
  generateUUID,
  getTodayISO,
  addDaysToISO,
  calculateRenewalExpiry,
  generateAvatarDataURL,
  toLocalISODate
} from './utils.js';

const DB_NAME = 'GymPOS_DB';
const DB_VERSION = 1;

export const STORE_NAMES = [
  'members',
  'plans',
  'products',
  'transactions',
  'checkins',
  'shift_cuts',
  'settings'
];

const DEFAULT_CONFIG = {
  key: 'gymConfig',
  gymName: 'IRON PULSE GYM',
  adminPin: '1234',
  seeded: true
};

/**
 * Envuelve un IDBRequest en una Promesa estándar.
 * @param {IDBRequest} request
 * @returns {Promise<any>}
 */
function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error || new Error('Error en operación de IndexedDB.'));
  });
}

/**
 * Espera la finalización o fallo de una IDBTransaction.
 * @param {IDBTransaction} tx
 * @returns {Promise<void>}
 */
function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Error en transacción de IndexedDB.'));
    tx.onabort = () => reject(tx.error || new Error('Transacción abortada en IndexedDB.'));
  });
}

/**
 * Construye un timestamp ISO local para un desplazamiento en días y hora específica.
 */
function makePastTimestamp(daysAgo, hour = 10, minute = 0) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hour, minute, Math.floor(Math.random() * 50), 0);
  return d.toISOString();
}

export class GymRepository {
  constructor() {
    /** @type {IDBDatabase | null} */
    this.db = null;
  }

  /**
   * Abre (o crea) GymPOS_DB v1 con las 7 tiendas definidas.
   * Si es la primera ejecución con base vacía, precarga automáticamente los datos demo.
   * @returns {Promise<void>}
   */
  async init() {
    if (!('indexedDB' in window)) {
      throw new Error(
        'Este navegador no soporta IndexedDB. Usa Chrome, Edge, Safari o Firefox actualizado.'
      );
    }

    if (!this.db) {
      this.db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);

        req.onupgradeneeded = (event) => {
          const db = event.target.result;

          // 1. members
          if (!db.objectStoreNames.contains('members')) {
            const store = db.createObjectStore('members', { keyPath: 'id' });
            store.createIndex('phone', 'phone', { unique: false });
            store.createIndex('name', 'name', { unique: false });
            store.createIndex('expiresAt', 'expiresAt', { unique: false });
          }

          // 2. plans
          if (!db.objectStoreNames.contains('plans')) {
            const store = db.createObjectStore('plans', { keyPath: 'id' });
            store.createIndex('active', 'active', { unique: false });
          }

          // 3. products
          if (!db.objectStoreNames.contains('products')) {
            const store = db.createObjectStore('products', { keyPath: 'id' });
            store.createIndex('active', 'active', { unique: false });
          }

          // 4. transactions
          if (!db.objectStoreNames.contains('transactions')) {
            const store = db.createObjectStore('transactions', { keyPath: 'id' });
            store.createIndex('createdAt', 'createdAt', { unique: false });
            store.createIndex('type', 'type', { unique: false });
            store.createIndex('shiftCutId', 'shiftCutId', { unique: false });
          }

          // 5. checkins
          if (!db.objectStoreNames.contains('checkins')) {
            const store = db.createObjectStore('checkins', { keyPath: 'id' });
            store.createIndex('memberId', 'memberId', { unique: false });
            store.createIndex('timestamp', 'timestamp', { unique: false });
          }

          // 6. shift_cuts
          if (!db.objectStoreNames.contains('shift_cuts')) {
            const store = db.createObjectStore('shift_cuts', { keyPath: 'id' });
            store.createIndex('createdAt', 'createdAt', { unique: false });
          }

          // 7. settings
          if (!db.objectStoreNames.contains('settings')) {
            db.createObjectStore('settings', { keyPath: 'key' });
          }
        };

        req.onsuccess = () => resolve(req.result);
        req.onerror = () =>
          reject(
            req.error ||
              new Error(
                'No se pudo abrir IndexedDB. Verifica que no estés en modo privado restrictivo.'
              )
          );
        req.onblocked = () =>
          reject(new Error('Base de datos bloqueada por otra pestaña abierta. Ciérrala y recarga.'));
      });
    }

    // Verificar si requiere precarga inicial (primera vez con base vacía)
    const config = await this._get('settings', 'gymConfig');
    if (!config) {
      await this.seedDemoData();
    }
  }

  /* =========================================================
     HELPERS INTERNOS DE INDEXEDDB
  ========================================================== */

  _ensureDB() {
    if (!this.db) {
      throw new Error('Repositorio no inicializado. Ejecuta db.init() primero.');
    }
    return this.db;
  }

  async _get(storeName, key) {
    const db = this._ensureDB();
    const tx = db.transaction(storeName, 'readonly');
    return requestToPromise(tx.objectStore(storeName).get(key));
  }

  async _getAll(storeName) {
    const db = this._ensureDB();
    const tx = db.transaction(storeName, 'readonly');
    return requestToPromise(tx.objectStore(storeName).getAll());
  }

  async _put(storeName, record) {
    const db = this._ensureDB();
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(record);
    await transactionDone(tx);
    return record;
  }

  async _bulkReplace(storeMap) {
    const db = this._ensureDB();
    const names = Object.keys(storeMap);
    const tx = db.transaction(names, 'readwrite');
    for (const storeName of names) {
      const store = tx.objectStore(storeName);
      store.clear();
      const rows = storeMap[storeName] || [];
      for (const item of rows) {
        store.put(item);
      }
    }
    await transactionDone(tx);
  }

  /* =========================================================
     CONFIGURACIÓN (settings)
  ========================================================== */

  async getConfig() {
    const cfg = await this._get('settings', 'gymConfig');
    return { ...DEFAULT_CONFIG, ...(cfg || {}) };
  }

  async saveConfig(partialConfig) {
    const current = await this.getConfig();
    const updated = {
      ...current,
      ...partialConfig,
      key: 'gymConfig'
    };
    return this._put('settings', updated);
  }

  /* =========================================================
     PLANES DE MEMBRESÍA (plans)
  ========================================================== */

  async getPlans(onlyActive = false) {
    const plans = await this._getAll('plans');
    const filtered = onlyActive ? plans.filter((p) => p.active !== false) : plans;
    return filtered.sort((a, b) => Number(a.price) - Number(b.price));
  }

  async savePlan(plan) {
    const record = {
      id: plan.id || generateUUID(),
      name: String(plan.name || '').trim(),
      days: Math.max(1, parseInt(plan.days, 10) || 30),
      price: Math.max(1, Number(plan.price) || 0),
      active: plan.active !== false
    };
    if (!record.name) throw new Error('El nombre del plan es obligatorio.');
    return this._put('plans', record);
  }

  async togglePlanActive(planId) {
    const existing = await this._get('plans', planId);
    if (!existing) throw new Error('Plan no encontrado.');
    existing.active = existing.active === false;
    return this._put('plans', existing);
  }

  /* =========================================================
     CLIENTES (members)
  ========================================================== */

  async getMembers() {
    const members = await this._getAll('members');
    return members.sort((a, b) => a.name.localeCompare(b.name, 'es'));
  }

  async getMemberById(id) {
    if (!id) return null;
    return (await this._get('members', id)) || null;
  }

  async saveMember(member) {
    const record = {
      id: member.id || generateUUID(),
      name: String(member.name || '').trim(),
      phone: String(member.phone || '').trim(),
      photo: member.photo || generateAvatarDataURL(member.name || 'Socio'),
      planId: member.planId || null,
      planName: member.planName || '',
      expiresAt: member.expiresAt || getTodayISO(),
      createdAt: member.createdAt || new Date().toISOString(),
      lastCheckInAt: member.lastCheckInAt || null
    };
    if (!record.name) throw new Error('El nombre del cliente es obligatorio.');
    return this._put('members', record);
  }

  /**
   * Alta de nuevo cliente + cobro automático de membresía en caja (transacción atómica).
   */
  async registerNewMember({ name, phone, photo, plan, paymentMethod }) {
    if (!name || !name.trim()) throw new Error('Ingresa el nombre completo del cliente.');
    if (!phone || phone.replace(/\D/g, '').length < 8) {
      throw new Error('Ingresa un teléfono válido (al menos 8 dígitos).');
    }
    if (!plan || !plan.id) throw new Error('Selecciona un plan de membresía.');

    const nowISO = new Date().toISOString();
    const todayISO = getTodayISO();
    const memberId = generateUUID();

    const member = {
      id: memberId,
      name: name.trim(),
      phone: phone.trim(),
      photo: photo || generateAvatarDataURL(name.trim()),
      planId: plan.id,
      planName: plan.name,
      expiresAt: addDaysToISO(todayISO, plan.days),
      createdAt: nowISO,
      lastCheckInAt: null
    };

    const transaction = {
      id: generateUUID(),
      type: 'membership',
      category: 'Membresía',
      concept: `Inscripción: ${plan.name} — ${member.name}`,
      amount: Number(plan.price),
      paymentMethod: paymentMethod || 'Efectivo',
      memberId: member.id,
      items: [{ name: plan.name, qty: 1, price: Number(plan.price) }],
      createdAt: nowISO,
      shiftCutId: null,
      voided: false,
      voidReason: null,
      refTxId: null
    };

    const db = this._ensureDB();
    const tx = db.transaction(['members', 'transactions'], 'readwrite');
    tx.objectStore('members').put(member);
    tx.objectStore('transactions').put(transaction);
    await transactionDone(tx);

    return { member, transaction };
  }

  /**
   * Renueva un cliente existente en 2 toques sumando días según vigencia y registrando en caja.
   */
  async renewMember({ memberId, plan, paymentMethod }) {
    const member = await this.getMemberById(memberId);
    if (!member) throw new Error('Cliente no encontrado.');
    if (!plan || !plan.id) throw new Error('Selecciona un plan para renovar.');

    const newExpiresAt = calculateRenewalExpiry(member.expiresAt, plan.days);
    const updatedMember = {
      ...member,
      planId: plan.id,
      planName: plan.name,
      expiresAt: newExpiresAt
    };

    const transaction = {
      id: generateUUID(),
      type: 'membership',
      category: 'Membresía',
      concept: `Renovación: ${plan.name} — ${member.name}`,
      amount: Number(plan.price),
      paymentMethod: paymentMethod || 'Efectivo',
      memberId: member.id,
      items: [{ name: plan.name, qty: 1, price: Number(plan.price) }],
      createdAt: new Date().toISOString(),
      shiftCutId: null,
      voided: false,
      voidReason: null,
      refTxId: null
    };

    const db = this._ensureDB();
    const tx = db.transaction(['members', 'transactions'], 'readwrite');
    tx.objectStore('members').put(updatedMember);
    tx.objectStore('transactions').put(transaction);
    await transactionDone(tx);

    return { member: updatedMember, transaction };
  }

  /* =========================================================
     PRODUCTOS E INVENTARIO POS (products)
  ========================================================== */

  async getProducts(onlyActive = false) {
    const products = await this._getAll('products');
    const filtered = onlyActive ? products.filter((p) => p.active !== false) : products;
    return filtered.sort((a, b) => a.name.localeCompare(b.name, 'es'));
  }

  async getProductById(id) {
    return (await this._get('products', id)) || null;
  }

  async saveProduct(product) {
    const record = {
      id: product.id || generateUUID(),
      name: String(product.name || '').trim(),
      price: Math.max(0.5, Number(product.price) || 0),
      stock: Math.max(0, parseInt(product.stock, 10) || 0),
      minStock: Math.max(0, parseInt(product.minStock, 10) || 0),
      trackStock: product.trackStock !== false,
      active: product.active !== false
    };
    if (!record.name) throw new Error('El nombre del producto es obligatorio.');
    return this._put('products', record);
  }

  async restockProduct(productId, addQty) {
    const qty = parseInt(addQty, 10);
    if (!Number.isFinite(qty) || qty === 0) {
      throw new Error('Ingresa una cantidad válida para ajustar stock.');
    }
    const product = await this._get('products', productId);
    if (!product) throw new Error('Producto no encontrado.');
    product.stock = Math.max(0, Number(product.stock || 0) + qty);
    return this._put('products', product);
  }

  async toggleProductActive(productId) {
    const product = await this._get('products', productId);
    if (!product) throw new Error('Producto no encontrado.');
    product.active = product.active === false;
    return this._put('products', product);
  }

  /**
   * Registra una venta POS y descuenta stock automáticamente en una sola transacción.
   * @param {{ items: Array<{productId: string, qty: number}>, paymentMethod: string }} payload
   */
  async recordPosSale({ items, paymentMethod }) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('El carrito está vacío.');
    }

    const db = this._ensureDB();
    const productsToUpdate = [];
    const lineItems = [];
    let total = 0;

    // Validar existencias antes de confirmar escritura
    for (const item of items) {
      const prod = await this.getProductById(item.productId);
      if (!prod) throw new Error('Uno de los productos del carrito ya no existe.');
      const qty = Math.max(1, parseInt(item.qty, 10) || 1);

      if (prod.trackStock && prod.stock < qty) {
        throw new Error(`Stock insuficiente para "${prod.name}" (disponible: ${prod.stock}).`);
      }

      const updatedProd = {
        ...prod,
        stock: prod.trackStock ? prod.stock - qty : prod.stock
      };
      productsToUpdate.push(updatedProd);
      lineItems.push({
        productId: prod.id,
        name: prod.name,
        qty,
        price: Number(prod.price)
      });
      total += Number(prod.price) * qty;
    }

    const conceptSummary = lineItems.map((i) => `${i.qty}x ${i.name}`).join(', ');
    const transaction = {
      id: generateUUID(),
      type: 'pos',
      category: 'Inventario / POS',
      concept: `Venta POS: ${conceptSummary}`,
      amount: Number(total.toFixed(2)),
      paymentMethod: paymentMethod || 'Efectivo',
      memberId: null,
      items: lineItems,
      createdAt: new Date().toISOString(),
      shiftCutId: null,
      voided: false,
      voidReason: null,
      refTxId: null
    };

    const tx = db.transaction(['products', 'transactions'], 'readwrite');
    const prodStore = tx.objectStore('products');
    for (const p of productsToUpdate) {
      prodStore.put(p);
    }
    tx.objectStore('transactions').put(transaction);
    await transactionDone(tx);

    return { transaction, updatedProducts: productsToUpdate };
  }

  /* =========================================================
     TRANSACCIONES, GASTOS Y ANULACIONES (transactions)
  ========================================================== */

  async getTransactions() {
    const txs = await this._getAll('transactions');
    return txs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  async getOpenShiftTransactions() {
    const all = await this.getTransactions();
    return all.filter((tx) => tx.shiftCutId === null || tx.shiftCutId === undefined);
  }

  async recordTransaction(txData) {
    const record = {
      id: txData.id || generateUUID(),
      type: txData.type || 'pos',
      category: txData.category || 'General',
      concept: String(txData.concept || '').trim(),
      amount: Number(txData.amount || 0),
      paymentMethod: txData.paymentMethod || 'Efectivo',
      memberId: txData.memberId || null,
      items: txData.items || [],
      createdAt: txData.createdAt || new Date().toISOString(),
      shiftCutId: txData.shiftCutId ?? null,
      voided: Boolean(txData.voided),
      voidReason: txData.voidReason || null,
      refTxId: txData.refTxId || null
    };
    return this._put('transactions', record);
  }

  async recordExpense({ concept, amount }) {
    const cleanConcept = String(concept || '').trim();
    const numericAmount = Math.abs(Number(amount));
    if (!cleanConcept) throw new Error('El concepto del gasto es obligatorio.');
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new Error('Ingresa un monto mayor a cero.');
    }

    return this.recordTransaction({
      type: 'expense',
      category: 'Gasto Caja',
      concept: `Gasto: ${cleanConcept}`,
      amount: -Number(numericAmount.toFixed(2)),
      paymentMethod: 'Efectivo'
    });
  }

  /**
   * Anula un movimiento sin borrarlo ni alterarlo (auditoría estricta).
   * Crea un contra-asiento ('cancellation') y reintegra inventario si era venta POS.
   */
  async voidTransaction(txId, reason) {
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 5) {
      throw new Error('Debes indicar un motivo de anulación (mínimo 5 caracteres).');
    }

    const original = await this._get('transactions', txId);
    if (!original) throw new Error('Movimiento no encontrado.');
    if (original.voided) throw new Error('Este movimiento ya fue anulado anteriormente.');
    if (original.type === 'cancellation') {
      throw new Error('No se puede anular un movimiento de cancelación.');
    }

    const updatedOriginal = {
      ...original,
      voided: true,
      voidReason: cleanReason
    };

    const cancellationTx = {
      id: generateUUID(),
      type: 'cancellation',
      category: original.category,
      concept: `ANULACIÓN: ${original.concept} — Motivo: ${cleanReason}`,
      amount: Number((-original.amount).toFixed(2)),
      paymentMethod: original.paymentMethod,
      memberId: original.memberId || null,
      items: original.items || [],
      createdAt: new Date().toISOString(),
      shiftCutId: null,
      voided: false,
      voidReason: cleanReason,
      refTxId: original.id
    };

    // Preparar devolución de stock si se anula una venta POS
    const productsToRestore = [];
    if (original.type === 'pos' && Array.isArray(original.items)) {
      for (const item of original.items) {
        if (item.productId) {
          const prod = await this.getProductById(item.productId);
          if (prod && prod.trackStock) {
            productsToRestore.push({
              ...prod,
              stock: Number(prod.stock || 0) + Number(item.qty || 0)
            });
          }
        }
      }
    }

    const db = this._ensureDB();
    const tx = db.transaction(['transactions', 'products'], 'readwrite');
    const txStore = tx.objectStore('transactions');
    txStore.put(updatedOriginal);
    txStore.put(cancellationTx);

    const prodStore = tx.objectStore('products');
    for (const p of productsToRestore) {
      prodStore.put(p);
    }
    await transactionDone(tx);

    return { original: updatedOriginal, cancellation: cancellationTx };
  }

  /* =========================================================
     ACCESOS Y ANTI-PASSBACK (checkins)
  ========================================================== */

  async getCheckIns(limit = 100) {
    const rows = await this._getAll('checkins');
    rows.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    return limit ? rows.slice(0, limit) : rows;
  }

  async getTodayCheckIns() {
    const today = getTodayISO();
    const rows = await this.getCheckIns(300);
    return rows.filter((c) => toLocalISODate(new Date(c.timestamp)) === today);
  }

  async getLastValidCheckIn(memberId) {
    const db = this._ensureDB();
    const tx = db.transaction('checkins', 'readonly');
    const index = tx.objectStore('checkins').index('memberId');
    const list = await requestToPromise(index.getAll(memberId));
    const valid = list
      .filter((c) => c.status === 'granted' || c.status === 'warning')
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    return valid[0] || null;
  }

  async recordCheckIn({ memberId, memberName, status, method }) {
    const record = {
      id: generateUUID(),
      memberId,
      memberName,
      status, // 'granted' | 'warning' | 'denied_expired' | 'denied_antipassback'
      method: method || 'camera', // 'camera' | 'hid' | 'manual'
      timestamp: new Date().toISOString()
    };

    const db = this._ensureDB();
    const tx = db.transaction(['checkins', 'members'], 'readwrite');
    tx.objectStore('checkins').put(record);

    if (status === 'granted' || status === 'warning') {
      const memberStore = tx.objectStore('members');
      const member = await requestToPromise(memberStore.get(memberId));
      if (member) {
        member.lastCheckInAt = record.timestamp;
        memberStore.put(member);
      }
    }

    await transactionDone(tx);
    return record;
  }

  /* =========================================================
     CORTES DE TURNO (shift_cuts)
  ========================================================== */

  async getShiftCuts() {
    const cuts = await this._getAll('shift_cuts');
    return cuts.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  async getCurrentShiftSummary() {
    const openTxs = await this.getOpenShiftTransactions();

    let cashIncome = 0;
    let digitalIncome = 0;
    let cashExpenses = 0;
    let cashCancellations = 0;
    let digitalCancellations = 0;

    for (const tx of openTxs) {
      const amt = Number(tx.amount || 0);
      const isCash = tx.paymentMethod === 'Efectivo';

      if (tx.type === 'membership' || tx.type === 'pos') {
        if (isCash) cashIncome += amt;
        else digitalIncome += amt;
      } else if (tx.type === 'expense') {
        cashExpenses += Math.abs(amt);
      } else if (tx.type === 'cancellation') {
        if (isCash) cashCancellations += amt;
        else digitalCancellations += amt;
      }
    }

    const expectedCash = Number((cashIncome - cashExpenses + cashCancellations).toFixed(2));
    const netDigital = Number((digitalIncome + digitalCancellations).toFixed(2));

    return {
      cashIncome: Number(cashIncome.toFixed(2)),
      digitalIncome: netDigital,
      cashExpenses: Number(cashExpenses.toFixed(2)),
      cashCancellations: Number(cashCancellations.toFixed(2)),
      expectedCash,
      transactionCount: openTxs.length,
      transactions: openTxs
    };
  }

  async closeShiftCut({ countedCash, notes }) {
    const counted = Number(countedCash);
    if (!Number.isFinite(counted) || counted < 0) {
      throw new Error('Captura el efectivo físico contado en cajón (0 o mayor).');
    }

    const summary = await this.getCurrentShiftSummary();
    if (summary.transactionCount === 0) {
      throw new Error('No hay movimientos abiertos en este turno para realizar un corte.');
    }

    const cut = {
      id: generateUUID(),
      createdAt: new Date().toISOString(),
      cashIncome: summary.cashIncome,
      digitalIncome: summary.digitalIncome,
      cashExpenses: summary.cashExpenses,
      cashCancellations: summary.cashCancellations,
      expectedCash: summary.expectedCash,
      countedCash: Number(counted.toFixed(2)),
      difference: Number((counted - summary.expectedCash).toFixed(2)),
      notes: String(notes || '').trim(),
      transactionCount: summary.transactionCount
    };

    const db = this._ensureDB();
    const tx = db.transaction(['shift_cuts', 'transactions'], 'readwrite');
    tx.objectStore('shift_cuts').put(cut);

    const txStore = tx.objectStore('transactions');
    for (const item of summary.transactions) {
      txStore.put({ ...item, shiftCutId: cut.id });
    }

    await transactionDone(tx);
    return cut;
  }

  /* =========================================================
     EXPORTACIÓN E IMPORTACIÓN DE RESPALDO JSON
  ========================================================== */

  async exportAllData() {
    const stores = {};
    for (const name of STORE_NAMES) {
      stores[name] = await this._getAll(name);
    }
    return {
      app: 'GymOS',
      schemaVersion: DB_VERSION,
      exportedAt: new Date().toISOString(),
      stores
    };
  }

  async importAllData(payload) {
    if (!payload || typeof payload !== 'object' || !payload.stores) {
      throw new Error('El archivo JSON no corresponde a un respaldo válido de GymOS.');
    }

    const normalized = {};
    for (const name of STORE_NAMES) {
      if (!Array.isArray(payload.stores[name])) {
        throw new Error(`Respaldo incompleto: falta la tienda "${name}".`);
      }
      normalized[name] = payload.stores[name];
    }

    // Garantizar que exista gymConfig tras importar
    if (!normalized.settings.some((s) => s.key === 'gymConfig')) {
      normalized.settings.push({ ...DEFAULT_CONFIG });
    }

    await this._bulkReplace(normalized);
  }

  /* =========================================================
     VACIAR BASE PARA USO REAL (PRODUCCIÓN)
  ========================================================== */

  async wipeForProduction() {
    const currentConfig = await this.getConfig();
    const starterPlans = [
      { id: generateUUID(), name: 'Mensualidad', days: 30, price: 550, active: true },
      { id: generateUUID(), name: 'Quincena', days: 15, price: 320, active: true },
      { id: generateUUID(), name: 'Estudiante', days: 30, price: 420, active: true },
      { id: generateUUID(), name: 'Semestral', days: 180, price: 2800, active: true }
    ];
    const starterProducts = [
      { id: generateUUID(), name: 'Visita diaria', price: 65, stock: 0, minStock: 0, trackStock: false, active: true },
      { id: generateUUID(), name: 'Agua 1L', price: 20, stock: 24, minStock: 8, trackStock: true, active: true },
      { id: generateUUID(), name: 'Proteína (scoop)', price: 45, stock: 20, minStock: 6, trackStock: true, active: true },
      { id: generateUUID(), name: 'Bebida energética', price: 42, stock: 12, minStock: 5, trackStock: true, active: true },
      { id: generateUUID(), name: 'Candado', price: 95, stock: 10, minStock: 3, trackStock: true, active: true },
      { id: generateUUID(), name: 'Toalla', price: 120, stock: 10, minStock: 3, trackStock: true, active: true }
    ];

    await this._bulkReplace({
      members: [],
      plans: starterPlans,
      products: starterProducts,
      transactions: [],
      checkins: [],
      shift_cuts: [],
      settings: [{ ...currentConfig, key: 'gymConfig', seeded: true }]
    });
  }

  /* =========================================================
     DATOS DEMO REALISTAS (ÚLTIMOS 3 MESES)
  ========================================================== */

  async seedDemoData() {
    const todayISO = getTodayISO();

    // 1. Planes de membresía
    const planMensual = { id: generateUUID(), name: 'Mensualidad', days: 30, price: 550, active: true };
    const planQuincena = { id: generateUUID(), name: 'Quincena', days: 15, price: 320, active: true };
    const planEstudiante = { id: generateUUID(), name: 'Estudiante', days: 30, price: 420, active: true };
    const planSemestral = { id: generateUUID(), name: 'Semestral', days: 180, price: 2800, active: true };
    const plans = [planMensual, planQuincena, planEstudiante, planSemestral];

    // 2. Productos POS (2 intencionalmente bajo mínimo para demostrar alerta visual)
    const prodVisita = { id: generateUUID(), name: 'Visita diaria', price: 65, stock: 0, minStock: 0, trackStock: false, active: true };
    const prodAgua = { id: generateUUID(), name: 'Agua 1L', price: 20, stock: 28, minStock: 10, trackStock: true, active: true };
    const prodProteina = { id: generateUUID(), name: 'Proteína (scoop)', price: 45, stock: 18, minStock: 8, trackStock: true, active: true };
    const prodEnergetica = { id: generateUUID(), name: 'Bebida energética', price: 42, stock: 4, minStock: 8, trackStock: true, active: true };
    const prodCandado = { id: generateUUID(), name: 'Candado', price: 95, stock: 9, minStock: 4, trackStock: true, active: true };
    const prodToalla = { id: generateUUID(), name: 'Toalla', price: 120, stock: 3, minStock: 5, trackStock: true, active: true };
    const products = [prodVisita, prodAgua, prodProteina, prodEnergetica, prodCandado, prodToalla];

    // 3. 12 Clientes realistas (6 activos, 3 por vencer en 1-2 días, 3 vencidos)
    const memberSpecs = [
      { name: 'Valeria Mendoza Ríos', phone: '4431182940', plan: planMensual, daysOffset: 24, createdDaysAgo: 68, color: '#059669' },
      { name: 'Carlos Eduardo Ramírez', phone: '4432904411', plan: planSemestral, daysOffset: 132, createdDaysAgo: 78, color: '#0284c7' },
      { name: 'Sofía Hernández Cruz', phone: '4435128832', plan: planEstudiante, daysOffset: 17, createdDaysAgo: 45, color: '#7c3aed' },
      { name: 'Diego Alejandro Torres', phone: '4436771029', plan: planMensual, daysOffset: 11, createdDaysAgo: 82, color: '#0d9488' },
      { name: 'Fernanda López Salgado', phone: '4433409918', plan: planMensual, daysOffset: 28, createdDaysAgo: 62, color: '#e11d48' },
      { name: 'Luis Ángel Morales', phone: '4438192204', plan: planQuincena, daysOffset: 9, createdDaysAgo: 35, color: '#4f46e5' },
      // Por vencer (AMARILLO: 1 a 3 días)
      { name: 'Andrea Jiménez Vega', phone: '4439021145', plan: planMensual, daysOffset: 2, createdDaysAgo: 88, color: '#d97706' },
      { name: 'Jorge Iván Castillo', phone: '4434517782', plan: planEstudiante, daysOffset: 2, createdDaysAgo: 58, color: '#ea580c' },
      { name: 'Paola Sánchez Duarte', phone: '4437283309', plan: planQuincena, daysOffset: 1, createdDaysAgo: 44, color: '#0891b2' },
      // Vencidos (ROJO)
      { name: 'Roberto Navarro Peña', phone: '4432098871', plan: planMensual, daysOffset: -2, createdDaysAgo: 92, color: '#be123c' },
      { name: 'Daniela Ortiz Chávez', phone: '4436154420', plan: planQuincena, daysOffset: -7, createdDaysAgo: 54, color: '#6d28d9' },
      { name: 'Miguel Ángel Paredes', phone: '4438841290', plan: planMensual, daysOffset: -15, createdDaysAgo: 85, color: '#334155' }
    ];

    const members = memberSpecs.map((spec) => ({
      id: generateUUID(),
      name: spec.name,
      phone: spec.phone,
      photo: generateAvatarDataURL(spec.name, spec.color),
      planId: spec.plan.id,
      planName: spec.plan.name,
      expiresAt: addDaysToISO(todayISO, spec.daysOffset),
      createdAt: makePastTimestamp(spec.createdDaysAgo, 9, 15),
      lastCheckInAt: null
    }));

    // 4. Movimientos financieros históricos de los últimos 90 días + Cortes históricos
    const transactions = [];
    const shiftCuts = [];
    const paymentMethods = ['Efectivo', 'Efectivo', 'Transferencia', 'Tarjeta'];
    const expenseConcepts = [
      { concept: 'Garrafones de agua (4 pzas)', amount: 120 },
      { concept: 'Artículos de limpieza y cloro', amount: 185 },
      { concept: 'Papel higiénico y sanitas', amount: 210 },
      { concept: 'Mantenimiento poleas / lubricante', amount: 340 },
      { concept: 'Café y vasos recepción', amount: 145 },
      { concept: 'Focos LED vestidores', amount: 260 }
    ];

    // Generar histórico de días 88 atrás hasta ayer (cerrado en cortes semanales/diarios)
    let cutBucketTxs = [];
    for (let daysAgo = 88; daysAgo >= 1; daysAgo -= 1) {
      // 1 a 2 cobros de membresía cada 2-3 días
      if (daysAgo % 2 === 0 || daysAgo % 5 === 0) {
        const m = members[(daysAgo * 3) % members.length];
        const plan = plans[(daysAgo + 1) % plans.length];
        const pay = paymentMethods[daysAgo % paymentMethods.length];
        cutBucketTxs.push({
          id: generateUUID(),
          type: 'membership',
          category: 'Membresía',
          concept: `Renovación: ${plan.name} — ${m.name}`,
          amount: plan.price,
          paymentMethod: pay,
          memberId: m.id,
          items: [{ name: plan.name, qty: 1, price: plan.price }],
          createdAt: makePastTimestamp(daysAgo, 8 + (daysAgo % 10), (daysAgo * 7) % 55),
          shiftCutId: null,
          voided: false,
          voidReason: null,
          refTxId: null
        });
      }

      // 1 a 3 ventas POS diarias
      const posSalesToday = daysAgo <= 14 ? 2 : 1;
      for (let s = 0; s < posSalesToday; s += 1) {
        const p1 = products[(daysAgo + s) % products.length];
        const qty = p1.id === prodAgua.id ? 2 : 1;
        const pay = (daysAgo + s) % 3 === 0 ? 'Transferencia' : 'Efectivo';
        cutBucketTxs.push({
          id: generateUUID(),
          type: 'pos',
          category: 'Inventario / POS',
          concept: `Venta POS: ${qty}x ${p1.name}`,
          amount: p1.price * qty,
          paymentMethod: pay,
          memberId: null,
          items: [{ productId: p1.id, name: p1.name, qty, price: p1.price }],
          createdAt: makePastTimestamp(daysAgo, 11 + s * 4, (daysAgo * 13) % 50),
          shiftCutId: null,
          voided: false,
          voidReason: null,
          refTxId: null
        });
      }

      // Gasto chico cada ~6 días
      if (daysAgo % 6 === 0) {
        const exp = expenseConcepts[(daysAgo / 6) % expenseConcepts.length | 0];
        cutBucketTxs.push({
          id: generateUUID(),
          type: 'expense',
          category: 'Gasto Caja',
          concept: `Gasto: ${exp.concept}`,
          amount: -exp.amount,
          paymentMethod: 'Efectivo',
          memberId: null,
          items: [],
          createdAt: makePastTimestamp(daysAgo, 14, 20),
          shiftCutId: null,
          voided: false,
          voidReason: null,
          refTxId: null
        });
      }

      // Cerrar un corte cada 7 días y en el día de ayer
      if (daysAgo % 7 === 1 || daysAgo === 1) {
        const cutId = generateUUID();
        let cashIncome = 0;
        let digitalIncome = 0;
        let cashExpenses = 0;

        for (const t of cutBucketTxs) {
          t.shiftCutId = cutId;
          if (t.type === 'expense') cashExpenses += Math.abs(t.amount);
          else if (t.paymentMethod === 'Efectivo') cashIncome += t.amount;
          else digitalIncome += t.amount;
          transactions.push(t);
        }

        const expectedCash = Number((cashIncome - cashExpenses).toFixed(2));
        // Pequeña variación realista de $0 o -$5 en un corte viejo
        const diff = daysAgo === 8 ? -5 : 0;
        shiftCuts.push({
          id: cutId,
          createdAt: makePastTimestamp(daysAgo, 21, 5),
          cashIncome: Number(cashIncome.toFixed(2)),
          digitalIncome: Number(digitalIncome.toFixed(2)),
          cashExpenses: Number(cashExpenses.toFixed(2)),
          cashCancellations: 0,
          expectedCash,
          countedCash: Number((expectedCash + diff).toFixed(2)),
          difference: diff,
          notes: daysAgo === 1 ? 'Cierre vespertino ayer — Mostrador' : 'Corte histórico demo',
          transactionCount: cutBucketTxs.length
        });

        cutBucketTxs = [];
      }
    }

    // 5. Movimientos ABIERTOS de HOY (turno actual listo para probar corte y anulaciones)
    const todayOpenTxs = [
      {
        id: generateUUID(),
        type: 'membership',
        category: 'Membresía',
        concept: `Renovación: ${planMensual.name} — ${members[0].name}`,
        amount: planMensual.price,
        paymentMethod: 'Efectivo',
        memberId: members[0].id,
        items: [{ name: planMensual.name, qty: 1, price: planMensual.price }],
        createdAt: makePastTimestamp(0, 8, 12),
        shiftCutId: null,
        voided: false,
        voidReason: null,
        refTxId: null
      },
      {
        id: generateUUID(),
        type: 'membership',
        category: 'Membresía',
        concept: `Renovación: ${planEstudiante.name} — ${members[2].name}`,
        amount: planEstudiante.price,
        paymentMethod: 'Transferencia',
        memberId: members[2].id,
        items: [{ name: planEstudiante.name, qty: 1, price: planEstudiante.price }],
        createdAt: makePastTimestamp(0, 9, 5),
        shiftCutId: null,
        voided: false,
        voidReason: null,
        refTxId: null
      },
      {
        id: generateUUID(),
        type: 'pos',
        category: 'Inventario / POS',
        concept: 'Venta POS: 1x Visita diaria, 1x Agua 1L',
        amount: prodVisita.price + prodAgua.price,
        paymentMethod: 'Efectivo',
        memberId: null,
        items: [
          { productId: prodVisita.id, name: prodVisita.name, qty: 1, price: prodVisita.price },
          { productId: prodAgua.id, name: prodAgua.name, qty: 1, price: prodAgua.price }
        ],
        createdAt: makePastTimestamp(0, 10, 22),
        shiftCutId: null,
        voided: false,
        voidReason: null,
        refTxId: null
      },
      {
        id: generateUUID(),
        type: 'pos',
        category: 'Inventario / POS',
        concept: 'Venta POS: 1x Proteína (scoop)',
        amount: prodProteina.price,
        paymentMethod: 'Tarjeta',
        memberId: null,
        items: [{ productId: prodProteina.id, name: prodProteina.name, qty: 1, price: prodProteina.price }],
        createdAt: makePastTimestamp(0, 11, 18),
        shiftCutId: null,
        voided: false,
        voidReason: null,
        refTxId: null
      },
      {
        id: generateUUID(),
        type: 'expense',
        category: 'Gasto Caja',
        concept: 'Gasto: 2 garrafones de agua purificada',
        amount: -70,
        paymentMethod: 'Efectivo',
        memberId: null,
        items: [],
        createdAt: makePastTimestamp(0, 11, 45),
        shiftCutId: null,
        voided: false,
        voidReason: null,
        refTxId: null
      }
    ];
    transactions.push(...todayOpenTxs);

    // 6. Check-ins recientes de hoy (uno hace 35 min para probar anti-préstamo si se vuelve a escanear)
    const now = Date.now();
    const checkins = [
      {
        id: generateUUID(),
        memberId: members[0].id,
        memberName: members[0].name,
        status: 'granted',
        method: 'camera',
        timestamp: new Date(now - 35 * 60 * 1000).toISOString()
      },
      {
        id: generateUUID(),
        memberId: members[6].id,
        memberName: members[6].name,
        status: 'warning',
        method: 'hid',
        timestamp: new Date(now - 95 * 60 * 1000).toISOString()
      },
      {
        id: generateUUID(),
        memberId: members[1].id,
        memberName: members[1].name,
        status: 'granted',
        method: 'hid',
        timestamp: new Date(now - 150 * 60 * 1000).toISOString()
      },
      {
        id: generateUUID(),
        memberId: members[9].id,
        memberName: members[9].name,
        status: 'denied_expired',
        method: 'manual',
        timestamp: new Date(now - 190 * 60 * 1000).toISOString()
      }
    ];

    members[0].lastCheckInAt = checkins[0].timestamp;
    members[6].lastCheckInAt = checkins[1].timestamp;
    members[1].lastCheckInAt = checkins[2].timestamp;

    await this._bulkReplace({
      members,
      plans,
      products,
      transactions,
      checkins,
      shift_cuts: shiftCuts,
      settings: [{ ...DEFAULT_CONFIG }]
    });
  }
}

export const db = new GymRepository();
