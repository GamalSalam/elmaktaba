// =====================================================================
// js/utils.js — دوال مساعدة عامة (تنسيق، تهريب، Toast، UUID، تخزين آمن)
// =====================================================================

/** تهريب النص لإدراجه بأمان داخل HTML */
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** تنسيق المبلغ مع رمز العملة (أرقام لاتينية لسهولة القراءة) */
export function formatMoney(amount, currency = 'EGP') {
  const n = Number(amount);
  const safe = Number.isFinite(n) ? n : 0;
  const num = safe.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const code = String(currency || 'EGP').toUpperCase();
  const label = code === 'EGP' ? 'ج.م.' : code;
  return `${num} ${label}`;
}

/** تنسيق التاريخ والوقت بالعربية */
export function formatDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(d);
  } catch {
    return d.toLocaleString('ar-EG');
  }
}

/** تنسيق التاريخ فقط (بدون وقت) بالعربية */
export function formatDate(value) {
  if (!value) return '—';
  const raw = String(value);
  const d = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00`) : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { dateStyle: 'medium' }).format(d);
  } catch {
    return d.toLocaleDateString('ar-EG');
  }
}

/** قيمة حقل <input type="date"> بالتاريخ المحلي (YYYY-MM-DD) */
export function toLocalDateInput(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** قيمة حقل <input type="datetime-local"> بالتوقيت المحلي (YYYY-MM-DDTHH:mm) */
export function toLocalDateTimeInput(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const h = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${toLocalDateInput(d)}T${h}:${mi}`;
}

/** توليد UUID (v4) للمفاتيح الفريدة (Idempotency) */
export function uuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0'));
  return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10, 16).join('')}`;
}

/** قراءة JSON من LocalStorage بأمان */
export function storageGet(key, fallback = null) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** كتابة JSON إلى LocalStorage بأمان (تعيد false عند الفشل) */
export function storageSet(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** حفظ/قراءة sessionStorage بأمان */
export function sessionGet(key, fallback = null) {
  try {
    const raw = sessionStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function sessionSet(key, value) {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function sessionRemove(key) {
  try {
    sessionStorage.removeItem(key);
  } catch {
    /* تجاهل */
  }
}

/** تطبيع نص عربي للبحث: إزالة التشكيل وتوحيد الألف والهمزة والياء والتاء المربوطة */
export function normalizeArabic(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim();
}

/** تهريب خلية CSV من Formula Injection */
export function csvSafeCell(value) {
  const s = String(value ?? '');
  const guarded = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${guarded.replace(/"/g, '""')}"`;
}

let toastTimer = null;

/** عرض رسالة Toast سريعة أسفل الشاشة */
export function toast(message, type = 'info') {
  const root = document.getElementById('toast-root');
  if (!root) return;
  root.textContent = '';
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.textContent = message;
  root.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 250);
  }, 3600);
}

/** تأخير تنفيذ الدالة بعد توقف الكتابة */
export function debounce(fn, wait = 200) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
}

/** قفل تمرير الصفحة عند فتح أي نافذة/سلة (يُستدعى بعد كل فتح/إغلاق) */
export function syncBodyScroll() {
  if (typeof document === 'undefined') return;
  const anyOpen = ['cart-drawer', 'product-modal', 'checkout-modal'].some((id) => {
    const node = document.getElementById(id);
    if (!node) return false;
    return id === 'cart-drawer' ? node.classList.contains('open') : !node.hidden;
  });
  document.body.classList.toggle('no-scroll', anyOpen);
}

export const AVAILABILITY = {
  in_stock: { label: 'متوفر', cls: 'ok' },
  low_stock: { label: 'كمية محدودة', cls: 'warn' },
  out_of_stock: { label: 'غير متوفر حالياً', cls: 'out' },
};
