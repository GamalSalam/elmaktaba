// =====================================================================
// js/installments.js — عقود التقسيط المرن: القائمة، التفاصيل، الدفعات،
//                      العكس، حالة «متأخر»، تذكير واتساب
// ---------------------------------------------------------------------
// * الرصيد لا يُخزَّن: المتبقي = إجمالي العقد − مجموع دفعات العقد
//   (المقدم + الأقساط + القيود العكسية السالبة).
// * «متأخر» حالة محسوبة للعرض فقط: عقد نشط + تاريخ استحقاق سابق + رصيد > 0.
// * كل التغييرات عبر RPC فقط: record_installment_payment / reverse_payment.
// * تذكير واتساب: رابط wa.me يُفتح عند الضغط فقط ولا يغيّر أي بيانات.
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import {
  esc, formatMoney, formatDateTime, formatDate, normalizeArabic, toast, uuid,
  toLocalDateTimeInput, debounce,
} from './utils.js';
import {
  PAYMENT_ENTRY_TYPES, CONTRACT_STATUS, contractDisplayStatus, contractBadge, statusBadge,
  openModal, closeModal, isModalOpen, isConfirmOpen, setBtnBusy, stateBox, confirmDialog,
} from './admin-ui.js';
import { waLink, buildInstallmentReminderMessage } from './whatsapp.js';

const PAGE_SIZE = 20;

const STATUS_CHIPS = [
  { key: 'all', label: 'الكل' },
  { key: 'active', label: 'نشطة' },
  { key: 'overdue', label: 'متأخرة' },
  { key: 'completed', label: 'مكتملة' },
  { key: 'cancelled', label: 'ملغاة' },
];

const state = {
  rows: [],
  methods: [],
  loaded: false,
  loading: false,
  error: null,
  loadPromise: null,
  status: 'all',
  search: '',
  page: 0,
  detailId: null,
  detailBusy: false,
  idem: { payment: null, reversal: {} },
};

let els = {};
let ctxRef = null;
let boundGlobal = false;
let searchDebounced = null;

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function getChip(key) {
  return STATUS_CHIPS.find((c) => c.key === key) || STATUS_CHIPS[0];
}

/* ============================ جلب البيانات ============================ */

