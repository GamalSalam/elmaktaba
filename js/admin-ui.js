// =====================================================================
// js/admin-ui.js — أدوات واجهة مشتركة للوحة التحكم
// (حالات الطلبات، النوافذ المنبثقة، نافذة التأكيد، تنزيل الملفات)
// =====================================================================

import { esc } from './utils.js';
import { supabase } from './supabase.js';

export const PLACEHOLDER_IMG = 'assets/product-placeholder.svg';

/* ----------------------------- حالات الطلبات ----------------------------- */

export const ORDER_STATUS = {
  new: { label: 'جديد', cls: 'st-new' },
  reviewing: { label: 'قيد المراجعة', cls: 'st-review' },
  awaiting_payment: { label: 'بانتظار الدفع (محجوز)', cls: 'st-wait' },
  payment_submitted: { label: 'إثبات دفع مُرسل', cls: 'st-info' },
  payment_confirmed: { label: 'تم تأكيد الدفع', cls: 'st-info' },
  sale_confirmed: { label: 'تم تأكيد البيع', cls: 'st-ok' },
  preparing: { label: 'قيد التجهيز', cls: 'st-info' },
  ready: { label: 'جاهز للاستلام', cls: 'st-info' },
  delivered: { label: 'تم التسليم', cls: 'st-ok' },
  rejected: { label: 'مرفوض', cls: 'st-fail' },
  cancelled: { label: 'ملغي', cls: 'st-fail' },
};

export const PAYMENT_STATUS = {
  unpaid: 'غير مدفوع',
  pending_review: 'بانتظار مراجعة الدفع',
  paid: 'مدفوع',
  partial: 'مدفوع جزئياً',
};

export const ITEM_STATUS = {
  pending: { label: 'قيد الانتظار', cls: 'st-new' },
  reserved: { label: 'محجوز', cls: 'st-wait' },
  rejected: { label: 'مرفوض', cls: 'st-fail' },
  released: { label: 'مُحرَّر (أُلغي حجزه)', cls: 'st-muted' },
  sold: { label: 'مباع', cls: 'st-ok' },
};

export const PAYMENT_ENTRY_TYPES = {
  order_payment: 'دفعة طلب مباشر',
  down_payment: 'مقدم عقد تقسيط',
  installment_payment: 'قسط',
  reversal: 'قيد عكس',
};

export const SALE_TYPES = {
  direct: 'بيع مباشر',
  installment: 'بيع بالتقسيط',
};

export const CONTRACT_STATUS = {
  active: { label: 'نشط', cls: 'st-wait' },
  overdue: { label: 'متأخر', cls: 'st-fail' },
  completed: { label: 'مكتمل', cls: 'st-ok' },
  cancelled: { label: 'ملغي', cls: 'st-muted' },
};

/** حالة العقد للعرض: active / overdue / completed / cancelled */
export function contractDisplayStatus(contract, remaining) {
  if (!contract) return 'active';
  if (contract.contract_status === 'active' && Number(remaining) > 0 && contract.due_date) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const due = new Date(`${String(contract.due_date).slice(0, 10)}T00:00:00`);
    if (!Number.isNaN(due.getTime()) && due < today) return 'overdue';
  }
  return contract.contract_status || 'active';
}

export function contractBadge(contract, remaining) {
  return statusBadge(CONTRACT_STATUS, contractDisplayStatus(contract, remaining));
}

export const TX_TYPES = {
  opening: { label: 'رصيد افتتاحي', cls: 'st-info' },
  adjustment_in: { label: 'تسوية إضافة', cls: 'st-ok' },
  adjustment_out: { label: 'تسوية خصم', cls: 'st-fail' },
  reserve: { label: 'حجز لطلب', cls: 'st-wait' },
  release: { label: 'تحرير حجز (إلغاء)', cls: 'st-muted' },
  release_expired: { label: 'تحرير حجز (انتهاء صلاحية)', cls: 'st-muted' },
  sale: { label: 'بيع', cls: 'st-ok' },
};

export function statusBadge(map, key) {
  const meta = map[key] || { label: key || '—', cls: 'st-muted' };
  return `<span class="badge-status ${esc(meta.cls)}">${esc(meta.label)}</span>`;
}

