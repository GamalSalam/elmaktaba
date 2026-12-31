// =====================================================================
// js/inventory.js — المخزون: أرصدة المنتجات، تسوية المخزون، سجل الحركات
// ---------------------------------------------------------------------
// * التسوية عبر RPC: adjust_inventory (مع expected_stock لمنع التعارض
//   و idempotency_key لمنع التكرار).
// * سجل الحركات للقراءة فقط (inventory_transactions — إدخال فقط).
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import { esc, formatDateTime, formatMoney, toast, uuid } from './utils.js';
import {
  TX_TYPES, statusBadge, openModal, closeModal, isModalOpen, isConfirmOpen, setBtnBusy, stateBox,
} from './admin-ui.js';

const state = {
  products: [],
  search: '',
  onlyLow: false,
  loading: false,
  txProduct: 'all',
  txType: 'all',
  txLoading: false,
  texps: [],
};

let els = {};
let ctxRef = null;
let modalBound = false;
let stockState = null; // { product, idemKey }

function availableOf(p) {
  return Number(p.stock_quantity || 0) - Number(p.reserved_quantity || 0);
}

function isLow(p) {
  const threshold = Number(ctxRef?.getSettings()?.low_stock_threshold ?? 5);
  const avail = availableOf(p);
  return p.is_active && avail <= threshold;
}

/* ============================ تحميل المنتجات ============================ */

async function loadProducts() {
  state.loading = true;
  renderProducts();
  const { data, error } = await supabase
    .from('products')
    .select('id,sku,name,image_path,sale_price,stock_quantity,reserved_quantity,sold_quantity,is_active')
    .order('name', { ascending: true });
  state.loading = false;
  if (error) {
    els.productsBox.innerHTML = stateBox({
      title: 'تعذّر تحميل أرصدة المخزون',
      text: errorMessage(error),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-action="retry-products">إعادة المحاولة</button>',
    });
    return;
  }
  state.products = data || [];
  renderSummary();
  renderProducts();
  renderTxProductFilter();
}

function renderSummary() {
  const threshold = Number(ctxRef?.getSettings()?.low_stock_threshold ?? 5);
  const totalStock = state.products.reduce((s, p) => s + Number(p.stock_quantity || 0), 0);
  const totalReserved = state.products.reduce((s, p) => s + Number(p.reserved_quantity || 0), 0);
  const lowCount = state.products.filter((p) => p.is_active && availableOf(p) > 0 && availableOf(p) <= threshold).length;
  const outCount = state.products.filter((p) => p.is_active && availableOf(p) <= 0).length;
  const value = state.products.reduce((s, p) => s + Number(p.stock_quantity || 0) * Number(p.sale_price || 0), 0);

  els.summary.innerHTML = `
    <div class="stat-card">
      <span class="stat-label">إجمالي القطع بالمخزن</span>
      <strong class="stat-value">${totalStock}</strong>
      <span class="stat-foot">${state.products.length} صنف مسجّل</span>
    </div>
    <div class="stat-card">
      <span class="stat-label">كميات محجوزة لطلبات</span>
      <strong class="stat-value">${totalReserved}</strong>
      <span class="stat-foot">تُحرَّر تلقائياً عند الإلغاء أو انتهاء الصلاحية</span>
    </div>
    <div class="stat-card stat-warn">
      <span class="stat-label">أصناف كمية محدودة</span>
      <strong class="stat-value">${lowCount}</strong>
      <span class="stat-foot">المتاح ≤ ${threshold}</span>
    </div>
    <div class="stat-card stat-fail">
      <span class="stat-label">أصناف غير متاحة</span>
      <strong class="stat-value">${outCount}</strong>
      <span class="stat-foot">المتاح = 0</span>
    </div>
    <div class="stat-card">
      <span class="stat-label">قيمة المخزون بسعر البيع</span>
      <strong class="stat-value stat-value-sm">${esc(formatMoney(value, ctxRef.getCurrency()))}</strong>
      <span class="stat-foot">تقديرية = الرصيد × سعر البيع</span>
    </div>`;
}

