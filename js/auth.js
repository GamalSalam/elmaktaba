// =====================================================================
// js/auth.js — دخول/خروج المدير + حارس صفحات الإدارة
// ---------------------------------------------------------------------
// * الحماية الحقيقية في قاعدة البيانات (RLS + private.assert_admin).
// * الحماية هنا (توجيه الصفحة) لتحسين التجربة فقط.
// =====================================================================

import { supabase, errorMessage, isConfigured } from './supabase.js';

const LOGIN_URL = 'login.html';
const ADMIN_URL = 'admin.html';

function isLoginPage() {
  return /login\.html$/i.test(location.pathname) || document.body?.classList.contains('login-page');
}

/** هل الإعدادات جاهزة؟ إن لم تكن يعيد رسالة عربية واضحة */
function requireClient() {
  if (supabase && isConfigured()) return null;
  return 'إعدادات الاتصال غير مكتملة. راجع js/config.js (SUPABASE_URL و Publishable key).';
}

/** ترجمة أخطاء المصادقة الشائعة إلى رسائل عربية واضحة */
function authErrorMessage(error) {
  const raw = String(error?.message || error || '');
  if (/Invalid login credentials/i.test(raw)) return 'البريد الإلكتروني أو كلمة المرور غير صحيحة.';
  if (/Email not confirmed/i.test(raw)) return 'البريد الإلكتروني لهذا الحساب غير مؤكد. راجع إعدادات المستخدم في Supabase.';
  if (/rate limit|Too many requests/i.test(raw)) return 'محاولات كثيرة خلال وقت قصير. انتظر قليلاً ثم أعد المحاولة.';
  if (/User not found/i.test(raw)) return 'لا يوجد حساب بهذا البريد الإلكتروني.';
  return errorMessage(error, 'فشل تسجيل الدخول.');
}

/**
 * التحقق من الجلسة الحالية وصلاحية المدير عبر whoami().
 * يعيد: { configured, session, who, isAdmin }
 */
export async function getAdminContext() {
  const configErr = requireClient();
  if (configErr) return { configured: false, error: configErr, session: null, who: null, isAdmin: false };

  let session = null;
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    session = data?.session || null;
  } catch (err) {
    return { configured: true, error: authErrorMessage(err), session: null, who: null, isAdmin: false };
  }
  if (!session) return { configured: true, session: null, who: null, isAdmin: false };

  try {
    const { data: who, error } = await supabase.rpc('whoami');
    if (error) throw error;
    return { configured: true, session, who: who || null, isAdmin: Boolean(who?.is_admin) };
  } catch (err) {
    return {
      configured: true,
      error: errorMessage(err, 'تعذّر التحقق من صلاحية الحساب.'),
      session,
      who: null,
      isAdmin: false,
    };
  }
}

/** تسجيل دخول المدير (يرفض الحسابات غير المدرجة في admin_users ويسجّلها خروجاً) */
export async function adminLogin(email, password) {
  const configErr = requireClient();
  if (configErr) throw new Error(configErr);

  const { data, error } = await supabase.auth.signInWithPassword({
    email: String(email || '').trim(),
    password: String(password || ''),
  });
  if (error) {
    const err = new Error(authErrorMessage(error));
    err.code = error.code || 'auth_error';
    throw err;
  }

  const { data: who, error: whoErr } = await supabase.rpc('whoami');
  if (whoErr) {
    await supabase.auth.signOut().catch(() => {});
    throw new Error(errorMessage(whoErr, 'تعذّر التحقق من صلاحية الحساب.'));
  }
  if (!who?.is_admin) {
    await supabase.auth.signOut().catch(() => {});
    const err = new Error('هذا الحساب ليس حساب مدير معتمداً. تواصل مع مسؤول النظام لإضافته إلى قائمة المديرين.');
    err.code = 'not_admin';
    throw err;
  }
  return { session: data?.session || null, who };
}

/** تسجيل الخروج */
export async function adminLogout() {
  if (!supabase) return;
  try {
    await supabase.auth.signOut();
  } catch {
    /* تجاهل: الحارس سيعيد التوجيه لصفحة الدخول على أي حال */
  }
}

