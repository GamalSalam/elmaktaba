// =====================================================================
// js/checkout.js — نموذج الطلب + إنشاء الطلب عبر create_order + شاشة النجاح
// ---------------------------------------------------------------------
// * الأسعار والإجمالي تُحسب من بيانات قاعدة البيانات (products_public) فقط.
// * لا يُرسل المتصفح أي سعر؛ الخادم يعيد حساب الإجمالي من جدول products.
// * Idempotency: مفتاح UUID ثابت لكل سلة (يُحفظ في sessionStorage) لمنع
//   إنشاء طلب مكرر عند إعادة المحاولة أو انقطاع الاتصال.
// * واتساب: رابط wa.me يُفتح فقط عند ضغط المستخدم (لا إرسال تلقائي).
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import {
  esc, formatMoney, formatDateTime, uuid, toast, syncBodyScroll,
} from './utils.js';
import {
  normalizeWhatsApp, buildOrderMessage, storeWhatsAppLink,
} from './whatsapp.js';
import { MAX_LINES, MAX_QTY } from './cart.js';

const PENDING_KEY = 'elmaktaba_pending_order_v1';

let ctx = null;
let bound = false;
let submitting = false;
let checkoutRaf = null;
let checkoutHideTimer = null;
let lastItemsForSuccess = [];
let lastSettingsForSuccess = null;

let el = {};

function $(id) {
  return document.getElementById(id);
}

function cacheEls() {
  el = {
    modal: $('checkout-modal'),
    closeBtn: $('checkout-close'),
    formView: $('checkout-view-form'),
    successView: $('checkout-view-success'),
    alert: $('checkout-alert'),
    form: $('checkout-form'),
    name: $('co-name'),
    whatsapp: $('co-whatsapp'),
    payment: $('co-payment'),
    notes: $('co-notes'),
    instructions: $('payment-instructions'),
    items: $('checkout-items'),
    total: $('checkout-total'),
    submitBtn: $('co-submit'),
    backBtn: $('co-back-to-cart'),
    successNumber: $('success-order-number'),
    successTotal: $('success-total'),
    successMethod: $('success-method'),
    successDate: $('success-date'),
    successNote: $('success-note'),
    successWa: $('success-wa'),
    successContinue: $('success-continue'),
  };
}

function setAlert(message) {
  if (!el.alert) return;
  if (!message) {
    el.alert.textContent = '';
    el.alert.hidden = true;
    return;
  }
  el.alert.textContent = message;
  el.alert.hidden = false;
}