function filteredProducts() {
  const q = state.search.trim().toLowerCase();
  return state.products.filter((p) => {
    if (state.onlyLow && !(p.is_active && isLow(p))) return false;
    if (q) {
      const hay = `${p.name || ''} ${p.sku || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderProducts() {
  if (!els.productsBox) return;
  if (state.loading) {
    els.productsBox.innerHTML = stateBox({ title: 'جارٍ تحميل المخزون…', spinner: true });
    return;
  }
  if (!state.products.length) {
    els.productsBox.innerHTML = stateBox({
      title: 'لا توجد منتجات بعد',
      text: 'أضف المنتجات أولاً من تبويب «المنتجات» ثم عد هنا لتعديل أرصدة المخزون.',
    });
    return;
  }
  const rows = filteredProducts();
  if (!rows.length) {
    els.productsBox.innerHTML = stateBox({
      title: 'لا توجد نتائج مطابقة',
      text: state.onlyLow ? 'لا توجد أصناف منخفضة أو غير متاحة ضمن البحث الحالي.' : 'جرّب تعديل عبارة البحث.',
    });
    return;
  }
  const threshold = Number(ctxRef?.getSettings()?.low_stock_threshold ?? 5);
  els.productsBox.innerHTML = `
    <div class="table-wrap">
      <table class="admin-table responsive-cards">
        <thead>
          <tr>
            <th scope="col">المنتج</th>
            <th scope="col">إجمالي المخزون</th>
            <th scope="col">محجوز</th>
            <th scope="col">المتاح للبيع</th>
            <th scope="col">الحالة</th>
            <th scope="col">إجراء</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((p) => {
            const avail = availableOf(p);
            let badge = '<span class="badge-status st-ok">متاح</span>';
            if (!p.is_active) badge = '<span class="badge-status st-muted">منتج معطّل</span>';
            else if (avail <= 0) badge = '<span class="badge-status st-fail">غير متاح</span>';
            else if (avail <= threshold) badge = '<span class="badge-status st-warn">كمية محدودة</span>';
            return `
              <tr data-id="${esc(p.id)}">
                <td data-label="المنتج">
                  <div class="product-cell-text">
                    <strong>${esc(p.name)}</strong>
                    <span class="product-sku" dir="ltr">${esc(p.sku)}</span>
                  </div>
                </td>
                <td data-label="إجمالي المخزون"><strong>${Number(p.stock_quantity || 0)}</strong></td>
                <td data-label="محجوز">${Number(p.reserved_quantity || 0)}</td>
                <td data-label="المتاح للبيع"><strong>${avail}</strong></td>
                <td data-label="الحالة">${badge}</td>
                <td data-label="إجراء">
                  <button class="btn btn-primary btn-sm" type="button" data-action="adjust">تسوية المخزون</button>
                </td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>`;
}

/* ============================ سجل الحركات ============================ */

function renderTxProductFilter() {
  if (!els.txProduct) return;
  const cur = state.txProduct;
  els.txProduct.innerHTML = `<option value="all">كل المنتجات</option>${
    state.products.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.sku)})</option>`).join('')
  }`;
  if (cur !== 'all' && !state.products.some((p) => p.id === cur)) state.txProduct = 'all';
  els.txProduct.value = state.txProduct;
}

function txQtyText(type, quantity) {
  const q = Number(quantity || 0);
  if (type === 'opening' || type === 'adjustment_in') return `<span class="tx-in">+${q}</span>`;
  if (type === 'adjustment_out' || type === 'sale') return `<span class="tx-out">−${q}</span>`;
  if (type === 'reserve') return `<span class="tx-hold">حجز ${q}</span>`;
  return `<span class="tx-release">تحرير ${q}</span>`;
}

async function loadTransactions() {
  if (!els.txBox) return;
  state.txLoading = true;
  els.txBox.innerHTML = stateBox({ title: 'جارٍ تحميل سجل الحركات…', spinner: true });
  let query = supabase
    .from('inventory_transactions')
    .select('id,product_id,transaction_type,quantity,stock_after,reserved_after,order_id,notes,created_at,products(name,sku),orders(order_number)')
    .order('created_at', { ascending: false })
    .limit(150);
  if (state.txProduct !== 'all') query = query.eq('product_id', state.txProduct);
  if (state.txType !== 'all') query = query.eq('transaction_type', state.txType);

  const { data, error } = await query;
  state.txLoading = false;
  if (error) {
    els.txBox.innerHTML = stateBox({ title: 'تعذّر تحميل سجل الحركات', text: errorMessage(error), error: true });
    return;
  }
  const rows = data || [];
  if (!rows.length) {
    els.txBox.innerHTML = stateBox({ title: 'لا توجد حركات مخزون بعد', text: 'ستظهر هنا حركات الرصيد الافتتاحي والتسويات والحجوزات والبيع.' });
    return;
  }
  els.txBox.innerHTML = `
    <div class="table-wrap">
      <table class="admin-table tx-table responsive-cards">
        <thead>
          <tr>
            <th scope="col">التاريخ</th>
            <th scope="col">المنتج</th>
            <th scope="col">نوع الحركة</th>
            <th scope="col">الكمية</th>
            <th scope="col">بعد الحركة</th>
            <th scope="col">الطلب</th>
            <th scope="col">ملاحظات</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map((t) => {
            const prod = Array.isArray(t.products) ? t.products[0] : t.products;
            const order = Array.isArray(t.orders) ? t.orders[0] : t.orders;
            return `
              <tr>
                <td data-label="التاريخ" class="cell-nowrap">${esc(formatDateTime(t.created_at))}</td>
                <td data-label="المنتج">
                  <div class="product-cell-text">
                    <strong>${esc(prod?.name || '—')}</strong>
                    <span class="product-sku" dir="ltr">${esc(prod?.sku || '')}</span>
                  </div>
                </td>
                <td data-label="نوع الحركة">${statusBadge(TX_TYPES, t.transaction_type)}</td>
                <td data-label="الكمية" class="cell-nowrap">${txQtyText(t.transaction_type, t.quantity)}</td>
                <td data-label="بعد الحركة" class="cell-nowrap"><small>مخزون ${Number(t.stock_after)} • محجوز ${Number(t.reserved_after)}</small></td>
                <td data-label="الطلب" class="cell-nowrap">${order?.order_number ? `<span class="order-tag" dir="ltr">${esc(order.order_number)}</span>` : '—'}</td>
                <td data-label="ملاحظات" class="cell-notes">${t.notes ? esc(t.notes) : '—'}</td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>
    <p class="table-foot-note">يُعرض آخر 150 حركة حسب عوامل التصفية المحددة.</p>`;
}

/* ============================ نافذة التسوية ============================ */

function stockModalEls() {
  return {
    modal: document.getElementById('stock-modal'),
    title: document.getElementById('stock-modal-title'),
    body: document.getElementById('stock-modal-body'),
  };
}

function openStockModal(product) {
  stockState = { product, idemKey: uuid() };
  const { title, body } = stockModalEls();
  const stock = Number(product.stock_quantity || 0);
  const reserved = Number(product.reserved_quantity || 0);
  const avail = stock - reserved;

  title.textContent = `تسوية المخزون: ${product.name}`;
  body.innerHTML = `
    <div class="stock-summary">
      <div><span>الرصيد الحالي</span><strong>${stock}</strong></div>
      <div><span>محجوز لطلبات</span><strong>${reserved}</strong></div>
      <div><span>المتاح للبيع</span><strong>${avail}</strong></div>
    </div>
    <form id="stock-form" class="form-grid" novalidate>
      <div class="field">
        <label for="sf-mode">نوع العملية <span class="req">*</span></label>
        <select id="sf-mode" name="mode">
          <option value="in">إضافة إلى المخزون (توريد / مرتجع)</option>
          <option value="out">خصم من المخزون (صرف / تالف)</option>
          <option value="set">تعيين الرصيد الفعلي (جرد)</option>
        </select>
      </div>
      <div class="field">
        <label for="sf-qty" id="sf-qty-label">الكمية المضافة <span class="req">*</span></label>
        <input id="sf-qty" name="quantity" type="number" min="1" step="1" inputmode="numeric" dir="ltr" value="1" required>
        <small class="field-hint" id="sf-qty-hint"></small>
      </div>
      <div class="field field-full">
        <label for="sf-reason">سبب التسوية <span class="req">*</span></label>
        <textarea id="sf-reason" name="reason" rows="2" maxlength="500" placeholder="مثال: توريد جديد من المورد — فاتورة رقم 123" required></textarea>
        <small class="field-hint">مطلوب من 2 إلى 500 حرف، ويُسجَّل في سجل الحركات وسجل التدقيق.</small>
      </div>
      <div id="sf-alert" class="inline-alert field-full" role="alert" hidden></div>
      <div class="modal-foot field-full">
        <button type="button" class="btn btn-ghost" data-stock-cancel>إلغاء</button>
        <button type="submit" id="sf-submit" class="btn btn-primary">تنفيذ التسوية</button>
      </div>
    </form>`;

  const form = body.querySelector('#stock-form');
  const modeSel = form.mode;
  const qtyInput = form.quantity;
  const qtyLabel = body.querySelector('#sf-qty-label');
  const qtyHint = body.querySelector('#sf-qty-hint');
  const alertBox = body.querySelector('#sf-alert');

  function syncMode() {
    const mode = modeSel.value;
    alertBox.hidden = true;
    if (mode === 'in') {
      qtyLabel.innerHTML = 'الكمية المضافة <span class="req">*</span>';
      qtyInput.min = '1';
      qtyHint.textContent = `سيصبح الرصيد ${stock} + الكمية.`;
    } else if (mode === 'out') {
      qtyLabel.innerHTML = 'الكمية المخصومة <span class="req">*</span>';
      qtyInput.min = '1';
      qtyHint.textContent = `الحد الأقصى للخصم هو المتاح (${avail}) حتى لا يقل الرصيد عن المحجوز (${reserved}).`;
    } else {
      qtyLabel.innerHTML = 'الرصيد الفعلي الجديد <span class="req">*</span>';
      qtyInput.min = String(reserved);
      qtyHint.textContent = `أدخل العدد الفعلي الموجود بالمخزن (لا يقل عن المحجوز ${reserved}).`;
      qtyInput.value = String(stock);
    }
  }
  modeSel.addEventListener('change', syncMode);
  syncMode();

  form.querySelector('[data-stock-cancel]').addEventListener('click', () => closeStockModal());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!stockState) return;
    alertBox.hidden = true;
    const mode = modeSel.value;
    const raw = qtyInput.value.trim();
    const reason = form.reason.value.trim();

    const showErr = (msg, field) => {
      alertBox.textContent = msg;
      alertBox.hidden = false;
      if (field) field.focus();
    };
    if (!/^\d+$/.test(raw)) return showErr('أدخل رقماً صحيحاً غير سالب.', qtyInput);
    const val = Number(raw);
    if (val > 10000000) return showErr('الرقم كبير جداً.', qtyInput);
    if (mode === 'in' && val < 1) return showErr('الكمية المضافة يجب أن تكون 1 على الأقل.', qtyInput);
    if (mode === 'out' && val < 1) return showErr('الكمية المخصومة يجب أن تكون 1 على الأقل.', qtyInput);
    let delta;
    if (mode === 'in') delta = val;
    else if (mode === 'out') delta = -val;
    else delta = val - stock;
    if (delta === 0) return showErr('لا يوجد تغيير في المخزون؛ الرصيد الجديد مساوٍ للرصيد الحالي.', qtyInput);
    if (mode === 'out' && val > avail) return showErr(`لا يمكن خصم ${val}؛ المتاح للبيع ${avail} فقط (المحجوز ${reserved} لا يُمس).`, qtyInput);
    if (mode === 'set' && val < reserved) return showErr(`الرصيد الجديد لا يمكن أن يقل عن المحجوز (${reserved}).`, qtyInput);
    if (reason.length < 2 || reason.length > 500) return showErr('سبب التسوية مطلوب (من 2 إلى 500 حرف).', form.reason);

    const btn = form.querySelector('#sf-submit');
    setBtnBusy(btn, true, 'جارٍ التنفيذ…');
    try {
      const { data, error } = await supabase.rpc('adjust_inventory', {
        p_product_id: stockState.product.id,
        p_quantity_delta: delta,
        p_expected_stock: stock,
        p_reason: reason,
        p_idempotency_key: stockState.idemKey,
      });
      if (error) throw error;
      const newStock = Number(data?.stock_quantity ?? stock + delta);
      toast(`تم تحديث المخزون. الرصيد الجديد: ${newStock}`, 'ok');
      closeStockModal();
      await loadProducts();
      await loadTransactions();
    } catch (err) {
      setBtnBusy(btn, false);
      const msg = errorMessage(err, 'تعذّر تنفيذ التسوية.');
      const stale = /أعد تحميل الصفحة|المتوقع/.test(msg);
      if (stale) {
        alertBox.innerHTML = `${esc(msg)} <button type="button" class="btn btn-ghost btn-sm" data-action="reload-stale">إعادة تحميل البيانات</button>`;
      } else {
        alertBox.textContent = msg;
      }
      alertBox.hidden = false;
      alertBox.querySelector('[data-action="reload-stale"]')?.addEventListener('click', async () => {
        closeStockModal();
        await loadProducts();
        toast('تم تحديث الأرصدة؛ أعد فتح التسوية.', 'ok');
      });
    }
  });

  openModal(document.getElementById('stock-modal'), qtyInput);
}

function closeStockModal() {
  closeModal(document.getElementById('stock-modal'));
  stockState = null;
}

/* ============================ التركيب ============================ */

export function mountInventory(el, ctx) {
  ctxRef = ctx;
  if (el._inventoryApi) {
    el._inventoryApi.refresh();
    return;
  }

  el.innerHTML = `
    <div id="inv-summary" class="stats-grid"></div>
    <div class="page-toolbar page-toolbar-slim">
      <div class="toolbar-filters">
        <div class="filter-field filter-search">
          <label class="sr-only" for="inv-search">بحث بالاسم أو الكود</label>
          <input id="inv-search" type="search" placeholder="ابحث باسم المنتج أو الكود…" autocomplete="off">
        </div>
        <label class="check-line check-line-inline"><input type="checkbox" id="inv-only-low"> عرض النواقص فقط (كمية محدودة أو غير متاح)</label>
      </div>
      <div class="toolbar-actions">
        <button class="btn btn-ghost btn-sm" type="button" id="inv-refresh">تحديث</button>
      </div>
    </div>

    <div class="card card-flush">
      <div class="card-head card-head-table">
        <div>
          <h2>أرصدة المخزون</h2>
          <p class="card-sub">المتاح = إجمالي المخزون − الكميات المحجوزة لطلبات معتمدة. عدّل الكميات عبر «تسوية المخزون».</p>
        </div>
      </div>
      <div id="inv-products-box"></div>
    </div>

    <div class="card card-flush">
      <div class="card-head card-head-table">
        <div>
          <h2>سجل حركات المخزون</h2>
          <p class="card-sub">سجل غير قابل للتعديل: رصيد افتتاحي، تسويات، حجوزات، تحرير، ومبيعات.</p>
        </div>
        <div class="toolbar-filters">
          <div class="filter-field">
            <label class="sr-only" for="tx-product">تصفية حسب المنتج</label>
            <select id="tx-product"><option value="all">كل المنتجات</option></select>
          </div>
          <div class="filter-field">
            <label class="sr-only" for="tx-type">تصفية حسب نوع الحركة</label>
            <select id="tx-type">
              <option value="all">كل أنواع الحركة</option>
              ${Object.entries(TX_TYPES).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('')}
            </select>
          </div>
          <button class="btn btn-ghost btn-sm" type="button" id="tx-refresh">تحديث السجل</button>
        </div>
      </div>
      <div id="inv-tx-box"></div>
    </div>`;

  els = {
    summary: el.querySelector('#inv-summary'),
    productsBox: el.querySelector('#inv-products-box'),
    txBox: el.querySelector('#inv-tx-box'),
    search: el.querySelector('#inv-search'),
    onlyLow: el.querySelector('#inv-only-low'),
    refreshBtn: el.querySelector('#inv-refresh'),
    txProduct: el.querySelector('#tx-product'),
    txType: el.querySelector('#tx-type'),
    txRefresh: el.querySelector('#tx-refresh'),
  };

  els.search.addEventListener('input', () => {
    state.search = els.search.value;
    renderProducts();
  });
  els.onlyLow.addEventListener('change', () => {
    state.onlyLow = els.onlyLow.checked;
    renderProducts();
  });
  els.refreshBtn.addEventListener('click', async () => {
    await loadProducts();
    await loadTransactions();
  });
  els.txProduct.addEventListener('change', () => {
    state.txProduct = els.txProduct.value;
    loadTransactions();
  });
  els.txType.addEventListener('change', () => {
    state.txType = els.txType.value;
    loadTransactions();
  });
  els.txRefresh.addEventListener('click', loadTransactions);

  els.productsBox.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'retry-products') { loadProducts(); return; }
    if (btn.dataset.action === 'adjust') {
      const row = btn.closest('tr[data-id]');
      const product = state.products.find((p) => p.id === row?.dataset.id);
      if (product) openStockModal(product);
    }
  });

  if (!modalBound) {
    modalBound = true;
    const modal = stockModalEls().modal;
    document.getElementById('stock-modal-close').addEventListener('click', () => closeStockModal());
    modal.querySelector('[data-close-stock-modal]').addEventListener('click', () => closeStockModal());
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || isConfirmOpen()) return;
      if (isModalOpen(modal)) closeStockModal();
    });
  }

  el._inventoryApi = {
    refresh: async () => {
      await loadProducts();
      await loadTransactions();
    },
  };
  loadProducts();
  loadTransactions();
}
