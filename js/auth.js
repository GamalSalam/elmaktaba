// =====================================================================
// js/auth.js — دخول/خروج المدير + حارس صفحات الإدارة
// ---------------------------------------------------------------------
// * الحماية الحقيقية في قاعدة البيانات (RLS + private.assert_admin).
// * الحماية هنا (توجيه الصفحة) لتحسين التجربة فقط.
// * بوابات الدخول بالترتيب (أي فشلٍ منها يظهر «لا يمكن الدخول»):
//   1) حساب موجود في Supabase Auth + كلمة مرور صحيحة + بريد مؤكد.
//   2) صفٌّ بنفس user_id في public.admin_users (صلاحية المدير).
//   3) دالة public.whoami() وصلاحياتها منفذة (0003 + 0004 + reload schema).
//   نميّز بين فشل (2) وفشل (3) صراحةً حتى لا يُخفي خطأُ إعدادٍ على أنه
//   «حساب ليس مديراً» ويُسجَّل خروج المدير بلا سبب واضح.
// =====================================================================

import { supabase, errorMessage, isConfigured } from './supabase.js';

const LOGIN_URL = 'login.html';
const ADMIN_URL = 'admin.html';

/** رسالة موحّدة عندما تتعطل دالة التحقق من الصلاحية نفسها (ليست «ليس مديراً») */
const RPC_ERROR_HINT =
  'تعذّر التحقق من صلاحية المدير من قاعدة البيانات. نفّذ ملفي database/migrations/0003_functions.sql و0004_policies.sql في Supabase SQL Editor ثم نفّذ: notify pgrst, \'reload schema\'; ثم أعد المحاولة. راجع docs/03-فحص-وإصلاح-دخول-المدير.md';

function isLoginPage() {
  return /login\.html$/i.test(location.pathname) || document.body?.classList.contains('login-page');
}

/** هل الإعدادات جاهزة؟ إن لم تكن يعيد رسالة عربية واضحة */
function requireClient() {
  if (supabase && isConfigured()) return null;
  return 'إعدادات الاتصال غير مكتملة. راجع js/config.js (SUPABASE_URL و Publishable key).';
}

/** هل خطأ RPC يعني دالة/جدولاً غائباً أو رفض صلاحية؟ (إعداد ناقص، وليس «ليس مديراً») */
function isSchemaOrPermissionError(error) {
  const raw = String(error?.message || error || '');
  const code = String(error?.code || '');
  return /Could not find the (function|table)|schema cache|permission denied|function .* does not exist|relation .* does not exist/i.test(raw)
    || code === 'PGRST202' || code === 'PGRST205' || code === '42501' || code === '42883' || code === '42P01';
}

/** هل انتهت الجلسة (JWT منتهٍ)؟ عندها نعاملها كغياب جلسة لا كخطأ صلاحية */
function isExpiredSessionError(error) {
  const raw = String(error?.message || error || '');
  const code = String(error?.code || '');
  return /JWT expired|Invalid JWT|session.*expired/i.test(raw) || code === 'PGRST301';
}

/** ترجمة أخطاء المصادقة الشائعة إلى رسائل عربية واضحة */
function authErrorMessage(error) {
  const raw = String(error?.message || error || '');
  const code = String(error?.code || '').toLowerCase();
  if (code === 'invalid_credentials' || /Invalid login credentials/i.test(raw)) return 'البريد الإلكتروني أو كلمة المرور غير صحيحة.';
  if (code === 'email_not_confirmed' || /Email not confirmed/i.test(raw)) return 'البريد الإلكتروني لهذا الحساب غير مؤكد. فعّل «Auto Confirm User» عند إنشاء المستخدم في Supabase ثم أعد المحاولة.';
  if (code === 'too_many_requests' || /rate limit|Too many requests/i.test(raw)) return 'محاولات كثيرة خلال وقت قصير. انتظر قليلاً ثم أعد المحاولة.';
  if (code === 'user_not_found' || /User not found/i.test(raw)) return 'لا يوجد حساب بهذا البريد الإلكتروني.';
  if (/User banned|user.*banned/i.test(raw)) return 'هذا الحساب محظور في Supabase. ألغِ الحظر من Authentication ← Users ثم أعد المحاولة.';
  if (isExpiredSessionError(error)) return 'انتهت الجلسة الحالية. سجّل الدخول من جديد.';
  return errorMessage(error, 'فشل تسجيل الدخول.');
}

/** رسالة عربية لأخطاء استدعاء whoami، مع التفاصيل الأصلية بين قوسين للتشخيص */
function whoAmIErrorMessage(error) {
  const raw = String(error?.message || error || '');
  if (isExpiredSessionError(error)) return 'انتهت الجلسة الحالية. سجّل الدخول من جديد.';
  if (isSchemaOrPermissionError(error)) return `${RPC_ERROR_HINT} — التفاصيل: ${raw}`;
  return errorMessage(error, 'تعذّر التحقق من صلاحية الحساب.');
}

