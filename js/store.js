// =====================================================================
// js/store.js — منطق المتجر الإلكتروني (العرض، البحث، التصنيف، السلة)
// ---------------------------------------------------------------------
// * يقرأ فقط من العروض العامة: settings_public, categories_public,
//   payment_methods_public, products_public (لا توجد أعمدة كميات).
// * الأسعار تُقرأ من قاعدة البيانات ولا تُخزَّن في LocalStorage.
// * إنشاء الطلب يتم حصراً عبر دالة create_order (checkout.js).
// =====================================================================

import { supabase, errorMessage } from './supabase.js';
import {
  esc, formatMoney, toast, normalizeArabic, debounce, syncBodyScroll,
  AVAILABILITY,
} from './utils.js';
import * as Cart from './cart.js';
import { MAX_QTY } from './cart.js';
import { storeWhatsAppLink, buildStoreContactMessage } from './whatsapp.js';
import { openCheckout, refreshCheckoutIfOpen } from './checkout.js';

const PLACEHOLDER = 'assets/product-placeholder.svg';

const state = {
  settings: null,
  categories: [],
  paymentMethods: [],
  products: [],
  productsById: new Map(),
  loaded: false,
  loading: true,
  error: null,
  filters: { query: '', categoryId: 'all', sort: 'default' },
  detail: { productId: null, qty: 1 },
};

const els = {};
let lastFocusBeforeModal = null;
let productModalRaf = null;
let productModalHideTimer = null;

function $(id) {
  return document.getElementById(id);
}

function cacheEls() {
  const ids = [
    'header-logo', 'brand-name', 'store-search', 'search-clear', 'header-wa', 'cart-open', 'cart-badge',
    'hero-title', 'hero-subtitle', 'hero-address', 'hero-featured-link', 'hero-card-store',
    'featured-section', 'featured-grid',
    'products', 'products-title', 'products-count', 'sort-select', 'category-chips',
    'products-loading', 'products-error', 'products-error-msg', 'products-retry',
    'products-empty', 'products-empty-title', 'products-empty-text', 'products-empty-reset',
    'products-grid',
    'footer-store-name', 'footer-store-name-2', 'footer-address', 'footer-wa', 'footer-wa-empty', 'footer-year',
    'cart-backdrop', 'cart-drawer', 'cart-close', 'cart-empty', 'cart-empty-continue', 'cart-items',
    'cart-footer', 'cart-total', 'cart-warning', 'cart-checkout-btn', 'cart-clear-btn',
    'product-modal', 'product-modal-close', 'product-modal-body',
  ];
  for (const id of ids) els[id] = $(id);
}

function money(amount) {
  return formatMoney(amount, state.settings?.currency || 'EGP');
}

function getProduct(id) {
  return state.productsById.get(String(id || '').toLowerCase()) || null;
}