async function fetchData() {
  const [cRes, pRes, pmRes] = await Promise.all([
    supabase.from('installment_contracts').select('*').order('created_at', { ascending: false }),
    supabase.from('payments').select('*').in('entry_type', ['down_payment', 'installment_payment', 'reversal']),
    supabase.from('payment_methods').select('id,name,instructions,is_active,sort_order').order('sort_order', { ascending: true }),
  ]);
  if (cRes.error) throw cRes.error;
  if (pRes.error) throw pRes.error;
  if (pmRes.error) throw pmRes.error;

  const contracts = cRes.data || [];
  const contractPayments = (pRes.data || []).filter((p) => p.contract_id);
  const orderIds = [...new Set(contracts.map((c) => c.order_id).filter(Boolean))];
  const customerIds = [...new Set(contracts.map((c) => c.customer_id).filter(Boolean))];

  const [ordersRes, customersRes] = await Promise.all([
    orderIds.length
      ? supabase.from('orders').select('id,order_number').in('id', orderIds)
      : Promise.resolve({ data: [], error: null }),
    customerIds.length
      ? supabase.from('customers').select('id,name,whatsapp_number,address').in('id', customerIds)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (ordersRes.error) throw ordersRes.error;
  if (customersRes.error) throw customersRes.error;

  const orderMap = new Map((ordersRes.data || []).map((o) => [o.id, o]));
  const customerMap = new Map((customersRes.data || []).map((c) => [c.id, c]));
  const payMap = new Map();
  for (const p of contractPayments) {
    if (!payMap.has(p.contract_id)) payMap.set(p.contract_id, []);
    payMap.get(p.contract_id).push(p);
  }
  for (const list of payMap.values()) {
    list.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  }

  state.rows = contracts.map((c) => {
    const pays = payMap.get(c.id) || [];
    const paid = round2(pays.reduce((sum, p) => sum + Number(p.amount || 0), 0));
    const remaining = round2(Number(c.total_amount) - paid);
    return {
      contract: c,
      orderNumber: orderMap.get(c.order_id)?.order_number || '—',
      customer: customerMap.get(c.customer_id) || null,
      paid,
      remaining,
      displayStatus: contractDisplayStatus(c, remaining),
      payments: pays,
    };
  });
  state.methods = pmRes.data || [];
  state.loaded = true;
}

async function loadData() {
  state.loading = true;
  state.error = null;
  renderAll();
  const promise = (async () => {
    try {
      await fetchData();
    } catch (err) {
      state.error = err;
    } finally {
      state.loading = false;
      state.loadPromise = null;
    }
    renderAll();
    if (state.detailId && !state.error) renderDetail();
  })();
  state.loadPromise = promise;
  await promise;
}

async function ensureLoaded() {
  if (state.loadPromise) { try { await state.loadPromise; } catch { /* تجاهل */ } }
  if (!state.loaded && !state.error) await loadData();
}

/* ============================ القائمة ============================ */

function filteredRows() {
  const chip = getChip(state.status);
  const q = normalizeArabic(state.search).trim();
  return state.rows.filter((r) => {
    if (chip.key !== 'all' && r.displayStatus !== chip.key) return false;
    if (!q) return true;
    const hay = normalizeArabic(`${r.contract.contract_number} ${r.orderNumber} ${r.customer?.name || ''} ${r.customer?.whatsapp_number || ''}`);
    return hay.includes(q);
  });
}

function renderSummary() {
  if (!els.summary) return;
  const currency = ctxRef.getCurrency();
  const activeRows = state.rows.filter((r) => r.contract.contract_status === 'active');
  const overdueRows = activeRows.filter((r) => r.displayStatus === 'overdue');
  const outstanding = round2(activeRows.reduce((s, r) => s + Math.max(0, r.remaining), 0));
  const overdueAmount = round2(overdueRows.reduce((s, r) => s + Math.max(0, r.remaining), 0));
  const collected = round2(state.rows.reduce((s, r) => s + r.paid, 0));
  els.summary.innerHTML = `
    <div class="stat-card">
      <span class="stat-label">عقود التقسيط النشطة</span>
      <strong class="stat-value">${activeRows.length}</strong>
      <span class="stat-foot">من إجمالي ${state.rows.length} عقد</span>
    </div>
    <div class="stat-card">
      <span class="stat-label">الرصيد المتبقي على العملاء</span>
      <strong class="stat-value stat-value-sm">${esc(formatMoney(outstanding, currency))}</strong>
      <span class="stat-foot">مجموع متبقي العقود النشطة</span>
    </div>
    <div class="stat-card ${overdueRows.length ? 'stat-fail' : 'stat-ok'}">
      <span class="stat-label">عقود متأخرة</span>
      <strong class="stat-value">${overdueRows.length}</strong>
      <span class="stat-foot">${overdueRows.length ? `${esc(formatMoney(overdueAmount, currency))} متأخر عن الاستحقاق` : 'لا توجد عقود متأخرة'}</span>
    </div>
    <div class="stat-card">
      <span class="stat-label">إجمالي المحصّل من العقود</span>
      <strong class="stat-value stat-value-sm">${esc(formatMoney(collected, currency))}</strong>
      <span class="stat-foot">المقدم + الأقساط − القيود العكسية</span>
    </div>`;
}

function renderChips() {
  if (!els.chips) return;
  const counts = { all: state.rows.length };
  for (const r of state.rows) counts[r.displayStatus] = (counts[r.displayStatus] || 0) + 1;
  els.chips.innerHTML = STATUS_CHIPS.map((chip) => {
    const active = state.status === chip.key;
    return `<button class="chip${active ? ' active' : ''}" type="button" data-chip="${chip.key}" aria-pressed="${active}">
      ${esc(chip.label)} <span class="chip-count">${counts[chip.key] || 0}</span>
    </button>`;
  }).join('');
}

function renderList() {
  if (!els.list) return;
  const currency = ctxRef.getCurrency();
  if (state.loading && !state.loaded) {
    els.count.textContent = '';
    els.list.innerHTML = stateBox({ title: 'جارٍ تحميل عقود التقسيط…', spinner: true });
    els.pager.innerHTML = '';
    return;
  }
  if (state.error) {
    els.count.textContent = '';
    els.list.innerHTML = stateBox({
      title: 'تعذّر تحميل عقود التقسيط',
      text: errorMessage(state.error),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-inst-action="retry">إعادة المحاولة</button>',
    });
    els.pager.innerHTML = '';
    return;
  }
  const rows = filteredRows();
  const total = rows.length;
  const maxPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
  if (state.page > maxPage) state.page = maxPage;
  els.count.textContent = `${total} عقد`;

  if (!state.rows.length) {
    els.list.innerHTML = stateBox({
      title: 'لا توجد عقود تقسيط بعد',
      text: 'يُنشأ عقد التقسيط عند اختيار «البيع بالتقسيط» لطلب معتمد من تبويب الطلبات.',
    });
    els.pager.innerHTML = '';
    return;
  }
  if (!rows.length) {
    const chip = getChip(state.status);
    els.list.innerHTML = stateBox({
      title: state.search.trim() ? 'لا توجد عقود مطابقة' : 'لا توجد عقود في هذه القائمة',
      text: state.search.trim()
        ? 'جرّب رقم عقد أو اسم عميل أو رقم طلب مختلفاً.'
        : `لا توجد عقود ضمن «${chip.label}».`,
    });
    els.pager.innerHTML = '';
    return;
  }

  const from = state.page * PAGE_SIZE;
  const pageRows = rows.slice(from, from + PAGE_SIZE);
  els.list.innerHTML = `
    <div class="table-wrap">
      <table class="admin-table orders-table responsive-cards">
        <thead>
          <tr>
            <th scope="col">العقد</th>
            <th scope="col">العميل</th>
            <th scope="col">الطلب</th>
            <th scope="col">الحالة</th>
            <th scope="col">الإجمالي</th>
            <th scope="col">المدفوع</th>
            <th scope="col">المتبقي</th>
            <th scope="col">الاستحقاق</th>
            <th scope="col">إجراء</th>
          </tr>
        </thead>
        <tbody>
          ${pageRows.map((r) => {
            const c = r.contract;
            const overdue = r.displayStatus === 'overdue';
            return `
            <tr data-contract-id="${esc(c.id)}" class="${overdue ? 'row-attention' : ''}">
              <td data-label="العقد">
                <div class="order-cell">
                  <strong dir="ltr">${esc(c.contract_number)}</strong>
                  <span class="order-date">${esc(formatDateTime(c.created_at))}</span>
                </div>
              </td>
              <td data-label="العميل">
                <div class="order-cell">
                  <strong>${esc(r.customer?.name || '—')}</strong>
                  <span class="order-wa" dir="ltr">${esc(r.customer?.whatsapp_number || '')}</span>
                </div>
              </td>
              <td data-label="الطلب"><strong dir="ltr">${esc(r.orderNumber)}</strong></td>
              <td data-label="الحالة">${contractBadge(c, r.remaining)}</td>
              <td data-label="الإجمالي" class="cell-price">${esc(formatMoney(c.total_amount, currency))}</td>
              <td data-label="المدفوع" class="cell-price">${esc(formatMoney(r.paid, currency))}</td>
              <td data-label="المتبقي" class="cell-price"><strong>${esc(formatMoney(r.remaining, currency))}</strong></td>
              <td data-label="الاستحقاق" class="cell-nowrap">${c.due_date ? esc(formatDate(c.due_date)) : '—'}</td>
              <td data-label="إجراء">
                <button class="btn btn-primary btn-sm" type="button" data-inst-action="open" data-id="${esc(c.id)}">عرض العقد</button>
              </td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>`;
  renderPager(total, from, pageRows.length);
}

function renderPager(total, from, count) {
  if (!els.pager) return;
  if (!total) { els.pager.innerHTML = ''; return; }
  const to = from + count;
  els.pager.innerHTML = `
    <span class="pager-info">عرض ${from + 1}–${to} من ${total} عقد</span>
    <div class="row-actions">
      <button class="btn btn-ghost btn-sm" type="button" data-inst-action="prev-page" ${state.page === 0 ? 'disabled' : ''}>السابق</button>
      <button class="btn btn-ghost btn-sm" type="button" data-inst-action="next-page" ${to >= total ? 'disabled' : ''}>التالي</button>
    </div>`;
}

function renderAll() {
  renderSummary();
  renderChips();
  renderList();
}

/* ============================ تفاصيل العقد ============================ */

function modalEl() { return document.getElementById('installment-modal'); }
function modalBody() { return document.getElementById('installment-modal-body'); }

function currentRow() {
  return state.rows.find((r) => r.contract.id === state.detailId) || null;
}

function showInstAlert(msg) {
  const a = modalBody()?.querySelector('#inst-alert');
  if (!a) { if (msg) toast(msg, 'error'); return; }
  a.textContent = msg || '';
  a.hidden = !msg;
  if (msg) a.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function methodOptionsHtml(selectedId = '') {
  const active = state.methods.filter((m) => m.is_active);
  if (!active.length) return '<option value="">— لا توجد طرق دفع نشطة —</option>';
  return active.map((m) => `<option value="${esc(m.id)}"${m.id === selectedId ? ' selected' : ''}>${esc(m.name)}</option>`).join('');
}

function canReverse(p, payments) {
  if (!p || !['down_payment', 'installment_payment', 'order_payment'].includes(p.entry_type)) return false;
  return !payments.some((x) => x.reversal_of === p.id);
}

function reminderHref(row) {
  const currency = ctxRef.getCurrency();
  return waLink(
    row.customer?.whatsapp_number,
    buildInstallmentReminderMessage({
      storeName: ctxRef.getSettings()?.store_name,
      customerName: row.customer?.name,
      contractNumber: row.contract.contract_number,
      orderNumber: row.orderNumber !== '—' ? row.orderNumber : '',
      totalText: formatMoney(row.contract.total_amount, currency),
      paidText: formatMoney(row.paid, currency),
      remainingText: formatMoney(row.remaining, currency),
      dueDateText: row.contract.due_date ? formatDate(row.contract.due_date) : '',
    }),
  );
}

function detailHtml(row) {
  const c = row.contract;
  const currency = ctxRef.getCurrency();
  const active = c.contract_status === 'active';
  const overdue = row.displayStatus === 'overdue';
  const remaining = Math.max(0, row.remaining);
  const href = active && remaining > 0 ? reminderHref(row) : null;
  const activeMethods = state.methods.filter((m) => m.is_active);
  const nowInput = toLocalDateTimeInput();

  return `
    <div id="inst-alert" class="inline-alert" role="alert" hidden></div>

    <div class="order-detail-head">
      <div class="order-detail-title">
        <span class="order-number-lg" dir="ltr">${esc(c.contract_number)}</span>
        <div class="badges-inline">
          ${contractBadge(c, row.remaining)}
          <span class="badge-status st-muted">الطلب: <span dir="ltr">${esc(row.orderNumber)}</span></span>
        </div>
      </div>
      <div class="order-detail-actions">
        ${active && remaining > 0
          ? (href
            ? `<a class="btn btn-wa btn-sm" href="${esc(href)}" target="_blank" rel="noopener noreferrer">
                 <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 2a8 8 0 1 1-4.1 14.9l-.4-.2-2.7.7.7-2.6-.2-.4A8 8 0 0 1 12 4zm-3.2 4.1c-.2 0-.5.1-.7.4-.3.3-.9.9-.9 2.1s.9 2.4 1 2.6c.1.2 1.8 2.9 4.5 3.9 2.2.9 2.7.7 3.2.7.5-.1 1.6-.7 1.8-1.3.2-.6.2-1.2.2-1.3-.1-.1-.3-.2-.6-.3l-1.9-.9c-.3-.1-.5-.1-.7.1l-.9 1.1c-.2.2-.3.2-.6.1-.3-.2-1.3-.5-2.4-1.5-.9-.8-1.5-1.8-1.7-2.1-.2-.3 0-.5.1-.6l.5-.6c.1-.2.2-.3.3-.5.1-.2 0-.4 0-.5l-.8-1.9c-.2-.5-.4-.5-.6-.5h-.7z"/></svg>
                 إرسال تذكير واتساب للعميل
               </a>`
            : '<span class="wa-unavailable">رقم واتساب العميل غير صالح لإرسال التذكير</span>')
          : ''}
      </div>
    </div>

    ${overdue ? `
      <div class="notice notice-warn">
        <span><strong>عقد متأخر:</strong> تجاوز تاريخ الاستحقاق (${esc(formatDate(c.due_date))}) وما زال هناك رصيد متبقٍ قدره ${esc(formatMoney(remaining, currency))}. يمكنك إرسال تذكير واتساب للعميل.</span>
      </div>` : ''}

    <div class="detail-grid">
      <section class="detail-card">
        <h3>بيانات العميل</h3>
        <dl class="detail-list">
          <div><dt>الاسم</dt><dd>${esc(row.customer?.name || '—')}</dd></div>
          <div><dt>واتساب</dt><dd dir="ltr" class="dd-ltr">${esc(row.customer?.whatsapp_number || '—')}</dd></div>
          <div><dt>العنوان</dt><dd>${row.customer?.address ? esc(row.customer.address) : '—'}</dd></div>
        </dl>
      </section>
      <section class="detail-card">
        <h3>بيانات العقد</h3>
        <dl class="detail-list detail-list-2col">
          <div><dt>إجمالي العقد</dt><dd>${esc(formatMoney(c.total_amount, currency))}</dd></div>
          <div><dt>المقدم</dt><dd>${esc(formatMoney(c.down_payment, currency))}</dd></div>
          <div><dt>المموّل (أصل التقسيط)</dt><dd>${esc(formatMoney(c.financed_amount, currency))}</dd></div>
          <div><dt>إجمالي المدفوع</dt><dd>${esc(formatMoney(row.paid, currency))}</dd></div>
          <div><dt>المتبقي</dt><dd><strong>${esc(formatMoney(remaining, currency))}</strong></dd></div>
          <div><dt>حالة الدفع</dt><dd>${row.displayStatus === 'completed' ? 'مسدد بالكامل' : 'مدفوع جزئياً'}</dd></div>
          <div><dt>تاريخ بداية العقد</dt><dd>${esc(formatDate(c.start_date))}</dd></div>
          <div><dt>تاريخ الاستحقاق</dt><dd>${c.due_date ? esc(formatDate(c.due_date)) : '—'}</dd></div>
          <div><dt>تاريخ الإنشاء</dt><dd>${esc(formatDateTime(c.created_at))}</dd></div>
          ${c.notes ? `<div><dt>ملاحظات العقد</dt><dd>${esc(c.notes)}</dd></div>` : ''}
        </dl>
      </section>
    </div>

    <section class="detail-card" id="inst-payments-card">
      <div class="detail-card-head">
        <h3>سجل دفعات العقد (${row.payments.length})</h3>
        <span class="payment-note">الصافي المدفوع: <strong>${esc(formatMoney(row.paid, currency))}</strong></span>
      </div>
      ${row.payments.length ? `
      <div class="table-wrap">
        <table class="admin-table payments-table responsive-cards">
          <thead>
            <tr>
              <th scope="col">الإيصال</th>
              <th scope="col">النوع</th>
              <th scope="col">المبلغ</th>
              <th scope="col">طريقة الدفع</th>
              <th scope="col">التاريخ</th>
              <th scope="col">ملاحظات</th>
              <th scope="col">إجراء</th>
            </tr>
          </thead>
          <tbody>
            ${row.payments.map((p) => {
              const neg = Number(p.amount) < 0;
              return `
              <tr data-payment-id="${esc(p.id)}">
                <td data-label="الإيصال"><strong dir="ltr">${esc(p.receipt_number || '—')}</strong></td>
                <td data-label="النوع">${esc(PAYMENT_ENTRY_TYPES[p.entry_type] || p.entry_type || '—')}${p.reversal_of ? ' <span class="payment-note">(قيد عكسي)</span>' : ''}</td>
                <td data-label="المبلغ" class="cell-price"><strong class="${neg ? 'tx-out' : ''}">${esc(formatMoney(p.amount, currency))}</strong></td>
                <td data-label="طريقة الدفع">${esc(p.payment_method_name || '—')}</td>
                <td data-label="التاريخ" class="cell-nowrap">${esc(formatDateTime(p.payment_date))}</td>
                <td data-label="ملاحظات" class="cell-notes">${p.notes ? esc(p.notes) : '—'}</td>
                <td data-label="إجراء">${canReverse(p, row.payments)
                  ? `<button class="btn btn-ghost btn-xs btn-danger-ghost" type="button" data-inst-action="reverse" data-payment-id="${esc(p.id)}">عكس الدفعة</button>`
                  : '—'}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>` : stateBox({ title: 'لا توجد دفعات مسجلة على هذا العقد بعد', text: 'سجّل أول دفعة من النموذج أدناه.' })}
    </section>

    ${active ? `
    <section class="detail-card" id="inst-payment-form-card">
      <form class="order-action-form" data-inst-form="payment" novalidate>
        <h4 class="action-form-title">تسجيل دفعة قسط</h4>
        <div class="form-grid">
          <div class="field">
            <label for="inst-pay-amount">المبلغ المستلم *</label>
            <input id="inst-pay-amount" type="number" min="0.01" step="0.01" max="${remaining}" dir="ltr" placeholder="حتى ${remaining.toFixed(2)}">
            <small class="field-hint">الرصيد المتبقي: ${esc(formatMoney(remaining, currency))} — دفعات مرنة بأي مبلغ حتى المتبقي.</small>
          </div>
          <div class="field">
            <label for="inst-pay-method">طريقة الدفع *</label>
            <select id="inst-pay-method" ${activeMethods.length ? '' : 'disabled'}>${methodOptionsHtml()}</select>
            <small class="field-hint">${activeMethods.length ? 'طرق الدفع النشطة فقط.' : 'لا توجد طرق دفع نشطة — أضف طريقة من الإعدادات.'}</small>
          </div>
          <div class="field">
            <label for="inst-pay-date">تاريخ ووقت استلام الدفعة *</label>
            <input id="inst-pay-date" type="datetime-local" value="${esc(nowInput)}" max="${esc(nowInput)}">
          </div>
          <div class="field">
            <label for="inst-pay-notes">ملاحظات (اختياري)</label>
            <input id="inst-pay-notes" type="text" maxlength="1000" placeholder="مثال: دفعة شهر يناير">
          </div>
        </div>
        <div class="order-action-row">
          <button class="btn btn-primary" type="submit" data-inst-submit="payment" ${activeMethods.length ? '' : 'disabled'}>تسجيل الدفعة</button>
          <button class="btn btn-ghost" type="button" data-inst-action="fill-remaining">ملء كامل المتبقي (${esc(formatMoney(remaining, currency))})</button>
        </div>
        <p class="action-hint">سيُسجَّل إيصال دفعة مرتبط بالعقد. عند وصول المدفوع إلى إجمالي العقد يصبح العقد «مكتمل» وحالة دفع الطلب «مدفوع». لا يمكن تعديل أو حذف الدفعات؛ التصحيح عبر «عكس الدفعة».</p>
      </form>
    </section>` : `
    <div class="order-actions-card">
      <p class="action-hint">${c.contract_status === 'completed'
        ? 'العقد مسدد بالكامل — لا يمكن تسجيل دفعات جديدة. يمكن دائماً عكس دفعة سابقة لتصحيح خطأ إدخال.'
        : 'هذا العقد ملغي ولا يمكن تسجيل دفعات جديدة.'}</p>
    </div>`}`;
}

function renderDetail() {
  const body = modalBody();
  if (!body || !state.detailId) return;
  const row = currentRow();
  if (!row) {
    body.innerHTML = stateBox({ title: 'العقد غير موجود', text: 'ربما تم حذف العقد أو أن الرابط غير صحيح.', error: true });
    return;
  }
  document.getElementById('installment-modal-title').textContent = `عقد التقسيط ${row.contract.contract_number}`;
  body.innerHTML = detailHtml(row);
}

function openContractModal(contractId) {
  const modal = modalEl();
  if (!modal) return;
  state.detailId = contractId;
  state.idem = { payment: uuid(), reversal: {} };
  state.detailBusy = false;
  document.getElementById('installment-modal-title').textContent = 'عقد التقسيط';
  modalBody().innerHTML = stateBox({ title: 'جارٍ تحميل بيانات العقد…', spinner: true });
  openModal(modal);
  if (state.loaded) renderDetail();
}

async function openContract(contractId) {
  await ensureLoaded();
  openContractModal(contractId);
}

/* ============================ الإجراءات ============================ */

async function handleRecordPayment(form) {
  const row = currentRow();
  if (!row || state.detailBusy) return;
  const c = row.contract;
  const currency = ctxRef.getCurrency();
  const remaining = round2(row.remaining);
  const amountRaw = (form.querySelector('#inst-pay-amount')?.value || '').trim();
  const methodId = form.querySelector('#inst-pay-method')?.value || '';
  const dateRaw = form.querySelector('#inst-pay-date')?.value || '';
  const notes = (form.querySelector('#inst-pay-notes')?.value || '').trim();

  if (!/^\d+(\.\d{1,2})?$/.test(amountRaw)) {
    showInstAlert('المبلغ غير صالح: أدخل رقماً أكبر من صفر بحد أقصى منزلتين عشريتين.');
    form.querySelector('#inst-pay-amount')?.focus();
    return;
  }
  const amount = round2(Number(amountRaw));
  if (amount <= 0) {
    showInstAlert('المبلغ يجب أن يكون أكبر من صفر.');
    form.querySelector('#inst-pay-amount')?.focus();
    return;
  }
  if (amount > remaining + 0.0001) {
    showInstAlert(`المبلغ المطلوب (${formatMoney(amount, currency)}) أكبر من الرصيد المتبقي (${formatMoney(remaining, currency)}).`);
    form.querySelector('#inst-pay-amount')?.focus();
    return;
  }
  const method = state.methods.find((m) => m.id === methodId && m.is_active);
  if (!method) {
    showInstAlert('اختر طريقة دفع نشطة لتحصيل الدفعة.');
    form.querySelector('#inst-pay-method')?.focus();
    return;
  }
  if (!dateRaw) {
    showInstAlert('تاريخ ووقت استلام الدفعة مطلوب.');
    form.querySelector('#inst-pay-date')?.focus();
    return;
  }
  const payDate = new Date(dateRaw);
  if (Number.isNaN(payDate.getTime())) {
    showInstAlert('تاريخ استلام الدفعة غير صالح.');
    return;
  }
  if (payDate.getTime() > Date.now() + 60000) {
    showInstAlert('لا يمكن تسجيل دفعة بتاريخ مستقبلي.');
    form.querySelector('#inst-pay-date')?.focus();
    return;
  }
  if (notes.length > 1000) {
    showInstAlert('الملاحظات طويلة جداً (الحد 1000 حرف).');
    return;
  }
  const newRemaining = round2(remaining - amount);
  const res = await confirmDialog({
    title: 'تسجيل دفعة قسط',
    message: `سيتم تسجيل دفعة بمبلغ ${formatMoney(amount, currency)} على العقد ${c.contract_number} عبر «${method.name}» بتاريخ ${formatDateTime(payDate)}. المتبقي بعد الدفعة: ${formatMoney(newRemaining, currency)}${newRemaining === 0 ? ' (سيصبح العقد مكتملاً)' : ''}.`,
    confirmText: 'تسجيل الدفعة',
  });
  if (!res.ok) return;

  const btn = form.querySelector('[data-inst-submit="payment"]');
  state.detailBusy = true;
  showInstAlert('');
  const btns = [...modalBody().querySelectorAll('[data-inst-action], [data-inst-submit]')];
  btns.forEach((b) => { b.disabled = true; });
  setBtnBusy(btn, true, 'جارٍ تسجيل الدفعة…');
  try {
    if (!state.idem.payment) state.idem.payment = uuid();
    const { data, error } = await supabase.rpc('record_installment_payment', {
      p_contract_id: c.id,
      p_amount: amount,
      p_payment_method_id: methodId,
      p_payment_date: payDate.toISOString(),
      p_notes: notes || null,
      p_idempotency_key: state.idem.payment,
    });
    if (error) throw error;
    toast(`تم تسجيل الدفعة — إيصال ${data?.receipt_number || ''}، المتبقي ${formatMoney(data?.remaining ?? newRemaining, currency)}`, 'ok');
    state.idem.payment = uuid();
    state.idem.reversal = {};
    state.detailBusy = false;
    await loadData();
    renderDetail();
  } catch (err) {
    state.detailBusy = false;
    btns.forEach((b) => { b.disabled = false; });
    setBtnBusy(btn, false);
    showInstAlert(errorMessage(err, 'تعذّر تسجيل الدفعة.'));
  }
}

async function handleReverse(btn, paymentId) {
  const row = currentRow();
  if (!row || state.detailBusy) return;
  const pay = row.payments.find((p) => p.id === paymentId);
  if (!pay) return;
  const currency = ctxRef.getCurrency();
  const res = await confirmDialog({
    title: 'عكس الدفعة',
    message: `سيتم تسجيل قيد عكسي بمبلغ ${formatMoney(-Math.abs(Number(pay.amount)), currency)} للدفعة ${pay.receipt_number} (${PAYMENT_ENTRY_TYPES[pay.entry_type] || pay.entry_type}) على العقد ${row.contract.contract_number}. سيُعاد حساب حالة العقد والمتبقي على العميل. لا يمكن حذف أو تعديل الدفعة الأصلية.`,
    confirmText: 'عكس الدفعة',
    danger: true,
    withReason: true,
    reasonRequired: true,
    reasonLabel: 'سبب العكس *',
    reasonPlaceholder: 'مثال: سُجّلت الدفعة بالخطأ / المبلغ غير صحيح',
    reasonHint: 'يظهر السبب في سجل التدقيق وقيد العكس (من 2 إلى 500 حرف).',
  });
  if (!res.ok) return;

  state.detailBusy = true;
  showInstAlert('');
  const btns = [...modalBody().querySelectorAll('[data-inst-action], [data-inst-submit]')];
  btns.forEach((b) => { b.disabled = true; });
  setBtnBusy(btn, true, 'جارٍ عكس الدفعة…');
  try {
    if (!state.idem.reversal[pay.id]) state.idem.reversal[pay.id] = uuid();
    const { data, error } = await supabase.rpc('reverse_payment', {
      p_payment_id: pay.id,
      p_reason: res.reason,
      p_idempotency_key: state.idem.reversal[pay.id],
    });
    if (error) throw error;
    toast(`تم عكس الدفعة — إيصال العكس ${data?.receipt_number || ''}`, 'ok');
    state.idem.reversal = {};
    state.detailBusy = false;
    await loadData();
    renderDetail();
  } catch (err) {
    state.detailBusy = false;
    btns.forEach((b) => { b.disabled = false; });
    setBtnBusy(btn, false);
    showInstAlert(errorMessage(err, 'تعذّر عكس الدفعة.'));
  }
}

/* ============================ ربط الأحداث ============================ */

function bindGlobalOnce() {
  if (boundGlobal) return;
  boundGlobal = true;
  const modal = modalEl();
  if (!modal) return;
  document.getElementById('installment-modal-close')?.addEventListener('click', () => closeModal(modal));
  modal.querySelector('[data-close-installment-modal]')?.addEventListener('click', () => closeModal(modal));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || isConfirmOpen()) return;
    if (isModalOpen(modal)) closeModal(modal);
  });

  const body = modalBody();
  body.addEventListener('submit', (e) => {
    const form = e.target.closest('[data-inst-form]');
    if (!form) return;
    e.preventDefault();
    if (state.detailBusy) return;
    if (form.dataset.instForm === 'payment') handleRecordPayment(form);
  });
  body.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-inst-action]');
    if (!btn || btn.disabled) return;
    const action = btn.dataset.instAction;
    if (action === 'fill-remaining') {
      const row = currentRow();
      const input = body.querySelector('#inst-pay-amount');
      if (row && input) {
        input.value = Math.max(0, row.remaining).toFixed(2);
        input.focus();
      }
      return;
    }
    if (action === 'reverse') { handleReverse(btn, btn.dataset.paymentId); }
  });
}