/**
 * التحقق من الجلسة الحالية وصلاحية المدير عبر whoami().
 * يعيد: { configured, session, who, isAdmin, error, errorKind }
 *   errorKind: null | 'config' | 'session' | 'rpc' | 'not_admin'
 *   - 'rpc': الجلسة موجودة لكن التحقق نفسه تعطل (دالة غائبة/صلاحية) — لا يعني «ليس مديراً».
 *   - 'not_admin': whoami ردّ بنجاح وقال is_admin = false فعلاً.
 */
export async function getAdminContext() {
  const configErr = requireClient();
  if (configErr) return { configured: false, error: configErr, errorKind: 'config', session: null, who: null, isAdmin: false };

  let session = null;
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    session = data?.session || null;
  } catch (err) {
    return { configured: true, error: authErrorMessage(err), errorKind: 'session', session: null, who: null, isAdmin: false };
  }
  if (!session) return { configured: true, session: null, who: null, isAdmin: false, errorKind: null };

  try {
    const { data: who, error } = await supabase.rpc('whoami');
    if (error) throw error;
    const isAdmin = Boolean(who?.is_admin);
    return {
      configured: true,
      session,
      who: who || null,
      isAdmin,
      error: null,
      errorKind: isAdmin ? null : 'not_admin',
    };
  } catch (err) {
    if (isExpiredSessionError(err)) {
      return { configured: true, error: 'انتهت الجلسة الحالية. سجّل الدخول من جديد.', errorKind: 'session', session: null, who: null, isAdmin: false };
    }
    return {
      configured: true,
      error: whoAmIErrorMessage(err),
      errorKind: 'rpc',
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

  const cleanEmail = String(email || '').trim().toLowerCase();
  const { data, error } = await supabase.auth.signInWithPassword({
    email: cleanEmail,
    password: String(password || ''),
  });
  if (error) {
    const err = new Error(authErrorMessage(error));
    err.code = error.code || 'auth_error';
    throw err;
  }

  const { data: who, error: whoErr } = await supabase.rpc('whoami');
  if (whoErr) {
    // فشل إعداد/اتصال بالدالة نفسها — ليس حكماً بأن الحساب ليس مديراً.
    await supabase.auth.signOut().catch(() => {});
    const err = new Error(whoAmIErrorMessage(whoErr));
    err.code = 'rpc_error';
    throw err;
  }
  if (!who?.is_admin) {
    await supabase.auth.signOut().catch(() => {});
    const err = new Error(
      `«${cleanEmail}» موجود في Supabase Auth لكنه غير مضاف إلى جدول المديرين (public.admin_users)، لذلك لا يمكنه فتح لوحة الإدارة. شغّل ملف database/fix_admin_login.sql في Supabase SQL Editor (الخطوة 2 فيه تضيفه بالبريد مباشرة دون نسخ المعرّف) ثم أعد المحاولة.`
    );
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
  if (!ctx.configured) {
    location.replace(`${LOGIN_URL}?reason=config`);
    return null;
  }
  if (!ctx.session) {
    location.replace(ctx.errorKind === 'session' ? `${LOGIN_URL}?reason=session_expired` : LOGIN_URL);
    return null;
  }
  if (ctx.errorKind === 'rpc') {
    // لا نطرد الجلسة ولا نقول «ليس مديراً»: السبب إعدادي. صفحة الدخول
    // ستعيد الفحص، تعرض الخطأ الدقيق، وتسجّل الخروج بنفسها عند الحاجة.
    location.replace(`${LOGIN_URL}?reason=rpc_error`);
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

  // رسالة سبب التحويل (مثلاً: حساب غير مدير أو خطأ إعداد)
  const params = new URLSearchParams(location.search);
  if (params.get('reason') === 'not_admin') {
    showNotice('الحساب الذي سجّلت به سابقاً ليس حساب مدير (غير مضاف إلى public.admin_users)، لذلك تم تسجيل خروجه. راجع خطوات الإصلاح في docs/03-فحص-وإصلاح-دخول-المدير.md');
  } else if (params.get('reason') === 'rpc_error') {
    showNotice('تعذّر التحقق من صلاحية المدير من قاعدة البيانات. جارٍ عرض التفاصيل أسفل إن وُجدت…');
  } else if (params.get('reason') === 'session_expired') {
    showNotice('انتهت جلستك السابقة. سجّل الدخول من جديد.');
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
    showNotice('');
    const email = emailInput.value.trim().toLowerCase();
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
    if (ctx.session && ctx.errorKind === 'rpc') {
      // الجلسة صالحة لكن التحقق من الصلاحية تعطل — نعرض السبب الدقيق بدل
      // رسالة «ليس مديراً» المضللة، ثم ننهي الجلسة لتفادي حلقة إعادة توجيه.
      await adminLogout();
      showNotice('');
      showAlert(ctx.error);
    } else if (ctx.session && ctx.errorKind === 'not_admin') {
      await adminLogout();
      if (!params.get('reason')) {
        showNotice('كانت هناك جلسة لحساب غير مدير؛ تم تسجيل خروجها. سجّل الدخول بحساب المدير المضاف إلى public.admin_users.');
      }
    } else if (ctx.error && ctx.errorKind === 'session') {
      showAlert(ctx.error);
    }
    if (ctx.error && !ctx.session && ctx.errorKind !== 'session') showAlert(ctx.error);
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
