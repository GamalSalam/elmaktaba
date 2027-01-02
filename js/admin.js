// =====================================================================
// js/admin.js — هيكل لوحة التحكم، الحارس، التنقل، لوحة القيادة
// ---------------------------------------------------------------------
// * حارس الصفحة (auth.js) يوجّه غير المدير إلى login.html؛ الحماية
//   الحقيقية في RLS و RPC (private.assert_admin).
// * التبويبات: dashboard / orders / fulfillment / installments / products /
//   inventory / categories / reports / settings
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import { esc, formatMoney, formatDateTime, toast, toLocalDateInput } from './utils.js';
import { guardAdminPage, adminLogout } from './auth.js';
import {
  ORDER_STATUS, PAYMENT_STATUS, statusBadge, orderNeedsAttention,
  setBtnBusy, stateBox,
} from './admin-ui.js';
import { mountOrders, openOrderFromOutside } from './orders.js';
import { mountFulfillment } from './fulfillment.js';
import { mountInstallments } from './installments.js';
import { mountProducts } from './products.js';
import { mountInventory } from './inventory.js';
import { mountSettings, mountCategories } from './settings.js';
import { mountReports } from './reports.js';

const LOGIN_URL = 'login.html';

const TABS = {
  dashboard: { title: 'لوحة القيادة', sub: 'نظرة سريعة على الطلبات التي تحتاج متابعة والمخزون' },
  orders: { title: 'الطلبات', sub: 'مراجعة الطلبات، الاعتماد والحجز، تأكيد الدفع، البيع المباشر أو بالتقسيط، وعكس الدفعات' },
  fulfillment: { title: 'التجهيز', sub: 'متابعة الطلبات بعد تأكيد البيع: بدء التجهيز، جاهز للاستلام، تسجيل التسليم، وطباعة قائمة التجهيز' },
  installments: { title: 'التقسيط', sub: 'عقود التقسيط المرن، تسجيل دفعات الأقساط، عكس الدفعات، العقود المتأخرة وتذكير واتساب' },
  products: { title: 'المنتجات', sub: 'إضافة وتعديل المنتجات، الصور، الاستيراد والتصدير من CSV' },
  inventory: { title: 'المخزون', sub: 'أرصدة المخزون وتسوياته وسجل الحركات' },
  categories: { title: 'التصنيفات', sub: 'إضافة وتعديل وتعطيل تصنيفات المنتجات' },
  reports: { title: 'التقارير', sub: 'تقارير المبيعات والمقبوضات والمخزون وأرصدة العملاء مع تصدير CSV' },
  settings: { title: 'الإعدادات', sub: 'بيانات المتجر، رقم واتساب المكتب، وطرق الدفع' },
};

const state = {
  ready: false,
  auth: null,
  settings: null,
  tab: 'dashboard',
  shellBound: false,
};

const $ = (id) => document.getElementById(id);

// استبدال أي صورة منتج معطّلة بصور البديل (التقاط مرحلة الـ error قبل عدم ظهورها)
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement)) return;
  const fallback = img.dataset?.fallback;
  if (fallback && img.getAttribute('src') !== fallback) img.src = fallback;
}, true);

/* ============================ إعدادات المتجر ============================ */

function applySettingsToShell() {
  const name = state.settings?.store_name || 'المكتبة';
  const brand = $('admin-store-name');
  if (brand) brand.textContent = name;
  // نحافظ على عنوان التبويب الحالي بدل إعادة العنوان العام بعد حفظ الإعدادات
  const tabTitle = TABS[state.tab]?.title || 'لوحة التحكم';
  document.title = `${tabTitle} | ${name}`;
}

async function loadSettings(prefetched) {
  if (prefetched) {
    state.settings = prefetched;
    applySettingsToShell();
    return prefetched;
  }
  const { data, error } = await supabase.from('settings').select('*').eq('id', 1).maybeSingle();
  if (error) {
    toast(`تعذّر تحميل الإعدادات: ${errorMessage(error)}`, 'error');
    return state.settings;
  }
  if (data) state.settings = data;
  applySettingsToShell();
  return state.settings;
}

/* ============================ السياق المشترك ============================ */