/** حارس صفحة الإدارة: يعيد سياق المدير أو يعيد التوجيه إلى login.html */
export async function guardAdminPage() {
  const ctx = await getAdminContext();
  if (!ctx.configured || !ctx.session) {
    location.replace(LOGIN_URL);
    return null;
  }
  if (!ctx.isAdmin) {
    await adminLogout();
    location.replace(`${LOGIN_URL}?reason=not_admin`);
    return null;
  }
  return ctx;
}

/* ============================ صفحة الدخول ============================ */

function initLoginPage() {
  const $ = (id) => document.getElementById(id);
  const form = $('login-form');
  const emailInput = $('login-email');
  const passInput = $('login-password');
  const submitBtn = $('login-submit');
  const alertBox = $('login-alert');
  const noticeBox = $('login-notice');
  const checking = $('login-checking');
  const toggleBtn = $('login-toggle-pass');

  function showAlert(msg) {
    alertBox.textContent = msg || '';
    alertBox.hidden = !msg;
  }
  function showNotice(msg) {
    noticeBox.textContent = msg || '';
    noticeBox.hidden = !msg;
  }
  function setBusy(busy) {
    submitBtn.disabled = busy;
    submitBtn.textContent = busy ? 'جارٍ تسجيل الدخول…' : 'تسجيل الدخول';
  }
  function showForm() {
    checking.hidden = true;
    form.hidden = false;
    emailInput.focus({ preventScroll: true });
  }

  // رسالة سبب التحويل (مثلاً: حساب غير مدير)
  const params = new URLSearchParams(location.search);
  if (params.get('reason') === 'not_admin') {
    showNotice('الحساب الذي سجّلت به سابقاً ليس حساب مدير، لذلك تم تسجيل خروجه.');
  }

  // اسم المتجر من العرض العام
  if (supabase && isConfigured()) {
    supabase.from('settings_public').select('store_name').maybeSingle().then(({ data }) => {
      if (data?.store_name) {
        $('login-store-name').textContent = data.store_name;
        document.title = `دخول المدير | ${data.store_name}`;
      }
    }).catch(() => {});
  }

  toggleBtn?.addEventListener('click', () => {
    const show = passInput.type === 'password';
    passInput.type = show ? 'text' : 'password';
    toggleBtn.setAttribute('aria-pressed', String(show));
    toggleBtn.setAttribute('aria-label', show ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور');
    passInput.focus({ preventScroll: true });
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    showAlert('');
    const email = emailInput.value.trim();
    const password = passInput.value;
    if (!email || !password) {
      showAlert('أدخل البريد الإلكتروني وكلمة المرور.');
      (!email ? emailInput : passInput).focus();
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showAlert('صيغة البريد الإلكتروني غير صحيحة.');
      emailInput.focus();
      return;
    }
    setBusy(true);
    try {
      await adminLogin(email, password);
      passInput.value = '';
      location.replace(ADMIN_URL);
    } catch (err) {
      showAlert(err?.message || 'فشل تسجيل الدخول.');
      if (err?.code === 'not_admin') {
        passInput.value = '';
        emailInput.focus();
      } else {
        passInput.select();
      }
    } finally {
      setBusy(false);
    }
  });

  // فحص الجلسة الحالية: إن كان مديراً ننتقل مباشرة للوحة
  (async function checkExisting() {
    const configErr = requireClient();
    if (configErr) {
      checking.hidden = true;
      showAlert(configErr);
      form.hidden = false;
      submitBtn.disabled = true;
      return;
    }
    const ctx = await getAdminContext();
    if (ctx.session && ctx.isAdmin) {
      location.replace(ADMIN_URL);
      return;
    }
    if (ctx.session && !ctx.isAdmin) {
      await adminLogout();
      showNotice('كانت هناك جلسة لحساب غير مدير؛ تم تسجيل خروجها. سجّل الدخول بحساب المدير.');
    }
    if (ctx.error && !ctx.session) showAlert(ctx.error);
    showForm();
  })();
}

/* ============================ التشغيل ============================ */

if (isLoginPage()) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initLoginPage, { once: true });
  } else {
    initLoginPage();
  }
}