function productImageUrl(product) {
  const path = product?.image_path;
  if (!path) return PLACEHOLDER;
  if (/^https?:\/\//i.test(path)) return path;
  try {
    if (!supabase) return PLACEHOLDER;
    const { data } = supabase.storage.from('product-images').getPublicUrl(path);
    return data?.publicUrl || PLACEHOLDER;
  } catch {
    return PLACEHOLDER;
  }
}

function logoUrl(path) {
  if (!path) return 'assets/logo.svg';
  if (/^https?:\/\//i.test(path)) return path;
  try {
    const { data } = supabase.storage.from('product-images').getPublicUrl(path);
    return data?.publicUrl || 'assets/logo.svg';
  } catch {
    return 'assets/logo.svg';
  }
}

function makeCheckoutContext() {
  return {
    productsById: state.productsById,
    paymentMethods: state.paymentMethods,
    settings: state.settings,
    getCartItems: Cart.getItems,
    onOrderSuccess: () => {
      // Cart.clearCart يُطلق الاشتراك الذي يحدّث الشارة والسلة تلقائياً
      Cart.clearCart();
    },
  };
}

/* ============================ تحميل البيانات ============================ */

async function loadData() {
  state.loading = true;
  state.error = null;
  showLoading();

  if (!supabase) {
    state.loading = false;
    state.loaded = false;
    showError('تعذّر الاتصال بالخادم: إعدادات Supabase غير مكتملة في js/config.js.');
    syncCartUi();
    return;
  }

  try {
    const [settingsRes, categoriesRes, methodsRes, productsRes] = await Promise.all([
      supabase.from('settings_public')
        .select('store_name,store_whatsapp,store_address,currency,store_logo_path')
        .limit(1).maybeSingle(),
      supabase.from('categories_public')
        .select('id,name,sort_order')
        .order('sort_order', { ascending: true }).order('name', { ascending: true }),
      supabase.from('payment_methods_public')
        .select('id,name,instructions,sort_order')
        .order('sort_order', { ascending: true }).order('name', { ascending: true }),
      supabase.from('products_public')
        .select('id,sku,name,description,category_id,category_name,image_path,sale_price,is_featured,availability,created_at')
        .order('is_featured', { ascending: false }).order('name', { ascending: true }),
    ]);

    if (settingsRes.error) throw settingsRes.error;
    if (categoriesRes.error) throw categoriesRes.error;
    if (methodsRes.error) throw methodsRes.error;
    if (productsRes.error) throw productsRes.error;

    state.settings = settingsRes.data || null;
    state.categories = categoriesRes.data || [];
    state.paymentMethods = methodsRes.data || [];
    state.products = (productsRes.data || []).map((p) => ({
      ...p,
      id: String(p.id).toLowerCase(),
      category_id: p.category_id ? String(p.category_id).toLowerCase() : null,
      sale_price: Number(p.sale_price) || 0,
      is_featured: Boolean(p.is_featured),
      availability: AVAILABILITY[p.availability] ? p.availability : 'in_stock',
    }));
    state.productsById = new Map(state.products.map((p) => [p.id, p]));
    state.loaded = true;
    state.loading = false;

    // تصحيح التصنيف المحدد إن لم يعد موجوداً
    if (state.filters.categoryId !== 'all'
      && !state.categories.some((c) => String(c.id).toLowerCase() === state.filters.categoryId)) {
      state.filters.categoryId = 'all';
    }

    applySettings();
    els['products-loading'].hidden = true;
    renderCategoryChips();
    renderFeatured();
    renderProducts();
    syncCartUi();
    refreshCheckoutIfOpen(makeCheckoutContext());
  } catch (err) {
    state.loading = false;
    state.loaded = false;
    showError(`تعذّر تحميل المنتجات: ${errorMessage(err)}`);
    syncCartUi();
  }
}

function showLoading() {
  if (!els['products-loading']) return;
  els['products-loading'].hidden = false;
  els['products-error'].hidden = true;
  els['products-empty'].hidden = true;
  els['products-grid'].hidden = true;
  els['products-count'].textContent = '';
  els['category-chips'].innerHTML = '';
  els['featured-section'].hidden = true;
  els['hero-featured-link'].hidden = true;
}

function showError(message) {
  if (!els['products-error']) return;
  els['products-loading'].hidden = true;
  els['products-grid'].hidden = true;
  els['products-empty'].hidden = true;
  els['products-error'].hidden = false;
  els['products-error-msg'].textContent = message;
}

/* ============================ إعدادات المتجر ============================ */

function applySettings() {
  const s = state.settings || {};
  const name = (s.store_name || '').trim() || 'المكتبة';
  document.title = `${name} | الأدوات المكتبية والمدرسية`;

  els['brand-name'].textContent = name;
  els['hero-card-store'].textContent = name;
  els['footer-store-name'].textContent = name;
  els['footer-store-name-2'].textContent = name;
  els['header-logo'].src = logoUrl(s.store_logo_path);
  els['footer-year'].textContent = String(new Date().getFullYear());

  const address = (s.store_address || '').trim();
  if (address) {
    els['hero-address'].textContent = `العنوان: ${address}`;
    els['hero-address'].hidden = false;
    els['footer-address'].textContent = address;
    els['footer-address'].hidden = false;
  } else {
    els['hero-address'].hidden = true;
    els['footer-address'].hidden = true;
  }

  const waHref = storeWhatsAppLink(s.store_whatsapp, buildStoreContactMessage(name));
  const waNodes = [els['header-wa'], els['footer-wa']];
  for (const node of waNodes) {
    if (waHref) {
      node.href = waHref;
      node.removeAttribute('aria-disabled');
      node.removeAttribute('role');
      node.removeAttribute('tabindex');
    } else {
      // يبقى زر التواصل ظاهراً؛ عند ضغطه تظهر رسالة توضيحية بدل رابط معطّل
      node.removeAttribute('href');
      node.setAttribute('aria-disabled', 'true');
      node.setAttribute('role', 'button');
      node.setAttribute('tabindex', '0');
    }
    node.hidden = false;
  }
  // ملاحظة صغيرة في الفوتر فقط عندما لا يوجد رقم مضبوط
  els['footer-wa-empty'].hidden = Boolean(waHref);
}

function onUnreadyWaClick(event) {
  const node = event.target.closest('#header-wa, #footer-wa');
  if (!node) return;
  const notReady = !node.getAttribute('href') || node.getAttribute('aria-disabled') === 'true';
  if (!notReady) return;
  event.preventDefault();
  toast('لم يُضبط رقم واتساب المكتب بعد. أضفه من إعدادات الإدارة لتفعيل التواصل.', 'info');
}

/* ============================ عرض المنتجات ============================ */

function availabilityInfo(product) {
  return AVAILABILITY[product.availability] || AVAILABILITY.in_stock;
}

function renderProductCard(p) {
  const avail = availabilityInfo(p);
  const out = p.availability === 'out_of_stock';
  const img = productImageUrl(p);
  return `
    <article class="product-card" data-product-id="${esc(p.id)}">
      <div class="product-media">
        <img src="${esc(img)}" alt="${esc(p.name)}" loading="lazy" decoding="async" data-fallback="${PLACEHOLDER}">
        ${p.is_featured ? '<span class="badge-featured">مميز</span>' : ''}
        <span class="product-availability avail ${avail.cls}">${esc(avail.label)}</span>
      </div>
      <div class="product-body">
        ${p.category_name ? `<div class="product-cat">${esc(p.category_name)}</div>` : ''}
        <h3 class="product-name">${esc(p.name)}</h3>
        ${p.sku ? `<div class="product-sku">كود: ${esc(p.sku)}</div>` : ''}
        ${p.description ? `<p class="product-desc">${esc(p.description)}</p>` : ''}
        <div class="product-foot">
          <span class="product-price">${esc(money(p.sale_price))}</span>
        </div>
        <div class="product-actions">
          <button type="button" class="btn btn-primary btn-sm btn-add" data-action="add" data-id="${esc(p.id)}" ${out ? 'disabled' : ''}>${out ? 'غير متوفر' : 'أضف للسلة'}</button>
          <button type="button" class="btn btn-ghost btn-sm btn-details" data-action="details" data-id="${esc(p.id)}">التفاصيل</button>
        </div>
      </div>
    </article>`;
}

function renderFeatured() {
  const featured = state.products.filter((p) => p.is_featured);
  els['featured-grid'].innerHTML = featured.map(renderProductCard).join('');
  els['featured-section'].hidden = featured.length === 0;
  els['hero-featured-link'].hidden = featured.length === 0;
}

function renderCategoryChips() {
  const counts = new Map();
  for (const p of state.products) {
    if (!p.category_id) continue;
    counts.set(p.category_id, (counts.get(p.category_id) || 0) + 1);
  }
  const chips = [];
  chips.push(`
    <button type="button" class="chip${state.filters.categoryId === 'all' ? ' active' : ''}" data-category="all" aria-pressed="${state.filters.categoryId === 'all'}">
      الكل <span class="chip-count">${state.products.length}</span>
    </button>`);
  for (const c of state.categories) {
    const id = String(c.id).toLowerCase();
    const active = state.filters.categoryId === id;
    chips.push(`
      <button type="button" class="chip${active ? ' active' : ''}" data-category="${esc(id)}" aria-pressed="${active}">
        ${esc(c.name)} <span class="chip-count">${counts.get(id) || 0}</span>
      </button>`);
  }
  els['category-chips'].innerHTML = state.categories.length ? chips.join('') : '';
}

function getVisibleProducts() {
  const { query, categoryId, sort } = state.filters;
  let list = [...state.products];

  if (categoryId !== 'all') {
    list = list.filter((p) => p.category_id === categoryId);
  }
  const q = normalizeArabic(query);
  if (q) {
    list = list.filter((p) => normalizeArabic(p.name).includes(q) || normalizeArabic(p.sku).includes(q));
  }

  const byName = (a, b) => a.name.localeCompare(b.name, 'ar');
  if (sort === 'price_asc') {
    list.sort((a, b) => a.sale_price - b.sale_price || byName(a, b));
  } else if (sort === 'price_desc') {
    list.sort((a, b) => b.sale_price - a.sale_price || byName(a, b));
  } else if (sort === 'name_asc') {
    list.sort(byName);
  } else {
    list.sort((a, b) => Number(b.is_featured) - Number(a.is_featured) || byName(a, b));
  }
  return list;
}

function renderProducts() {
  if (!state.loaded) return;
  const list = getVisibleProducts();
  const hasFilters = Boolean(state.filters.query.trim())
    || state.filters.categoryId !== 'all'
    || state.filters.sort !== 'default';

  // عنوان القسم
  const cat = state.categories.find((c) => String(c.id).toLowerCase() === state.filters.categoryId);
  els['products-title'].textContent = cat ? `منتجات قسم: ${cat.name}` : 'كل المنتجات';
  els['products-count'].textContent = hasFilters
    ? `عرض ${list.length} من أصل ${state.products.length} منتج`
    : `${state.products.length} منتج`;

  els['products-grid'].innerHTML = list.map(renderProductCard).join('');
  els['products-grid'].hidden = list.length === 0;
  els['products-empty'].hidden = list.length !== 0;

  if (list.length === 0) {
    if (state.products.length === 0) {
      els['products-empty-title'].textContent = 'لا توجد منتجات معروضة حالياً';
      els['products-empty-text'].textContent = 'ستظهر المنتجات هنا بمجرد إضافتها من لوحة الإدارة.';
      els['products-empty-reset'].hidden = true;
    } else {
      els['products-empty-title'].textContent = 'لا توجد منتجات مطابقة';
      els['products-empty-text'].textContent = 'جرّب البحث بكلمة أخرى أو اختر تصنيفاً مختلفاً.';
      els['products-empty-reset'].hidden = false;
    }
  }
}

/* ============================ السلة ============================ */

function cartLines() {
  return Cart.getItems().map((it) => {
    const product = getProduct(it.product_id) || null;
    const out = product ? product.availability === 'out_of_stock' : true;
    return { ...it, product, out };
  });
}

function buildCartTotals() {
  const lines = cartLines();
  let total = 0;
  let blockedCount = 0;
  for (const ln of lines) {
    if (!ln.product || ln.out) {
      blockedCount += 1;
      continue;
    }
    total += ln.product.sale_price * ln.quantity;
  }
  return { lines, total: Math.round(total * 100) / 100, blockedCount };
}

function renderCart() {
  if (!els['cart-items']) return;
  const count = Cart.getCount();
  els['cart-badge'].textContent = count > 999 ? '999+' : String(count);
  els['cart-badge'].hidden = count === 0;

  if (!state.loaded) {
    els['cart-empty'].hidden = true;
    els['cart-footer'].hidden = true;
    els['cart-items'].hidden = false;
    els['cart-items'].innerHTML = state.loading
      ? '<li class="state-box" style="list-style:none">جارٍ تحميل المنتجات…</li>'
      : '<li class="state-box state-error" style="list-style:none">تعذّر تحميل المنتجات. أغلق السلة وأعد المحاولة.</li>';
    return;
  }

  const { lines, total, blockedCount } = buildCartTotals();
  if (lines.length === 0) {
    els['cart-empty'].hidden = false;
    els['cart-items'].hidden = true;
    els['cart-items'].innerHTML = '';
    els['cart-footer'].hidden = true;
    return;
  }

  els['cart-empty'].hidden = true;
  els['cart-items'].hidden = false;
  els['cart-footer'].hidden = false;

  els['cart-items'].innerHTML = lines
    .map((ln) => {
      const p = ln.product;
      const name = p ? p.name : 'منتج غير متاح حالياً';
      const img = p ? productImageUrl(p) : PLACEHOLDER;
      const priceText = p ? money(p.sale_price) : '—';
      const lineTotalText = p && !ln.out ? money(p.sale_price * ln.quantity) : '—';
      const avail = p ? availabilityInfo(p) : { label: 'غير متاح', cls: 'out' };
      const blocked = !p || ln.out;
      const warning = !p
        ? 'هذا المنتج لم يعد معروضاً — احذفه من السلة.'
        : ln.out
          ? 'غير متوفر حالياً — احذفه من السلة للمتابعة.'
          : '';
      return `
        <li class="cart-item${blocked ? ' blocked' : ''}" data-id="${esc(ln.product_id)}">
          <div class="cart-item-media">
            <img src="${esc(img)}" alt="${esc(name)}" data-fallback="${PLACEHOLDER}">
          </div>
          <div class="cart-item-info">
            <div class="cart-item-top">
              <strong class="cart-item-name">${esc(name)}</strong>
              <button type="button" class="cart-remove" data-cart-remove aria-label="حذف ${esc(name)} من السلة">×</button>
            </div>
            <div class="cart-item-meta">
              <span class="cart-item-price">${esc(priceText)}</span>
              <span class="avail ${avail.cls}">${esc(avail.label)}</span>
            </div>
            <div class="cart-item-bottom">
              <div class="qty-stepper">
                <button type="button" data-cart-dec aria-label="تقليل الكمية" ${ln.quantity <= 1 ? 'disabled' : ''}>−</button>
                <input type="number" inputmode="numeric" min="1" max="${MAX_QTY}" step="1" value="${esc(ln.quantity)}" data-cart-qty aria-label="كمية ${esc(name)}">
                <button type="button" data-cart-inc aria-label="زيادة الكمية" ${ln.quantity >= MAX_QTY ? 'disabled' : ''}>+</button>
              </div>
              <strong class="cart-line-total">${esc(lineTotalText)}</strong>
            </div>
            ${warning ? `<p class="cart-item-warning">${esc(warning)}</p>` : ''}
          </div>
        </li>`;
    })
    .join('');

  els['cart-total'].textContent = money(total);
  els['cart-warning'].hidden = blockedCount === 0;
  els['cart-warning'].textContent = blockedCount === 0
    ? ''
    : 'يوجد منتج غير متاح في السلة. احذفه أولاً لتتمكن من متابعة الطلب.';
  els['cart-checkout-btn'].disabled = blockedCount > 0 || lines.length === 0;
}

function syncCartUi() {
  renderCart();
  if (els['cart-drawer']?.classList.contains('open')) {
    // لا شيء إضافي
  }
}

function addToCart(productId, quantity = 1, { fromModal = false } = {}) {
  const p = getProduct(productId);
  if (!p) {
    toast('هذا المنتج لم يعد متاحاً.', 'error');
    return false;
  }
  if (p.availability === 'out_of_stock') {
    toast('هذا المنتج غير متوفر حالياً.', 'error');
    return false;
  }
  const ok = Cart.addItem(p.id, quantity);
  if (!ok) {
    toast('تعذّر إضافة المنتج إلى السلة (تحقق من الكمية أو الحد الأقصى للسلة).', 'error');
    return false;
  }
  if (fromModal) {
    closeProductModal();
    openCart();
  }
  toast(`تمت إضافة «${p.name}» إلى السلة`, 'ok');
  return true;
}

/* ============================ فتح/إغلاق السلة ============================ */

function openCart() {
  renderCart();
  lastFocusBeforeModal = document.activeElement;
  els['cart-backdrop'].hidden = false;
  els['cart-drawer'].classList.add('open');
  els['cart-drawer'].setAttribute('aria-hidden', 'false');
  requestAnimationFrame(() => els['cart-backdrop'].classList.add('open'));
  syncBodyScroll();
  els['cart-close'].focus({ preventScroll: true });
}

function closeCart() {
  if (!els['cart-drawer'].classList.contains('open')) return;
  els['cart-drawer'].classList.remove('open');
  els['cart-drawer'].setAttribute('aria-hidden', 'true');
  els['cart-backdrop'].classList.remove('open');
  syncBodyScroll();
  setTimeout(() => {
    if (!els['cart-drawer'].classList.contains('open')) els['cart-backdrop'].hidden = true;
  }, 230);
  if (lastFocusBeforeModal && document.contains(lastFocusBeforeModal)) {
    lastFocusBeforeModal.focus?.({ preventScroll: true });
  }
}

function hideCartImmediately() {
  els['cart-drawer'].classList.remove('open');
  els['cart-drawer'].setAttribute('aria-hidden', 'true');
  els['cart-backdrop'].classList.remove('open');
  els['cart-backdrop'].hidden = true;
  syncBodyScroll();
}

function openCheckoutFromCart() {
  const { blockedCount, lines } = buildCartTotals();
  if (lines.length === 0) return;
  if (blockedCount > 0) {
    toast('احذف المنتجات غير المتاحة من السلة أولاً.', 'error');
    return;
  }
  hideCartImmediately();
  openCheckout(makeCheckoutContext());
}

/* ============================ تفاصيل المنتج ============================ */

function renderProductModal() {
  const { productId, qty } = state.detail;
  const p = getProduct(productId);
  if (!p) return;
  const avail = availabilityInfo(p);
  const out = p.availability === 'out_of_stock';
  const img = productImageUrl(p);
  els['product-modal-body'].innerHTML = `
    <div class="product-detail">
      <div class="product-detail-media">
        <img src="${esc(img)}" alt="${esc(p.name)}" data-fallback="${PLACEHOLDER}">
        ${p.is_featured ? '<span class="badge-featured">مميز</span>' : ''}
      </div>
      <div class="product-detail-info">
        ${p.category_name ? `<div class="product-cat">${esc(p.category_name)}</div>` : ''}
        <h2 id="product-modal-title">${esc(p.name)}</h2>
        <div class="product-detail-meta">
          ${p.sku ? `<span class="product-sku">كود المنتج: ${esc(p.sku)}</span>` : ''}
          <span class="avail ${avail.cls}">${esc(avail.label)}</span>
        </div>
        <p class="product-detail-price">${esc(money(p.sale_price))}</p>
        <p class="product-detail-desc">${esc(p.description || 'لا يوجد وصف تفصيلي لهذا المنتج.')}</p>
        <div class="detail-qty-row" ${out ? 'hidden' : ''}>
          <label for="detail-qty">الكمية</label>
          <div class="qty-stepper qty-stepper-lg">
            <button type="button" id="detail-dec" aria-label="تقليل الكمية" ${qty <= 1 ? 'disabled' : ''}>−</button>
            <input id="detail-qty" type="number" inputmode="numeric" min="1" max="${MAX_QTY}" step="1" value="${esc(qty)}" aria-label="الكمية المطلوبة">
            <button type="button" id="detail-inc" aria-label="زيادة الكمية" ${qty >= MAX_QTY ? 'disabled' : ''}>+</button>
          </div>
        </div>
        <button type="button" id="detail-add-btn" class="btn btn-primary btn-lg btn-block" ${out ? 'disabled' : ''}>${out ? 'غير متوفر حالياً' : 'إضافة إلى السلة'}</button>
        ${out ? '<p class="detail-out-note">هذا المنتج غير متوفر حالياً. يمكنك تصفح منتجات أخرى.</p>' : ''}
        <p class="checkout-note" style="margin-top:12px">إضافة المنتج إلى السلة لا تحجز المخزون؛ يتم تأكيد التوافر عند مراجعة الطلب.</p>
      </div>
    </div>`;
}

function openProductModal(productId) {
  const p = getProduct(productId);
  if (!p) return;
  // إلغاء أي إغلاق مؤجل إن أُعيد الفتح بسرعة
  if (productModalHideTimer) {
    clearTimeout(productModalHideTimer);
    productModalHideTimer = null;
  }
  state.detail = { productId: p.id, qty: 1 };
  lastFocusBeforeModal = document.activeElement;
  renderProductModal();
  els['product-modal'].hidden = false;
  syncBodyScroll();
  if (productModalRaf) cancelAnimationFrame(productModalRaf);
  productModalRaf = requestAnimationFrame(() => {
    productModalRaf = null;
    if (!els['product-modal'].hidden) els['product-modal'].classList.add('open');
  });
  els['product-modal-close'].focus({ preventScroll: true });
}

function closeProductModal() {
  if (els['product-modal'].hidden) return;
  // إلغاء إطار الفتح إن أُغلق فوراً قبل تطبيق تأثير الظهور
  if (productModalRaf) {
    cancelAnimationFrame(productModalRaf);
    productModalRaf = null;
  }
  if (productModalHideTimer) clearTimeout(productModalHideTimer);
  els['product-modal'].classList.remove('open');
  productModalHideTimer = setTimeout(() => {
    productModalHideTimer = null;
    if (!els['product-modal'].classList.contains('open')) {
      els['product-modal'].hidden = true;
      syncBodyScroll();
    }
  }, 180);
  if (lastFocusBeforeModal && document.contains(lastFocusBeforeModal)) {
    lastFocusBeforeModal.focus?.({ preventScroll: true });
  }
}

function setDetailQty(nextQty) {
  const p = getProduct(state.detail.productId);
  if (!p || p.availability === 'out_of_stock') return;
  const clamped = Math.min(MAX_QTY, Math.max(1, Number.isFinite(nextQty) ? Math.trunc(nextQty) : 1));
  state.detail.qty = clamped;
  const input = $('detail-qty');
  const dec = $('detail-dec');
  const inc = $('detail-inc');
  if (input) input.value = String(clamped);
  if (dec) dec.disabled = clamped <= 1;
  if (inc) inc.disabled = clamped >= MAX_QTY;
}

/* ============================ ربط الأحداث ============================ */

function clearFilters() {
  state.filters = { query: '', categoryId: 'all', sort: 'default' };
  els['store-search'].value = '';
  els['search-clear'].hidden = true;
  els['sort-select'].value = 'default';
  renderCategoryChips();
  renderProducts();
}

function onGridClick(event) {
  const btn = event.target.closest('[data-action]');
  if (!btn) return;
  const id = btn.getAttribute('data-id');
  if (btn.dataset.action === 'add') {
    addToCart(id, 1);
  } else if (btn.dataset.action === 'details') {
    openProductModal(id);
  }
}

function bindEvents() {
  // زر التواصل عند عدم ضبط رقم واتساب المكتب
  for (const node of [els['header-wa'], els['footer-wa']]) {
    node.addEventListener('click', onUnreadyWaClick);
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') onUnreadyWaClick(e);
    });
  }

  // البحث
  const runSearch = debounce(() => {
    state.filters.query = els['store-search'].value.trim();
    els['search-clear'].hidden = els['store-search'].value.length === 0;
    renderProducts();
  }, 140);
  els['store-search'].addEventListener('input', runSearch);
  els['store-search'].addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      state.filters.query = els['store-search'].value.trim();
      els['search-clear'].hidden = els['store-search'].value.length === 0;
      renderProducts();
      els['products'].scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
  els['search-clear'].addEventListener('click', () => {
    els['store-search'].value = '';
    els['search-clear'].hidden = true;
    state.filters.query = '';
    renderProducts();
    els['store-search'].focus();
  });

  // الترتيب
  els['sort-select'].addEventListener('change', () => {
    state.filters.sort = els['sort-select'].value;
    renderProducts();
  });

  // التصنيفات
  els['category-chips'].addEventListener('click', (e) => {
    const chip = e.target.closest('[data-category]');
    if (!chip) return;
    state.filters.categoryId = chip.dataset.category || 'all';
    renderCategoryChips();
    renderProducts();
  });

  // شبكات المنتجات (مميزة + كل المنتجات)
  els['products-grid'].addEventListener('click', onGridClick);
  els['featured-grid'].addEventListener('click', onGridClick);

  // حالات التحميل
  els['products-retry'].addEventListener('click', loadData);
  els['products-empty-reset'].addEventListener('click', clearFilters);

  // السلة
  els['cart-open'].addEventListener('click', openCart);
  els['cart-close'].addEventListener('click', closeCart);
  els['cart-backdrop'].addEventListener('click', closeCart);
  els['cart-empty-continue'].addEventListener('click', () => {
    closeCart();
    els['products'].scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  els['cart-clear-btn'].addEventListener('click', () => {
    if (!Cart.getItems().length) return;
    if (window.confirm('هل تريد تفريغ سلة المشتريات بالكامل؟')) {
      Cart.clearCart();
      toast('تم تفريغ السلة', 'info');
    }
  });
  els['cart-checkout-btn'].addEventListener('click', openCheckoutFromCart);

  els['cart-items'].addEventListener('click', (e) => {
    const item = e.target.closest('.cart-item');
    if (!item) return;
    const id = item.dataset.id;
    const current = Cart.getQuantity(id);
    if (e.target.closest('[data-cart-remove]')) {
      Cart.removeItem(id);
    } else if (e.target.closest('[data-cart-inc]')) {
      if (current >= MAX_QTY) {
        toast('الحد الأقصى لكمية المنتج الواحد هو 10000.', 'error');
      } else {
        Cart.setItemQuantity(id, current + 1);
      }
    } else if (e.target.closest('[data-cart-dec]')) {
      if (current > 1) Cart.setItemQuantity(id, current - 1);
    }
  });
  els['cart-items'].addEventListener('change', (e) => {
    const input = e.target.closest('[data-cart-qty]');
    if (!input) return;
    const item = input.closest('.cart-item');
    const id = item.dataset.id;
    const current = Cart.getQuantity(id);
    const val = Number(input.value);
    if (!Number.isInteger(val) || val < 1) {
      input.value = String(current);
      toast('أدخل كمية صحيحة (رقم صحيح من 1 إلى 10000).', 'error');
      return;
    }
    if (val > MAX_QTY) {
      toast('الحد الأقصى لكمية المنتج الواحد هو 10000.', 'error');
      Cart.setItemQuantity(id, MAX_QTY);
      return;
    }
    Cart.setItemQuantity(id, val);
  });

  // نافذة تفاصيل المنتج
  els['product-modal-close'].addEventListener('click', closeProductModal);
  els['product-modal'].querySelector('[data-close-product]')?.addEventListener('click', closeProductModal);
  els['product-modal-body'].addEventListener('click', (e) => {
    if (e.target.closest('#detail-dec')) setDetailQty(state.detail.qty - 1);
    else if (e.target.closest('#detail-inc')) setDetailQty(state.detail.qty + 1);
    else if (e.target.closest('#detail-add-btn')) addToCart(state.detail.productId, state.detail.qty, { fromModal: true });
  });
  els['product-modal-body'].addEventListener('change', (e) => {
    if (e.target.id === 'detail-qty') {
      const val = Number(e.target.value);
      if (!Number.isInteger(val) || val < 1) {
        setDetailQty(state.detail.qty);
        toast('أدخل كمية صحيحة.', 'error');
      } else {
        setDetailQty(val);
      }
    }
  });

  // ESC لإغلاق النوافذ
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const checkout = $('checkout-modal');
    if (checkout && !checkout.hidden) return; // يتولاه checkout.js
    if (!els['product-modal'].hidden) {
      closeProductModal();
    } else if (els['cart-drawer'].classList.contains('open')) {
      closeCart();
    }
  });

  // صورة بديلة تلقائياً عند فشل تحميل صورة المنتج
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (img instanceof HTMLImageElement && img.dataset.fallback) {
      const fallback = img.dataset.fallback;
      img.removeAttribute('data-fallback');
      img.src = fallback;
    }
  }, true);
}

/* ============================ بدء التشغيل ============================ */

function init() {
  cacheEls();
  bindEvents();
  Cart.subscribe(syncCartUi);
  renderCart(); // يعرض حالة التحميل إن كانت السلة تحتوي عناصر
  loadData();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