const ctx = {
  get who() { return state.auth?.who || null; },
  get session() { return state.auth?.session || null; },
  getSettings: () => state.settings,
  getCurrency: () => state.settings?.currency || 'EGP',
  loadSettings,
  goTab: (tab) => switchTab(tab, { updateHash: true }),
  refreshOrdersBadge,
  refreshAll: () => manualRefresh(),
  openContract: (contractId) => {
    switchTab('installments', { updateHash: true });
    paneOf('installments')?._installmentsApi?.openContract(contractId);
  },
};

/* ============================ شارة الطلبات ============================ */

async function refreshOrdersBadge() {
  const badge = $('nav-orders-badge');
  if (!badge) return;
  try {
    const [a, b, c] = await Promise.all([
      supabase.from('orders').select('id', { count: 'exact', head: true }).in('order_status', ['new', 'reviewing']),
      supabase.from('orders').select('id', { count: 'exact', head: true }).eq('order_status', 'awaiting_payment').eq('payment_status', 'unpaid'),
      supabase.from('orders').select('id', { count: 'exact', head: true }).eq('order_status', 'payment_submitted').eq('payment_status', 'pending_review'),
    ]);
    const n = (a.count || 0) + (b.count || 0) + (c.count || 0);
    badge.hidden = n === 0;
    badge.textContent = n > 99 ? '99+' : String(n);
  } catch {
    badge.hidden = true;
  }
}

/* ============================ انتهاء صلاحية الحجوزات ============================ */

async function expireReservations({ silent = false } = {}) {
  try {
    const { data, error } = await supabase.rpc('expire_reservations');
    if (error) throw error;
    const n = Number(data?.expired_orders || 0);
    if (n > 0 && !silent) toast(`تم تحرير ${n} حجز منتهي الصلاحية وإعادة الطلبات للمراجعة`, 'ok');
    return n;
  } catch (err) {
    if (!silent) toast(`تعذّر فحص الحجوزات المنتهية: ${errorMessage(err)}`, 'error');
    return 0;
  }
}

/* ============================ لوحة القيادة ============================ */

function dashboardSkeleton() {
  return stateBox({ title: 'جارٍ تحميل لوحة القيادة…', spinner: true });
}