/* ============================ التركيب ============================ */

export function mountInstallments(el, ctx) {
  ctxRef = ctx;
  if (el._installmentsApi) {
    el._installmentsApi.refresh();
    return;
  }

  el.innerHTML = `
    <div id="inst-summary" class="stats-grid"></div>
    <div class="card card-flush orders-card">
      <div class="card-head card-head-table orders-head">
        <div>
          <h2>عقود التقسيط</h2>
          <p class="card-sub" id="inst-count"></p>
        </div>
        <div class="filter-field filter-search orders-search">
          <label class="sr-only" for="inst-search">بحث في عقود التقسيط</label>
          <input id="inst-search" type="search" placeholder="ابحث برقم العقد أو اسم العميل أو رقم الطلب أو واتساب…" autocomplete="off">
        </div>
      </div>
      <div id="inst-chips" class="chips orders-chips" role="group" aria-label="تصفية العقود حسب الحالة"></div>
      <div id="inst-list"></div>
      <div id="inst-pager" class="pager"></div>
    </div>`;

  els = {
    summary: el.querySelector('#inst-summary'),
    count: el.querySelector('#inst-count'),
    search: el.querySelector('#inst-search'),
    chips: el.querySelector('#inst-chips'),
    list: el.querySelector('#inst-list'),
    pager: el.querySelector('#inst-pager'),
  };

  searchDebounced = debounce(() => {
    state.page = 0;
    renderList();
  }, 250);

  els.search.addEventListener('input', () => {
    state.search = els.search.value;
    searchDebounced();
  });
  els.search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      state.search = els.search.value;
      state.page = 0;
      renderList();
    }
  });
  els.chips.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip]');
    if (!chip) return;
    state.status = chip.dataset.chip;
    state.page = 0;
    renderChips();
    renderList();
  });
  els.list.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-inst-action]');
    if (!btn || btn.disabled) return;
    const action = btn.dataset.instAction;
    if (action === 'retry') { loadData(); return; }
    if (action === 'open') { openContract(btn.dataset.id); }
  });
  els.pager.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-inst-action]');
    if (!btn || btn.disabled) return;
    if (btn.dataset.instAction === 'prev-page' && state.page > 0) { state.page -= 1; renderList(); }
    if (btn.dataset.instAction === 'next-page') { state.page += 1; renderList(); }
  });

  bindGlobalOnce();

  el._installmentsApi = {
    refresh: () => loadData(),
    openContract: (id) => openContract(id),
  };
  loadData();
}
