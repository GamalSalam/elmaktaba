// =====================================================================
// js/cart.js — سلة المشتريات (LocalStorage فقط)
// ---------------------------------------------------------------------
// * تُخزَّن السلة كـ [{ product_id, quantity }] فقط.
// * لا نخزّن الأسعار أو الأسماء هنا؛ الأسعار تُقرأ دائماً من قاعدة البيانات.
// * تُعاد تهيئة وتنقية البيانات عند القراءة (حماية من التلاعب/الفساد).
// =====================================================================

import { storageGet, storageSet } from './utils.js';

export const CART_STORAGE_KEY = 'elmaktaba_cart_v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_QTY = 10000; // نفس الحد في دالة create_order
export const MAX_LINES = 100; // نفس الحد في دالة create_order

let items = [];
const listeners = new Set();

function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}

/** تنقية أي قيمة قادمة من التخزين إلى سلة صالحة */
export function sanitizeCart(raw) {
  if (!Array.isArray(raw)) return [];
  const map = new Map();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const id = String(entry.product_id ?? '');
    if (!isUuid(id)) continue;
    const qty = Number(entry.quantity);
    if (!Number.isInteger(qty) || qty < 1) continue;
    const key = id.toLowerCase();
    const prev = map.get(key);
    if (prev) {
      prev.quantity = Math.min(MAX_QTY, prev.quantity + Math.min(MAX_QTY, qty));
      continue;
    }
    if (map.size >= MAX_LINES) continue;
    map.set(key, { product_id: key, quantity: Math.min(MAX_QTY, qty) });
  }
  return [...map.values()];
}

function persist() {
  storageSet(CART_STORAGE_KEY, items);
}

function emit() {
  for (const fn of listeners) {
    try {
      fn(getItems());
    } catch {
      /* لا نسمح لخطأ مستمع بإيقاف الباقي */
    }
  }
}

function commit(next) {
  items = sanitizeCart(next);
  persist();
  emit();
}

export function getItems() {
  return items.map((it) => ({ ...it }));
}

export function getCount() {
  return items.reduce((sum, it) => sum + it.quantity, 0);
}

export function getQuantity(productId) {
  const id = String(productId ?? '').toLowerCase();
  return items.find((it) => it.product_id === id)?.quantity ?? 0;
}

/** إضافة منتج (أو زيادة كميته). تعيد false إذا كانت البيانات غير صالحة أو تجاوزت الحدود. */
export function addItem(productId, quantity = 1) {
  const id = String(productId ?? '').toLowerCase();
  const qty = Number(quantity);
  if (!isUuid(id) || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return false;
  const next = items.map((it) => ({ ...it }));
  const found = next.find((it) => it.product_id === id);
  if (found) {
    found.quantity = Math.min(MAX_QTY, found.quantity + qty);
  } else {
    if (next.length >= MAX_LINES) return false;
    next.push({ product_id: id, quantity: qty });
  }
  commit(next);
  return true;
}

/** تعيين كمية منتج موجود (1..MAX_QTY). */
export function setItemQuantity(productId, quantity) {
  const id = String(productId ?? '').toLowerCase();
  const qty = Number(quantity);
  if (!isUuid(id) || !Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) return false;
  if (!items.some((it) => it.product_id === id)) return false;
  commit(items.map((it) => (it.product_id === id ? { ...it, quantity: qty } : { ...it })));
  return true;
}

/** حذف منتج من السلة. */
export function removeItem(productId) {
  const id = String(productId ?? '').toLowerCase();
  if (!items.some((it) => it.product_id === id)) return false;
  commit(items.filter((it) => it.product_id !== id));
  return true;
}

/** تفريغ السلة بالكامل. */
export function clearCart() {
  if (items.length === 0) return;
  commit([]);
}

/** الاشتراك بتغييرات السلة (يعيد دالة إلغاء الاشتراك). */
export function subscribe(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** إعادة قراءة السلة من LocalStorage (تُستخدم عند تغييرها من تبويب آخر). */
export function reloadFromStorage() {
  items = sanitizeCart(storageGet(CART_STORAGE_KEY, []));
  persist();
  emit();
}

// تهيئة أولية: قراءة وتنقية ما هو مخزّن
items = sanitizeCart(storageGet(CART_STORAGE_KEY, []));
persist();

// مزامنة بين تبويبات المتصفح المفتوحة
if (typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('storage', (e) => {
    if (e.key === CART_STORAGE_KEY) reloadFromStorage();
  });
}