async function loadDashboard() {
  const pane = $('pane-dashboard');
  if (!pane) return;
  pane.innerHTML = dashboardSkeleton();

  const settings = state.settings || {};
  const threshold = Number(settings.low_stock_threshold ?? 5);

  let counts, products, methods, pendingOrders, overdueContracts;
  try {
    const [newRes, revRes, waitRes, proofRes, readyRes, prodRes, pmRes, ordRes, contractRes] = await Promise.all([
      supabase.from('orders').select('id', { count: 'exact', head: true }).eq('order_status', 'new'),
      supabase.from('orders').select('id', { count: 'exact', head: true }).eq('order_status', 'reviewing'),
      supabase.from('orders').select('id', { count: 'exact', head: true }).eq('order_status', 'awaiting_payment').eq('payment_status', 'unpaid'),
      supabase.from('orders').select('id', { count: 'exact', head: true }).eq('order_status', 'payment_submitted'),
      supabase.from('orders').select('id', { count: 'exact', head: true }).eq('order_status', 'ready'),
      supabase.from('products').select('id,sku,name,sale_price,stock_quantity,reserved_quantity,is_active'),
      supabase.from('payment_methods').select('id').eq('is_active', true),
      supabase.from('orders')
        .select('id,order_number,customer_id,order_status,payment_status,total_amount,reservation_expires_at,created_at')
        .in('order_status', ['new', 'reviewing', 'awaiting_payment', 'payment_submitted', 'payment_confirmed'])
        .order('created_at', { ascending: false })
        .limit(8),
      supabase.from('installment_contracts').select('id,due_date,contract_status').eq('contract_status', 'active'),
    ]);
    const firstErr = [newRes, revRes, waitRes, proofRes, readyRes, prodRes, pmRes, ordRes, contractRes].find((r) => r.error)?.error;
    if (firstErr) throw firstErr;
    counts = {
      new: newRes.count || 0,
      reviewing: revRes.count || 0,
      awaiting: waitRes.count || 0,
      proof: proofRes.count || 0,
      ready: readyRes.count || 0,
    };
    products = prodRes.data || [];
    methods = pmRes.data || [];
    pendingOrders = (ordRes.data || []).slice().sort((a, b) => (
      Number(orderNeedsAttention(b)) - Number(orderNeedsAttention(a))
      || new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    ));
    const todayStr = toLocalDateInput();
    overdueContracts = (contractRes.data || []).filter((c) => c.due_date && String(c.due_date).slice(0, 10) < todayStr).length;
  } catch (err) {
    pane.innerHTML = stateBox({
      title: 'تعذّر تحميل لوحة القيادة',
      text: errorMessage(err),
      error: true,
      actionHtml: '<button class="btn btn-primary" type="button" data-dash-action="retry">إعادة المحاولة</button>',
    });
    return;
  }

  // عملاء الطلبات المعلّقة
  const customerIds = [...new Set(pendingOrders.map((o) => o.customer_id).filter(Boolean))];
  const customers = new Map();
  if (customerIds.length) {
    const { data: custs } = await supabase.from('customers').select('id,name,whatsapp_number').in('id', customerIds);
    for (const c of custs || []) customers.set(c.id, c);
  }

  const activeProducts = products.filter((p) => p.is_active);
  const availOf = (p) => Number(p.stock_quantity || 0) - Number(p.reserved_quantity || 0);
  const lowList = activeProducts
    .filter((p) => availOf(p) <= threshold)
    .sort((a, b) => availOf(a) - availOf(b) || String(a.name).localeCompare(String(b.name), 'ar'));
  const outCount = lowList.filter((p) => availOf(p) <= 0).length;
  const currency = ctx.getCurrency();

  const notices = [];
  if (!settings.store_whatsapp) {
    notices.push(`
      <div class="notice notice-warn">
        <span><strong>رقم واتساب المكتب غير مضبوط:</strong> أزرار واتساب في المتجر ورسالة إرسال الطلب لن تعمل حتى تضيفه.</span>
        <button class="btn btn-ghost btn-sm" type="button" data-dash-go="settings">ضبط الإعدادات</button>
      </div>`);
  }
  if (!methods.length) {
    notices.push(`
      <div class="notice notice-warn">
        <span><strong>لا توجد طرق دفع نشطة:</strong> لن يتمكن العملاء من إرسال الطلبات من المتجر.</span>
        <button class="btn btn-ghost btn-sm" type="button" data-dash-go="settings">إضافة طريقة دفع</button>
      </div>`);
  }
  if (!products.length) {
    notices.push(`
      <div class="notice">
        <span><strong>لا توجد منتجات بعد:</strong> أضف أول منتج أو استورد قائمة منتجات من CSV ليظهر المتجر للعملاء.</span>
        <button class="btn btn-ghost btn-sm" type="button" data-dash-action="add-product">إضافة منتج</button>
      </div>`);
  }

  pane.innerHTML = `
    ${notices.join('')}
    <div class="stats-grid">
      <button type="button" class="stat-card stat-btn stat-warn" data-dash-go="orders">
        <span class="stat-label">طلبات جديدة</span>
        <strong class="stat-value">${counts.new}</strong>
        <span class="stat-foot">بانتظار بدء المراجعة</span>
      </button>
      <button type="button" class="stat-card stat-btn stat-info" data-dash-go="orders">
        <span class="stat-label">قيد المراجعة</span>
        <strong class="stat-value">${counts.reviewing}</strong>
        <span class="stat-foot">جاري تأكيد التوافر والأسعار</span>
      </button>
      <button type="button" class="stat-card stat-btn stat-hold" data-dash-go="orders">
        <span class="stat-label">بانتظار الدفع (محجوز)</span>
        <strong class="stat-value">${counts.awaiting}</strong>
        <span class="stat-foot">كميات محجوزة مؤقتاً</span>
      </button>
      <button type="button" class="stat-card stat-btn ${counts.proof ? 'stat-warn' : ''}" data-dash-go="orders">
        <span class="stat-label">إثباتات دفع بانتظار التأكيد</span>
        <strong class="stat-value">${counts.proof}</strong>
        <span class="stat-foot">أرسل العميل إثبات الدفع — راجع المبلغ وأكّده</span>
      </button>
      <button type="button" class="stat-card stat-btn ${counts.ready ? 'stat-info' : ''}" data-dash-go="fulfillment">
        <span class="stat-label">جاهز للاستلام</span>
        <strong class="stat-value">${counts.ready}</strong>
        <span class="stat-foot">طلبات مكتملة التجهيز بانتظار التسليم</span>
      </button>
      <button type="button" class="stat-card stat-btn ${overdueContracts ? 'stat-fail' : 'stat-ok'}" data-dash-go="installments">
        <span class="stat-label">عقود تقسيط متأخرة</span>
        <strong class="stat-value">${overdueContracts}</strong>
        <span class="stat-foot">${overdueContracts ? 'تجاوزت تاريخ الاستحقاق وفيها رصيد' : 'لا توجد عقود متأخرة'}</span>
      </button>
      <button type="button" class="stat-card stat-btn ${outCount ? 'stat-fail' : (lowList.length ? 'stat-warn' : 'stat-ok')}" data-dash-go="inventory">
        <span class="stat-label">أصناف تحتاج متابعة مخزون</span>
        <strong class="stat-value">${lowList.length}</strong>
        <span class="stat-foot">${outCount ? `${outCount} غير متاح • ` : ''}${lowList.length - outCount} كمية محدودة (المتاح ≤ ${threshold})</span>
      </button>
      <button type="button" class="stat-card stat-btn" data-dash-go="products">
        <span class="stat-label">المنتجات النشطة</span>
        <strong class="stat-value">${activeProducts.length}</strong>
        <span class="stat-foot">من إجمالي ${products.length} منتج</span>
      </button>
    </div>

    <div class="dash-grid">
      <section class="card card-flush dash-orders">
        <div class="card-head card-head-table">
          <div>
            <h2>طلبات تحتاج متابعة</h2>
            <p class="card-sub">أحدث الطلبات في حالات: جديد، قيد المراجعة، بانتظار الدفع، أو إثبات دفع</p>
          </div>
          <button class="btn btn-ghost btn-sm" type="button" data-dash-go="orders">عرض كل الطلبات</button>
        </div>
        ${pendingOrders.length ? `
        <div class="table-wrap">
          <table class="admin-table responsive-cards">
            <thead>
              <tr>
                <th scope="col">الطلب</th>
                <th scope="col">العميل</th>
                <th scope="col">الحالة</th>
                <th scope="col">الإجمالي</th>
                <th scope="col">إجراء</th>
              </tr>
            </thead>
            <tbody>
              ${pendingOrders.map((o) => {
                const c = customers.get(o.customer_id);
                return `
                <tr class="${orderNeedsAttention(o) ? 'row-attention' : ''}">
                  <td data-label="الطلب">
                    <div class="order-cell">
                      <strong dir="ltr">${esc(o.order_number)}</strong>
                      <span class="order-date">${esc(formatDateTime(o.created_at))}</span>
                    </div>
                  </td>
                  <td data-label="العميل">
                    <div class="order-cell">
                      <strong>${esc(c?.name || '—')}</strong>
                      <span class="order-wa" dir="ltr">${esc(c?.whatsapp_number || '')}</span>
                    </div>
                  </td>
                  <td data-label="الحالة">
                    <div class="badges-inline">
                      ${statusBadge(ORDER_STATUS, o.order_status)}
                      <span class="payment-note">${esc(PAYMENT_STATUS[o.payment_status] || '')}</span>
                    </div>
                  </td>
                  <td data-label="الإجمالي" class="cell-price">${esc(formatMoney(o.total_amount, currency))}</td>
                  <td data-label="إجراء">
                    <button class="btn btn-primary btn-sm" type="button" data-dash-order="${esc(o.id)}">فتح الطلب</button>
                  </td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>` : stateBox({ title: 'لا توجد طلبات تحتاج متابعة حالياً', text: 'ستظهر هنا الطلبات الجديدة والطلبات قيد المراجعة أو بانتظار الدفع.' })}
      </section>

      <section class="card card-flush dash-low">
        <div class="card-head card-head-table">
          <div>
            <h2>تنبيهات المخزون</h2>
            <p class="card-sub">أصناف نشطة متاحها ≤ ${threshold}</p>
          </div>
          <button class="btn btn-ghost btn-sm" type="button" data-dash-go="inventory">فتح المخزون</button>
        </div>
        ${lowList.length ? `
        <div class="table-wrap">
          <table class="admin-table responsive-cards">
            <thead>
              <tr>
                <th scope="col">المنتج</th>
                <th scope="col">المتاح</th>
                <th scope="col">إجمالي</th>
                <th scope="col">محجوز</th>
              </tr>
            </thead>
            <tbody>
              ${lowList.slice(0, 8).map((p) => `
                <tr>
                  <td data-label="المنتج">
                    <div class="product-cell-text">
                      <strong>${esc(p.name)}</strong>
                      <span class="product-sku" dir="ltr">${esc(p.sku)}</span>
                    </div>
                  </td>
                  <td data-label="المتاح"><span class="stock-pill ${availOf(p) <= 0 ? 'stock-out' : 'stock-low'}"><strong>${availOf(p)}</strong></span></td>
                  <td data-label="إجمالي">${Number(p.stock_quantity || 0)}</td>
                  <td data-label="محجوز">${Number(p.reserved_quantity || 0)}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        ${lowList.length > 8 ? `<p class="table-foot-note">و${lowList.length - 8} صنف آخر يحتاج متابعة — راجع تبويب المخزون.</p>` : ''}
        ` : stateBox({ title: 'المخزون بحالة جيدة', text: 'لا توجد أصناف نشطة منخفضة أو غير متاحة حالياً.' })}
      </section>
    </div>`;
}

/* ============================ التنقل بين التبويبات ============================ */

function paneOf(tab) {
  return document.querySelector(`.tab-pane[data-pane="${tab}"]`);
}

function mountTab(tab) {
  const pane = paneOf(tab);
  if (!pane) return;
  switch (tab) {
    case 'dashboard':
      loadDashboard();
      break;
    case 'orders':
      mountOrders(pane, ctx);
      break;
    case 'fulfillment':
      mountFulfillment(pane, ctx);
      break;
    case 'installments':
      mountInstallments(pane, ctx);
      break;
    case 'products':
      mountProducts(pane, ctx);
      break;
    case 'inventory':
      mountInventory(pane, ctx);
      break;
    case 'categories':
      mountCategories(pane, ctx);
      break;
    case 'reports':
      mountReports(pane, ctx);
      break;
    case 'settings':
      mountSettings(pane, ctx);
      break;
    default:
      break;
  }
}

function switchTab(tab, { updateHash = false } = {}) {
  if (!TABS[tab]) tab = 'dashboard';
  state.tab = tab;

  document.querySelectorAll('.tab-pane').forEach((p) => {
    p.hidden = p.dataset.pane !== tab;
  });
  document.querySelectorAll('.admin-nav-item').forEach((b) => {
    const active = b.dataset.tab === tab;
    b.classList.toggle('active', active);
    if (active) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });

  const meta = TABS[tab];
  $('admin-page-title').textContent = meta.title;
  $('admin-page-sub').textContent = meta.sub;
  document.title = `${meta.title} | ${state.settings?.store_name || 'المكتبة'}`;

  mountTab(tab);

  if (updateHash && location.hash !== `#${tab}`) {
    history.replaceState(null, '', `#${tab}`);
  }
  $('admin-main')?.scrollIntoView({ block: 'start' });
}

function tabFromHash() {
  const h = location.hash.replace(/^#/, '');
  return TABS[h] ? h : 'dashboard';
}

/* ============================ التحديث اليدوي ============================ */

async function manualRefresh() {
  const btn = $('admin-refresh');
  if (btn.disabled) return;
  setBtnBusy(btn, true, 'جارٍ التحديث…');
  try {
    const expired = await expireReservations({ silent: true });
    await loadSettings();
    await refreshOrdersBadge();

    switch (state.tab) {
      case 'dashboard':
        await loadDashboard();
        break;
      case 'orders':
        paneOf('orders')._ordersApi?.refresh();
        break;
      case 'fulfillment':
        paneOf('fulfillment')._fulfillmentApi?.refresh();
        break;
      case 'installments':
        paneOf('installments')._installmentsApi?.refresh();
        break;
      case 'products':
        paneOf('products')._productsApi?.refresh();
        break;
      case 'inventory':
        paneOf('inventory')._inventoryApi?.refresh();
        break;
      case 'categories':
        mountCategories(paneOf('categories'), ctx);
        break;
      case 'reports':
        paneOf('reports')._reportsApi?.refresh();
        break;
      case 'settings':
        mountSettings(paneOf('settings'), ctx);
        break;
      default:
        break;
    }
    if (expired > 0) toast(`تم تحديث البيانات وتحرير ${expired} حجز منتهي الصلاحية`, 'ok');
    else toast('تم تحديث البيانات', 'ok');
  } finally {
    setBtnBusy(btn, false);
  }
}

/* ============================ ربط أحداث الهيكل ============================ */

function bindShellOnce() {
  if (state.shellBound) return;
  state.shellBound = true;

  document.querySelectorAll('.admin-nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab, { updateHash: true }));
  });

  $('admin-refresh').addEventListener('click', manualRefresh);

  $('admin-logout').addEventListener('click', async () => {
    const btn = $('admin-logout');
    setBtnBusy(btn, true, 'جارٍ الخروج…');
    await adminLogout();
    location.replace(LOGIN_URL);
  });

  $('pane-dashboard').addEventListener('click', (e) => {
    const goBtn = e.target.closest('[data-dash-go]');
    if (goBtn) { switchTab(goBtn.dataset.dashGo, { updateHash: true }); return; }
    const orderBtn = e.target.closest('[data-dash-order]');
    if (orderBtn) {
      const orderId = orderBtn.dataset.dashOrder;
      switchTab('orders', { updateHash: true });
      openOrderFromOutside(paneOf('orders'), ctx, orderId);
      return;
    }
    const actionBtn = e.target.closest('[data-dash-action]');
    if (!actionBtn) return;
    if (actionBtn.dataset.dashAction === 'retry') { loadDashboard(); return; }
    if (actionBtn.dataset.dashAction === 'add-product') {
      switchTab('products', { updateHash: true });
      requestAnimationFrame(() => $('products-add')?.click());
    }
  });

  window.addEventListener('hashchange', () => {
    if (!state.ready) return;
    const tab = tabFromHash();
    if (tab !== state.tab) switchTab(tab);
  });

  // عند انتهاء الجلسة في تبويب آخر أو الضغط على تسجيل الخروج من مكان آخر
  if (supabase) {
    supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT' && state.ready) location.replace(LOGIN_URL);
    });
  }
}

/* ============================ البدء ============================ */

function showBootError(message) {
  $('admin-loading').hidden = true;
  $('admin-app').hidden = true;
  $('admin-boot-error').hidden = false;
  $('admin-boot-error-msg').textContent = message || 'حدث خطأ غير متوقع.';
}

async function boot() {
  $('admin-loading').hidden = false;
  $('admin-boot-error').hidden = true;
  $('admin-app').hidden = true;

  const auth = await guardAdminPage();
  if (!auth) return; // جارٍ التحويل إلى login.html

  let settings = null;
  try {
    const { data, error } = await supabase.from('settings').select('*').eq('id', 1).single();
    if (error) throw error;
    settings = data;
  } catch (err) {
    showBootError(`تعذّر تحميل إعدادات المتجر: ${errorMessage(err)}`);
    return;
  }

  state.auth = auth;
  state.settings = settings;
  state.ready = true;

  const who = auth.who || {};
  const name = who.full_name || auth.session?.user?.email || 'المدير';
  $('admin-user-name').textContent = name;
  const avatar = document.querySelector('.admin-user-avatar');
  if (avatar) avatar.textContent = String(name).trim().charAt(0) || 'م';
  applySettingsToShell();

  $('admin-loading').hidden = true;
  $('admin-app').hidden = false;

  bindShellOnce();
  await expireReservations({ silent: true });
  await refreshOrdersBadge();
  switchTab(tabFromHash());
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    $('admin-boot-retry')?.addEventListener('click', () => boot());
    boot();
  }, { once: true });
} else {
  $('admin-boot-retry')?.addEventListener('click', () => boot());
  boot();
}