function getPending() {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function setPending(value) {
  try {
    if (value) sessionStorage.setItem(PENDING_KEY, JSON.stringify(value));
    else sessionStorage.removeItem(PENDING_KEY);
  } catch {
    /* تجاهل */
  }
}

/** توقيع السلة (المعرّفات والكميات فقط) لإعادة استخدام مفتاح منع التكرار */
function cartSignature(items) {
  return items
    .map((it) => `${it.product_id}:${it.quantity}`)
    .sort()
    .join('|');
}

/** يعيد مفتاح Idempotency ثابتاً لنفس السلة، ومفتاحاً جديداً عند تغيّرها */
function getOrCreateIdempotencyKey(items) {
  const signature = cartSignature(items);
  const pending = getPending();
  if (pending && pending.signature === signature && typeof pending.key === 'string') {
    return pending.key;
  }
  const key = uuid();
  setPending({ key, signature, createdAt: Date.now() });
  return key;
}

/** حساب بنود السلة والإجمالي من بيانات المنتجات القادمة من قاعدة البيانات */
function buildSummary(items) {
  const lines = [];
  let total = 0;
  let hasBlocked = false;
  for (const it of items) {
    const p = ctx.productsById.get(it.product_id);
    if (!p) {
      lines.push({ product_id: it.product_id, name: 'منتج غير متاح', quantity: it.quantity, missing: true });
      hasBlocked = true;
      continue;
    }
    const price = Number(p.sale_price) || 0;
    const lineTotal = Math.round(price * it.quantity * 100) / 100;
    total = Math.round((total + lineTotal) * 100) / 100;
    const out = p.availability === 'out_of_stock';
    if (out) hasBlocked = true;
    lines.push({
      product_id: p.id,
      name: p.name,
      quantity: it.quantity,
      price,
      lineTotal,
      out,
    });
  }
  return { lines, total: Math.round(total * 100) / 100, hasBlocked };
}

function renderSummary() {
  const items = ctx.getCartItems();
  const summary = buildSummary(items);
  const currency = ctx.settings?.currency || 'EGP';
  el.items.innerHTML = summary.lines
    .map((ln) => {
      const note = ln.missing
        ? '<span class="line-note bad">غير متاح — احذفه من السلة</span>'
        : ln.out
          ? '<span class="line-note bad">غير متوفر حالياً — احذفه من السلة</span>'
          : '';
      return `
        <li class="summary-line${ln.missing || ln.out ? ' is-blocked' : ''}">
          <span class="summary-line-name">${esc(ln.name)} <span class="qty">× ${esc(ln.quantity)}</span>${note}</span>
          <span class="summary-line-price">${ln.missing ? '—' : esc(formatMoney(ln.lineTotal, currency))}</span>
        </li>`;
    })
    .join('');
  el.total.textContent = formatMoney(summary.total, currency);
  // لا يُسمح بالإرسال عند وجود منتج غير متاح/محذوف
  el.submitBtn.disabled = submitting || summary.lines.length === 0 || summary.hasBlocked;
  return summary;
}

function renderPaymentMethods() {
  const methods = ctx.paymentMethods || [];
  const prev = el.payment.value;
  el.payment.innerHTML = methods
    .map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`)
    .join('');
  if (methods.some((m) => m.id === prev)) el.payment.value = prev;
  renderInstructions();
}

function renderInstructions() {
  const selected = (ctx.paymentMethods || []).find((m) => m.id === el.payment.value);
  const text = selected?.instructions?.trim();
  el.instructions.textContent = text
    ? text
    : 'سيتم إرسال تعليمات الدفع عبر واتساب بعد مراجعة الطلب وتأكيد توافر المنتجات.';
}

function showFormView() {
  el.formView.hidden = false;
  el.successView.hidden = true;
  el.closeBtn.disabled = false;
}

function showSuccessView(result) {
  const currency = lastSettingsForSuccess?.currency || 'EGP';
  el.formView.hidden = true;
  el.successView.hidden = false;
  el.successNumber.textContent = result.order_number || '—';
  el.successTotal.textContent = formatMoney(result.total_amount, currency);
  el.successMethod.textContent = result.payment_method_name || '—';
  el.successDate.textContent = formatDateTime(result.created_at);

  const storePhone = lastSettingsForSuccess?.store_whatsapp || '';
  const message = buildOrderMessage({
    storeName: lastSettingsForSuccess?.store_name,
    orderNumber: result.order_number,
    customerName: el.name.value.trim(),
    customerWhatsapp: normalizeWhatsApp(el.whatsapp.value) || el.whatsapp.value.trim(),
    items: lastItemsForSuccess,
    totalText: formatMoney(result.total_amount, currency),
    paymentMethodName: result.payment_method_name,
  });
  const link = storeWhatsAppLink(storePhone, message);
  if (link) {
    el.successWa.href = link;
    el.successWa.hidden = false;
    el.successNote.textContent = 'اضغط على الزر لإرسال تفاصيل الطلب إلى المكتب عبر واتساب، ثم أرفق صورة التحويل إن اخترت الدفع الإلكتروني.';
    el.successNote.hidden = false;
  } else {
    el.successWa.removeAttribute('href');
    el.successWa.hidden = true;
    el.successNote.textContent = 'احتفظ برقم الطلب. لم يُضبط رقم واتساب المكتب بعد، لذا سيتم التواصل معك هاتفياً أو عبر بياناتك المسجلة.';
    el.successNote.hidden = false;
  }
  el.successContinue.focus({ preventScroll: true });
}

/** فتح نافذة إتمام الطلب */
export function openCheckout(context) {
  if (!context || !context.getCartItems().length) {
    toast('السلة فارغة. أضف منتجات أولاً.', 'error');
    return;
  }
  ctx = context;
  if (!bound) bindOnce();
  if (!el.modal) cacheEls();

  setAlert('');
  submitting = false;
  el.submitBtn.disabled = false;
  el.submitBtn.textContent = 'تأكيد الطلب';
  el.closeBtn.disabled = false;
  renderPaymentMethods();
  const summary = renderSummary();
  if (summary.hasBlocked) {
    setAlert('يوجد منتج في السلة غير متاح حالياً. احذفه من السلة أولاً ثم أعد المحاولة.');
  }
  if (checkoutHideTimer) {
    clearTimeout(checkoutHideTimer);
    checkoutHideTimer = null;
  }
  showFormView();
  el.modal.hidden = false;
  syncBodyScroll();
  if (checkoutRaf) cancelAnimationFrame(checkoutRaf);
  checkoutRaf = requestAnimationFrame(() => {
    checkoutRaf = null;
    if (!el.modal.hidden) el.modal.classList.add('open');
  });
  el.name.focus({ preventScroll: true });
}

export function closeCheckout() {
  if (!el.modal || el.modal.hidden) return;
  if (submitting) return;
  if (checkoutRaf) {
    cancelAnimationFrame(checkoutRaf);
    checkoutRaf = null;
  }
  if (checkoutHideTimer) clearTimeout(checkoutHideTimer);
  el.modal.classList.remove('open');
  checkoutHideTimer = setTimeout(() => {
    checkoutHideTimer = null;
    el.modal.hidden = true;
    syncBodyScroll();
    // العودة لنموذج الطلب في الفتحة القادمة
    if (el.formView && el.successView) {
      el.formView.hidden = false;
      el.successView.hidden = true;
    }
    setAlert('');
  }, 180);
}

function validateAndBuildPayload(summary) {
  const name = el.name.value.trim();
  const rawWhatsapp = el.whatsapp.value.trim();
  const paymentMethodId = el.payment.value;
  const notes = el.notes.value.trim();

  if (name.length < 2 || name.length > 150) {
    return { error: 'أدخل اسم العميل (حرفان على الأقل وحتى 150 حرفاً).', focus: el.name };
  }
  const normalizedPhone = normalizeWhatsApp(rawWhatsapp);
  if (!normalizedPhone) {
    return { error: 'أدخل رقم واتساب صحيحاً (مثال: 01012345678 أو 201012345678).', focus: el.whatsapp };
  }
  if (!paymentMethodId || !(ctx.paymentMethods || []).some((m) => m.id === paymentMethodId)) {
    return { error: 'اختر طريقة دفع صحيحة.', focus: el.payment };
  }
  if (notes.length > 1000) {
    return { error: 'الملاحظات طويلة جداً (الحد الأقصى 1000 حرف).', focus: el.notes };
  }
  if (summary.hasBlocked || summary.lines.length === 0) {
    return { error: 'يوجد منتج غير متاح في السلة. عدّل السلة ثم أعد المحاولة.' };
  }
  if (summary.lines.length > MAX_LINES) {
    return { error: `الحد الأقصى ${MAX_LINES} منتجاً مختلفاً في الطلب الواحد.` };
  }
  for (const ln of summary.lines) {
    if (!Number.isInteger(ln.quantity) || ln.quantity < 1 || ln.quantity > MAX_QTY) {
      return { error: 'كمية غير صالحة في السلة.' };
    }
  }
  return {
    payload: {
      p_customer_name: name,
      p_whatsapp: rawWhatsapp,
      p_payment_method_id: paymentMethodId,
      p_notes: notes || null,
      p_items: summary.lines.map((ln) => ({ product_id: ln.product_id, quantity: ln.quantity })),
      p_idempotency_key: getOrCreateIdempotencyKey(ctx.getCartItems()),
    },
  };
}

async function handleSubmit(event) {
  event.preventDefault();
  if (submitting) return;
  setAlert('');
  const summary = renderSummary();
  const { error, payload, focus } = validateAndBuildPayload(summary);
  if (error) {
    setAlert(error);
    focus?.focus();
    return;
  }
  if (!supabase) {
    setAlert('تعذّر الاتصال بالخادم: إعدادات Supabase غير مكتملة.');
    return;
  }

  // التقاط بيانات رسالة النجاح قبل تفريغ السلة
  const messageItems = summary.lines.map((ln) => ({ name: ln.name, quantity: ln.quantity }));
  const settingsSnapshot = ctx.settings;

  submitting = true;
  el.submitBtn.disabled = true;
  el.submitBtn.textContent = 'جارٍ إرسال الطلب…';
  el.closeBtn.disabled = true;

  let succeeded = false;
  try {
    const { data, error: rpcError } = await supabase.rpc('create_order', payload);
    if (rpcError) {
      setAlert(`تعذّر إنشاء الطلب: ${errorMessage(rpcError)}`);
      return;
    }
    if (!data || !data.order_id) {
      setAlert('لم يصل رد صحيح من الخادم. أعد المحاولة — لن يتكرر الطلب.');
      return;
    }
    succeeded = true;
    // نجاح: تفريغ السلة وإزالة المفتاح المعلق
    lastItemsForSuccess = messageItems;
    lastSettingsForSuccess = settingsSnapshot;
    setPending(null);
    ctx.onOrderSuccess?.();
    showSuccessView(data);
    toast('تم إرسال طلبك بنجاح', 'ok');
  } catch (err) {
    const detail = String(errorMessage(err) || '').trim();
    const sep = /[.!؟…]$/.test(detail) ? ' ' : '. ';
    setAlert(
      `تعذّر إتمام الطلب: ${detail}${sep}لم يتأكد إنشاء الطلب؛ تحقق من الاتصال وأعد المحاولة — نفس الطلب لن يُنشأ مرتين.`,
    );
  } finally {
    submitting = false;
    if (el.submitBtn) {
      // بعد النجاح يبقى النموذج مخفياً؛ لا نُعيد تفعيل زر الإرسال
      el.submitBtn.disabled = succeeded || Boolean(buildSummary(ctx.getCartItems()).hasBlocked);
      el.submitBtn.textContent = 'تأكيد الطلب';
    }
    if (el.closeBtn) el.closeBtn.disabled = false;
  }
}

function bindOnce() {
  if (bound) return;
  cacheEls();
  if (!el.modal) return;
  bound = true;

  el.closeBtn.addEventListener('click', closeCheckout);
  el.modal.querySelector('.modal-backdrop')?.addEventListener('click', closeCheckout);
  el.backBtn?.addEventListener('click', () => {
    closeCheckout();
    document.getElementById('cart-open')?.click();
  });
  el.payment.addEventListener('change', renderInstructions);
  el.form.addEventListener('submit', handleSubmit);
  el.successContinue?.addEventListener('click', closeCheckout);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.modal.hidden) closeCheckout();
  });
}

/** إعادة رسم ملخص الطلب إن كان مفتوحاً (عند تعديل السلة من الخلف) */
export function refreshCheckoutIfOpen(context) {
  if (!el.modal || el.modal.hidden || el.successView?.hidden === false) return;
  if (context) ctx = context;
  if (!ctx) return;
  renderPaymentMethods();
  const summary = renderSummary();
  if (summary.hasBlocked) {
    setAlert('يوجد منتج في السلة غير متاح حالياً. احذفه من السلة أولاً ثم أعد المحاولة.');
  }
}

export { buildSummary };