/** هل الطلب يحتاج إلى إجراء من المدير؟ */
export function orderNeedsAttention(order) {
  if (!order) return false;
  if (order.order_status === 'new' || order.order_status === 'reviewing') return true;
  if (order.order_status === 'awaiting_payment' && order.payment_status === 'unpaid') return true;
  return order.order_status === 'payment_submitted' && order.payment_status === 'pending_review';
}

/* ----------------------------- الصور ----------------------------- */

export function productImageUrl(path) {
  if (!path) return PLACEHOLDER_IMG;
  if (/^https?:\/\//i.test(path)) return path;
  try {
    if (!supabase) return PLACEHOLDER_IMG;
    const { data } = supabase.storage.from('product-images').getPublicUrl(path);
    return data?.publicUrl || PLACEHOLDER_IMG;
  } catch {
    return PLACEHOLDER_IMG;
  }
}

/* ----------------------------- تنزيل الملفات ----------------------------- */

export function downloadTextFile(filename, content, mime = 'text/csv;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/* ----------------------------- حالات جاهزة ----------------------------- */

export function stateBox({ title, text = '', error = false, spinner = false, actionHtml = '' }) {
  return `
    <div class="state-box${error ? ' state-error' : ''}" role="${error ? 'alert' : 'status'}">
      ${spinner ? '<div class="spinner" aria-hidden="true"></div>' : ''}
      ${title ? `<h3>${esc(title)}</h3>` : ''}
      ${text ? `<p>${esc(text)}</p>` : ''}
      ${actionHtml}
    </div>`;
}

/** تعطيل/تفعيل زر مع الحفاظ على نصه الأصلي */
export function setBtnBusy(btn, busy, busyText) {
  if (!btn) return;
  if (busy) {
    if (!btn.dataset.originalHtml) btn.dataset.originalHtml = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = busyText || 'جارٍ التنفيذ…';
  } else {
    btn.disabled = false;
    if (btn.dataset.originalHtml) {
      btn.innerHTML = btn.dataset.originalHtml;
      delete btn.dataset.originalHtml;
    }
  }
}

/* ----------------------------- النوافذ (Modals) ----------------------------- */

let lastFocusByModal = new WeakMap();

export function updateScrollLock() {
  const anyOpen = Boolean(document.querySelector('.modal:not([hidden])'));
  document.body.classList.toggle('no-scroll', anyOpen);
}

export function openModal(modal, focusEl) {
  if (!modal) return;
  lastFocusByModal.set(modal, document.activeElement);
  modal.hidden = false;
  updateScrollLock();
  requestAnimationFrame(() => {
    if (!modal.hidden) modal.classList.add('open');
    const target = focusEl || modal.querySelector('.modal-head .icon-btn, button, [href], input, select, textarea');
    target?.focus?.({ preventScroll: true });
  });
}

export function closeModal(modal) {
  if (!modal || modal.hidden) return;
  modal.classList.remove('open');
  const prev = lastFocusByModal.get(modal);
  setTimeout(() => {
    if (!modal.classList.contains('open')) {
      modal.hidden = true;
      updateScrollLock();
      if (prev && document.contains(prev)) prev.focus?.({ preventScroll: true });
    }
  }, 180);
}

export function isModalOpen(modal) {
  return Boolean(modal && !modal.hidden);
}

/* ----------------------------- نافذة التأكيد ----------------------------- */

let confirmResolver = null;
let confirmModalEl = null;
let confirmPrevFocus = null;

function ensureConfirmModal() {
  if (confirmModalEl) return confirmModalEl;
  const wrap = document.createElement('div');
  wrap.id = 'confirm-modal';
  wrap.className = 'modal';
  wrap.hidden = true;
  wrap.innerHTML = `
    <div class="modal-backdrop" data-confirm-cancel></div>
    <div class="modal-card admin-modal admin-modal-sm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-message">
      <div class="modal-head">
        <h2 id="confirm-title">تأكيد العملية</h2>
        <button id="confirm-x" class="icon-btn" type="button" aria-label="إغلاق">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="modal-body">
        <p id="confirm-message" class="confirm-message"></p>
        <div id="confirm-reason-field" class="field" hidden>
          <label for="confirm-reason" id="confirm-reason-label">السبب</label>
          <textarea id="confirm-reason" rows="3" maxlength="500"></textarea>
          <small class="field-hint" id="confirm-reason-hint"></small>
        </div>
        <div id="confirm-alert" class="inline-alert" role="alert" hidden></div>
        <div class="modal-foot">
          <button id="confirm-cancel" class="btn btn-ghost" type="button">إلغاء</button>
          <button id="confirm-ok" class="btn btn-primary" type="button">تأكيد</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(wrap);

  const close = (ok) => {
    if (!confirmResolver) return;
    const reasonEl = wrap.querySelector('#confirm-reason');
    const reasonField = wrap.querySelector('#confirm-reason-field');
    const alertEl = wrap.querySelector('#confirm-alert');
    const reasonRequired = reasonField.dataset.required === '1';
    const reason = reasonEl.value.trim();

    if (ok && reasonRequired && reason.length < 2) {
      alertEl.textContent = 'يرجى كتابة سبب واضح (حرفان على الأقل).';
      alertEl.hidden = false;
      reasonEl.focus();
      return;
    }
    if (ok && reason.length > 500) {
      alertEl.textContent = 'السبب طويل جداً (الحد 500 حرف).';
      alertEl.hidden = false;
      reasonEl.focus();
      return;
    }

    const resolver = confirmResolver;
    confirmResolver = null;
    closeModal(wrap);
    resolver({ ok, reason });
  };

  wrap.querySelector('#confirm-ok').addEventListener('click', () => close(true));
  wrap.querySelector('#confirm-cancel').addEventListener('click', () => close(false));
  wrap.querySelector('#confirm-x').addEventListener('click', () => close(false));
  wrap.querySelector('[data-confirm-cancel]').addEventListener('click', () => close(false));
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close(false);
    }
  });

  confirmModalEl = wrap;
  return wrap;
}

/**
 * نافذة تأكيد (مع حقل سبب اختياري/إلزامي).
 * تعيد Promise<{ok: boolean, reason: string}>
 */
export function confirmDialog({
  title = 'تأكيد العملية',
  message = '',
  confirmText = 'تأكيد',
  cancelText = 'إلغاء',
  danger = false,
  withReason = false,
  reasonLabel = 'السبب (اختياري)',
  reasonPlaceholder = '',
  reasonRequired = false,
  reasonHint = '',
} = {}) {
  const wrap = ensureConfirmModal();
  if (confirmResolver) {
    const old = confirmResolver;
    confirmResolver = null;
    old({ ok: false, reason: '' });
    closeModal(wrap);
  }
  confirmPrevFocus = document.activeElement;
  wrap.querySelector('#confirm-title').textContent = title;
  wrap.querySelector('#confirm-message').textContent = message;
  wrap.querySelector('#confirm-message').hidden = !message;
  wrap.querySelector('#confirm-alert').hidden = true;
  const okBtn = wrap.querySelector('#confirm-ok');
  const cancelBtn = wrap.querySelector('#confirm-cancel');
  okBtn.textContent = confirmText;
  cancelBtn.textContent = cancelText;
  okBtn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;

  const field = wrap.querySelector('#confirm-reason-field');
  const reasonEl = wrap.querySelector('#confirm-reason');
  const labelEl = wrap.querySelector('#confirm-reason-label');
  const hintEl = wrap.querySelector('#confirm-reason-hint');
  field.hidden = !withReason;
  field.dataset.required = reasonRequired ? '1' : '0';
  labelEl.textContent = reasonLabel;
  reasonEl.value = '';
  reasonEl.placeholder = reasonPlaceholder;
  hintEl.textContent = reasonHint || '';

  return new Promise((resolve) => {
    confirmResolver = resolve;
    openModal(wrap, withReason ? reasonEl : (danger ? cancelBtn : okBtn));
    if (!withReason && confirmPrevFocus) {
      // التركيز على زر التأكيد للتأكيد السريع بلوحة المفاتيح
      wrap.querySelector('#confirm-ok').focus({ preventScroll: true });
    }
  });
}

/** هل توجد نافذة تأكيد مفتوحة؟ (تستخدمها النوافذ الأخرى لتجاهل Escape) */
export function isConfirmOpen() {
  return Boolean(confirmModalEl && !confirmModalEl.hidden);
}
