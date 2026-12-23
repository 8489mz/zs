# قدرات الواجهة والتنقل والتوطين

[فهرس النظام](SYSTEM_CAPABILITIES.md) · [الخريطة المعمارية](SYSTEM_BLUEPRINT.md) · [قواعد التوثيق](docs/capabilities/README.md)

## النطاق وملكية التوثيق

هذا هو ملف تفاصيل **الواجهة والتنقل والتوطين** المعتمد للتحديثات القادمة. مسارات الملكية: مجال عابر للموديولات؛ راجع الأقسام ومسارات التنفيذ أدناه.

**حالة الدليل:** أُعيد تنظيم الوثائق في 25 أكتوبر 2026؛ لم تُعد اختبارات التشغيل في عملية النقل. نسب الجاهزية والتواريخ داخل السجلات المنقولة ادعاءات تاريخية بنطاقها، وليست اعتماداً جديداً. تحقق من الكود والاختبار والـcommit قبل اعتماد أي حالة.

**مجالات مرتبطة:** [الإعدادات والأنشطة والباقات](SETTINGS_CAPABILITIES.md) · [التشغيل والنشر والأداء والنسخ الاحتياطي](RUNTIME_CAPABILITIES.md)

## التحديثات الحالية

عند تعديل قدرة، حدّث وصفها في مكانها أو أضف سجلاً بمعرّف ثابت: السلوك والحدود، مصادر الكود، الاختبارات ونتائجها الفعلية، تاريخ التحقق والـcommit. اربط المجالات المتأثرة دون نسخ تفاصيلها.

<a id="ui-seasonal-executive-themes-20261222"></a>
### نظام الثيمات الموسمية الفاخرة وشاشة الفتح الموحدة (SaaS Web + Electron) — 22 ديسمبر 2026
- **السلوك والضوابط:**
  - دعم 5 ثيمات موسمية تنفيذية فاخرة (`ramadan`, `eid_fitr`, `eid_adha`, `hijri_new_year`, `new_year`) بالإضافة إلى الثيم المؤسسي الأصلي المطوّر بهوية **Executive Light Precision** (`default`) عبر سمة `html[data-seasonal-theme]` في الوضعين الفاتح والداكن بتباين WCAG AA، مع مشاهد Inline SVG تعبيرية خفيفة بحركة CSS GPU فقط (`transform`/`opacity`) لكل موسم (فوانيس وهلال رمضان، ميداليات وأقواس عيد الفطر، قباب ومآذن ومشكاة عيد الأضحى، أسطرلاب وهلال العام الهجري، بلورات ثلج هندسية كريستالية للعام الميلادي الجديد، وحلقات الدقة الكحلية وشعار Z الملكي و3 مؤشرات لمراحل الإقلاع في الثيم الأصلي — صفر صور خارجية، صفر Canvas، احترام `prefers-reduced-motion`، وحظر كامل لرموز الكريسماس والرسومات الكرتونية).
  - **حصانة الكاشير والطباعة:** يقتصر الأثر البصري على شاشة الفتح (Electron Splash + SaaS Boot)، وشاشة تسجيل الدخول، والشريط العلوي وتهنئته المقتضبة (ثابتة بدون حركة)، ولمسات الـ accent الهادئة؛ ولا يمس تخطيط شاشة POS أو أزرارها أو تباين الأرقام أو قوالب الطباعة الحرارية (58mm/80mm) وA4.
  - **أولوية الحل الصارمة:** `اختيار المستخدم بالرجوع للأصلي (useOriginalTheme)` ← `معاينة الأدمن المحلية` ← `الإعداد المركزي النشط (GET /api/public/seasonal-theme)` ← `التقويم المدمج الاحتياطي (2026–2030)` ← `default`.
  - **Electron ودقة الإصدار عند التحديث:** حفظ التفضيل والإعداد المركزي ذرياً في `<userData>/seasonal-theme.json` مع تعافٍ آمن عند تلف الملف، وقراءة فورية قبل تحميل React/Backend لتمرير الثيم ولون الخلفية والتهنئة ورقم الإصدار الحي (`?v=...&port=...&managed=1`) لشاشة `loading.html` بدون وميض أبيض أو رقم إصدار ثابت، مع اعتماد أعلى Semver في `getAppDisplayVersion()` ومنح `?v=` أولوية على `localStorage` وتوافق خلفي آمن عند ترقية نسخ EXE قديمة عبر OTA Patch.
  - **التحكم المركزي والمعاينة الحية:** شاشة السوبر أدمن `/saas-admin/seasonal-theme` (`GET/PUT /api/saas-admin/seasonal-theme`) لنشر المواسم بدون بناء تحديث جديد، مع قسم «معاينة الثيمات الموسمية وشاشة الفتح» في الإعدادات العامة ولوحة السوبر أدمن، وزر «الرجوع للثيم الأصلي» الفوري في الشريط العلوي وقائمة الحساب والإعدادات.
  - **صقل الشريط العلوي وزخارف الهوامش الجانبية للوحة التحكم فقط (23 ديسمبر 2026):** استبدال زر «الأصلي» داخل شارة التهنئة بالهيدر العلوي بأيقونة إغلاق خفيفة (`×`) مع تلميح «إخفاء المظهر الموسمي» تُخفي الشارة نهائياً عند النقر دون إظهار زر دائم باسم «تفعيل الثيم الموسمي» في الشريط العلوي (مع إبقاء إعادة التفعيل في قائمة الحساب والإعدادات)، وإضافة تركيب ثنائي متوازن متدلٍ بأسلوب Line-art ذهبي فاخر بتعبئة زجاجية شفافة (`DashboardSeasonalOrnaments.tsx` + `ornaments/{islamic,year}-hanging-ornaments.tsx`، شفافية `0.66–0.74` في الوضع الفاتح و`0.72–0.80` في الداكن، بدون `drop-shadow`) بـ `position: absolute` و`pointer-events: none` في الفراغين الأيمن والأيسر لصفحة «لوحة التحكم اليومية» فقط على الشاشات العريضة (`@media (min-width: 1440px)` + `@container (min-width: 1420px)` لضمان صفر تداخل على `1366px` و`1920px`) بحركة نزول `0.72s` وهزّتين متخامدتين تستقران تماماً عند `0deg` (`0%` استهلاك CPU/GPU في الخمول) وتحترم `prefers-reduced-motion` وتختفي تلقائياً عند إخفاء المظهر الموسمي أو الطباعة.
- **مصادر التنفيذ:** `frontend/src/lib/seasonal-theme/`، `frontend/src/styles/partials/seasonal-themes.css`، `frontend/src/shared/hooks/use-seasonal-theme.ts`، `frontend/src/shared/components/seasonal-theme/` (شاملاً `SeasonalTopbarGreeting.tsx` و`DashboardSeasonalOrnaments.tsx` و`SeasonalAmbientScene.tsx` و`scenes/` للمشاهد الستة)، `frontend/src/features/dashboard/pages/DashboardPage.tsx`، `frontend/index.html`، `frontend/src/main.tsx`، `frontend/src/app/providers.tsx`، `frontend/src/app/router/root-router.tsx`، `frontend/src/features/auth/pages/LoginPage.tsx`، `frontend/src/shared/layout/GlobalAppToolbar.tsx`، `frontend/src/shared/layout/app-account-menu.tsx`، `frontend/src/features/settings/components/forms/tabs/general-settings-tab/general-settings-brand.tsx`، `frontend/src/features/saas-admin/pages/SaasSeasonalThemesPage.tsx`، `frontend/src/features/saas-admin/hooks/useSaasSeasonalTheme.ts`، `frontend/electron/seasonal-theme-calendar.cjs`، `frontend/electron/seasonal-splash-themes.cjs`، `frontend/electron/seasonal-theme-store.cjs`، `frontend/electron/loading.html`، `frontend/electron/splash.html`، `frontend/electron/main.cjs`، `frontend/electron/preload.cjs`، `backend/src/common/seasonal-theme/`، `backend/src/modules/public/public.controller.ts`، `backend/src/modules/saas-admin/saas-admin.controller.ts`، `backend/src/modules/saas-admin/dto/seasonal-theme.dto.ts`.
- **المجالات المرتبطة:** [إدارة المنصة والاشتراكات](SAAS_CAPABILITIES.md#saas-seasonal-theme-remote-config-20261222) · [الإعدادات والأنشطة والباقات](SETTINGS_CAPABILITIES.md)
- **التحقق (22 ديسمبر 2026، فرع `feat/seasonal-themes`):** اختبارات الوحدة والعقود (`frontend/src/lib/seasonal-theme/seasonal-theme.spec.ts` 9/9، `frontend/src/features/updates/pages/version-sources-agree.spec.ts` 6/6، `frontend/src/shared/utils/frontend-xss-sinks.spec.ts` 3/3، `scripts/test-electron-seasonal-theme.cjs` + `scripts/test-electron-release-contracts.cjs` 10/10، `backend/test/critical/seasonal-theme-tenant-guard.spec.ts` تحت `TenantGuard` بوضع `assert`) مع ESLint خالٍ من الأخطاء وتحديث `docs/maps/`.

<a id="ui-display-surface-contrast-themes-20261207"></a>
### أنماط وضوح العرض وتباين الخلفية الهجينة (شاشات الكاشير والإعدادات العامة) — 7 ديسمبر 2026
- **السلوك والضوابط:**
  - إضافة 4 أنماط جاهزة لوضوح العرض وتباين الخلفية (`standard` القياسي الافتراضي، `high-contrast` تباين عالٍ لشاشات الكاشير/TN، `soft-slate` رمادي هادئ ضد التوهج، `warm-paper` ورقي دافئ مريح للعين) عبر سمة الجذر `html[data-surface-theme]` دون أي تأثير CSS على الوضع القياسي الافتراضي.
  - تطبيق معمارية هجينة بطبقتين للأولوية: (1) تخصيص محلي على مستوى المتصفح/الجهاز في `localStorage` (`zs_display_surface_theme_device_v1`) يُحمّل مبكراً قبل أول رسم عبر `initDisplaySurfaceThemeEarly()` لمنع الوميض الأبيض ومرتبط بالشاشة الفعلية وليس بحساب الكاشير، (2) افتراضي للمنشأة محفوظ في جدول `settings` (`displaySurfaceTheme` مع تطبيع وتحقق في `SettingsSave`) كـ fallback لأي جهاز لم يخصّص نفسه محلياً.
  - توفير التحكم من موضعين متكاملين: داخل **الإعدادات العامة** أسفل «لون الواجهة المخصص» (مع تبديل نطاق «هذا المتصفح فقط» أو «افتراضي المنشأة» ومعاينة مصغّرة حية واستعادة اتّباع افتراضي المنشأة)، و**مبدّل سريع فوري** بأيقونة شاشة في شريط أدوات نقطة البيع (`PosDisplaySurfaceSwitcher` داخل `PosWorkspaceHeaderWindowControls`) وكذلك داخل نافذة «تخصيص واجهة الكاشير» (`PosCustomizationDialog`) لدعم الكمبيوتر والموبايل.
  - تغطية كاملة لملف `display-surface-themes.css` لكروت الأصناف في الـ POS، أزرار «أضف الآن»، صفوف السلة بتظليل متبادل (Zebra)، أزرار العدادات (`+` / `-`)، نافذة مراجعة وإتمام البيع، الأزرار الثانوية، حقول الإدخال، وجداول وكروت المنظومة، مع رفع حجم خط السعر في كروت أصناف نقطة البيع على شاشات الكمبيوتر إلى `16px` (`font-weight: 700`, `tabular-nums`) وإلغاء سقف العرض الثابت (`185px`/`190px`) في عرضي «معرض الصور» و«كروت مضغوطة» ليملآ عرض الشبكة بالكامل (`repeat(auto-fill, minmax(155px, 1fr))`).
- **مسارات التنفيذ:** `frontend/src/lib/theme.ts`، `frontend/src/lib/theme.spec.ts`، `frontend/src/shared/hooks/use-display-surface-theme.ts`، `frontend/src/shared/components/DisplaySurfaceThemeSwatch.tsx`، `frontend/src/styles/partials/display-surface-themes.css`، `frontend/src/styles/partials/pos-compact-fix.css`، `frontend/src/styles/app.css`، `frontend/src/main.tsx`، `frontend/src/app/providers.tsx`، `frontend/src/features/pos/components/pos-products/PosProductsScrollContainer.tsx`، `frontend/src/features/pos/components/pos-products/PosProductGroupCardComfortable.tsx`، `frontend/src/features/pos/components/pos-products/PosProductGroupCardCompact.tsx`، `frontend/src/features/pos/components/pos-products/PosProductGroupCardGallery.tsx`، `frontend/src/features/settings/components/forms/tabs/general-settings-tab/general-settings-brand.tsx`، `frontend/src/features/settings/components/forms/tabs/GeneralSettingsTab.tsx`، `frontend/src/features/settings/components/forms/SettingsMainForm.tsx`، `frontend/src/features/settings/components/forms/settings-field-metadata.ts`، `frontend/src/features/settings/schemas/settings.schema.ts`، `frontend/src/features/settings/contracts.ts`، `frontend/src/features/settings/contracts.spec.ts`، `frontend/src/types/domain-models/system.ts`، `frontend/src/types/domain-models/settings.ts`، `frontend/src/features/pos/components/pos-workspace/pos-workspace-header/PosDisplaySurfaceSwitcher.tsx`، `frontend/src/features/pos/components/pos-workspace/pos-workspace-header/PosWorkspaceHeaderWindowControls.tsx`، `frontend/src/features/pos/components/pos-workspace/PosCustomizationDialog.tsx`، `backend/src/modules/settings/settings/settings-save.ts`.
- **المجالات المرتبطة:** [الإعدادات والأنشطة والباقات](SETTINGS_CAPABILITIES.md) · [المبيعات ونقاط البيع](SALES_CAPABILITIES.md)
- **حالة التحقق (7 ديسمبر 2026):** أُضيفت اختبارات الوحدة (`theme.spec.ts` و`contracts.spec.ts`) ولم تُشغّل حزم الاختبارات أو `tsc` أو البناء تلقائياً التزاماً بسياسة تأجيل التحقق حتى أمر المستخدم الصريح.

<a id="ui-global-shortcuts-guide-20261201"></a>
### دليل الاختصارات الموحد للمنظومة والكاشير (`F1`) واختصارات العمل اليومي العامة — 1 ديسمبر 2026
- **السلوك والضوابط:**
  - توحيد نافذة الاختصارات (`PosShortcutsHelpModal`) كمصدر وحيد عبر `AppShellMain` و`useToolbarStore` لتعمل بضغطة `F1` من أي شاشة في المنظومة (وليس داخل الكاشير فقط)، مع زر اختصار أيقونة كيبورد في الشريط العلوي (`GlobalAppToolbar`) واستعادة تلقائية لتركيز خانة الباركود عند إغلاقها داخل شاشة الكاشير.
  - إعادة تصميم الدليل بثلاث بطاقات متوازنة متوافقة مع شاشات `14"` إلى `32"` بدون تمرير خارجي: (1) اختصارات المنظومة العامة، (2) الكاشير: البحث والفحص والسلة، (3) الكاشير: الدفع والمعلقة والطباعة.
  - إضافة وتفعيل الاختصارات العامة الجديدة المحمية بالصلاحيات: `Ctrl+Alt+P` (فاحص السعر والرصيد السريع عبر `GlobalPriceCheckerShortcut` المحمّل كسولاً)، `Ctrl+Alt+E` (تسجيل مصروف تشغيلي سريع عبر `/expenses?new=1`)، `Ctrl+Alt+K` (فتح الكاشير `/pos`)، `Ctrl+Alt+B` (فاتورة شراء جديدة `/purchases/new`)، `Ctrl+Alt+N` (صنف جديد `/products/new` خارج الكاشير ومودال سريع داخله)، و`Ctrl+Alt+A` (المستشار الذكي زاد AI).
  - إصلاح دعم لوحة المفاتيح العربية (`KeyCode` + الحرف العربي) في `QuickOffersModal` (`Ctrl+Alt+S` إصلاح حرف `'س'` المعطوب)، و`SupplierQuickPaymentDialog` (`Ctrl+Alt+D` حرف `'ي'`)، و`quick-attendance-shortcut` (`Ctrl+Alt+H` حرف `'ا'`)، و`PosDraftSwitcherOverlay` (`Ctrl+Alt+F` حرف `'ب'`).
- **مسارات التنفيذ:** `frontend/src/features/pos/components/pos-workspace/PosShortcutsHelpModal.tsx`، `frontend/src/stores/toolbar-store.ts`، `frontend/src/shared/layout/app-shell.tsx`، `frontend/src/shared/layout/app-shell/app-shell-main.tsx`، `frontend/src/shared/layout/GlobalAppToolbar.tsx`، `frontend/src/shared/components/GlobalPriceCheckerShortcut.tsx`، `frontend/src/app/router/root-router.tsx`، `frontend/src/features/treasury/pages/ExpensesPage.tsx`، `frontend/src/features/products/components/QuickOffersModal.tsx`، `frontend/src/features/accounts/components/SupplierQuickPaymentDialog.tsx`، `frontend/src/shared/layout/quick-attendance-shortcut.tsx`، `frontend/src/features/pos/components/pos-workspace/PosDraftSwitcherOverlay.tsx`، `frontend/src/features/pos/components/PosWorkspace.tsx`، `frontend/src/features/pos/hooks/usePosWorkspaceKeyboardShortcuts.ts`.
- **حالة التحقق:** لم تُشغّل الاختبارات أو البناء بعد (تُؤجّل حتى طلب المستخدم الصريح وفق سياسة التنفيذ).

<a id="ui-tier-feature-gating-unification-20261113"></a>
### توحيد فحص ميزات الباقة بين المسارات والـ Hooks (`tenantHasFeature`) — 13 نوفمبر 2026
- **المشكلة والسلوك:** كان فحص الميزات للأنشطة التجارية في `hasRequiredFeature` (`frontend/src/app/router/access.ts`) و`useHasFeature` (`frontend/src/shared/hooks/use-permission.ts`) يمرّر ميزات مؤمَّنة بالباقة مثل `hr` و`accounting` و`installments` و`inventory` و`purchases` و`reports` كـ `true` دائماً، كما كان يحوّل `catalog` تلقائياً إلى `inventory`؛ ما أدى لفتح روابط الموارد البشرية والحسابات وإلغاء قفل خيار الموارد البشرية في `ModulesSettingsTab` على باقات `plan_basic` و`plan_pro`. تم توحيد المنطق في الدالة المشتركة `tenantHasFeature` بحيث تلتزم الموديولات المؤمَّنة بـ `tenant.features` عندما تكون الباقة محددة صراحةً مع إبقاء الأساسيات التشغيلية للتجارة (`pos`, `catalog`, `products`, `sales`, `crm`, `pricing`, `customers`, `treasury`, `expenses`) والمسارات التراثية بدون مصفوفة ميزات.
- **التكامل مع قائمة المتجر:** تفاصيل حصر رابط `online-orders` وبانر الطلبات و`PosWorkspaceHeader` موثقة مع نتائج الاختبارات في [STOREFRONT_CAPABILITIES.md](STOREFRONT_CAPABILITIES.md#storefront-sidebar-pos-entitlement-20261113) و[ARCHITECTURE_INVARIANTS.md](ARCHITECTURE_INVARIANTS.md).
- **الاختبار:** تغطية `access.spec.ts` (16/16، يثبت حجب `/hr` و`/accounting` و`/installments` و`/storefront` عن `plan_pro` وحجب `/inventory` و`/purchases` عن `plan_basic` مع بقاء `/online-orders` متاحاً بالوصول المباشر).

## فهرس الأقسام المنقولة

- [قدرة: دستور منع التكرار الصارم في القوائم الجانبية ومساحات العمل (Zero Sidebar Duplication Invariant) — ✅ مفعّلة ومكتملة 100% (أكتوبر 2026)](#cap-008)
- [قدرة: دستور التابات والتمرير الأفقي الذكي بعجلة الماوس (Universal Horizontal Scroll Tabs Standard) — ✅ مفعّلة ومكتملة 100% (أكتوبر 2026)](#cap-009)
- [قدرة: منظومة الترجمة والتعريب والتحويل متعدد اللغات الآلي الذكي (Automated Universal Multi-Language Architecture & Instant Locale Generation Engine) — ✅ مفعّلة ومكتملة 100% (أكتوبر 2026)](#cap-010)
- [قدرة: دستور شاشات الموبايل المضغوطة وعزل نسخة الكمبيوتر وحظر أسهم الرجوع في الشاشات الرئيسية — ✅ مفعّلة ومحروسة (أكتوبر 2026)](#cap-019)
- [40. الهوية البصرية المؤسسية وتطهير الأيقونات الكرتونية (UI Enterprise Standardization & Zero Emoji Policy)](#cap-065)
- [41. شاشات العرض الملحقة لنقاط البيع المتطابقة مع دستور النظام البصري (POS Auxiliary Screens: CFD, KDS & Digital Signage)](#cap-066)
- [43. مركز البوابات والخدمات الميدانية الموحد (Enterprise Portals & Field Services Launchpad)](#cap-068)
- [49. التوحيد البصري المؤسسي الفاخر للقوائم الجانبية وكروت الإعدادات (Ultra-Clean Monochrome Enterprise Sidebar & Cards)](#cap-074)
- [64. التقويم الهجري (أم القرى) المزدوج (Dual Hijri & Gregorian Calendar Engine)](#cap-089)
- [68. دستور وتوحيد التيبوجرافي المؤسسي وأحجام الخطوط (Enterprise Typography Hierarchy)](#cap-093)
- [69. نظام حفظ واسترجاع المسودات التلقائي عديم الحمل (Zero-Overhead Auto-Draft Persistence Engine)](#cap-094)
- [86. تحصين حقول الإدخال الرقمية والكميات ودعم الأرقام العربية (Numeric Input Hardening & Eastern Arabic Digit Support)](#cap-118)
- [87. القضاء التام على وميض ورعشة التبديل بين تابات المقاولات واستقرار الهيكل (Zero Tab Layout Flicker & Persistent Workspace Standard)](#cap-119)
- [89. دستور الضبط المتوازي للنصوص والمواصفات الهندسية الطويلة (Strict Multi-line Text Justification Standard)](#cap-121)
- [91. معمارية القوائم المنسدلة الموحدة والكومبوبوكس المركزي (Centralized Universal Combobox & CustomSelect Standard)](#cap-126)
- [93. دستور بيئات العمل التفاعلية ومنع وميض وتصفير العدادات (Workspace Keep-Alive & Anti-Flicker Architecture)](#cap-128)
- [94. دستور العرض القياسي الموحد 1280px وحظر تذبذب العرض وضغط الجداول (Universal 1280px Layout & Zero-Jumping Standard)](#cap-129)
- [95. دستور وثبات أبعاد النوافذ المنبثقة التلقائي (Universal Anti-Ballooning & Anti-Shrink Modal Architecture)](#cap-130)
- [98. منظومة إشعارات التوست المؤسسية ودرع اعتراض الـ Alerts الخام (Universal Toast Framework & Global Alert Shield)](#cap-133)
- [99. معيار أزرار التحديث التفاعلية الحية وتزامن البيانات (Interactive Live Refresh Standard)](#cap-134)
- [100. منظومة نوافذ التأكيد التفاعلية المؤسسية وتطهير المتصفح من confirm البدائية (Universal Promise-based systemConfirm & Zero Native Confirm Standard)](#cap-135)
- [101. معيار المحاذاة العمودية الصارمة لأزرار الإجراءات وشارات الجداول (Strict Column Alignment & Action Grid Slots Standard)](#cap-136)
- [111. اعتماد دستور البطاقات المقسمة القياسي للنوافذ وتعميمه على موديول المقاولات (Standard Sectional Card Modal Architecture)](#cap-146)
- [129. موديول الحسابات العامة والشجرة المالية وإدارة الضرائب والشيكات (StandardDialog Modals & Enterprise Architecture 100%)](#cap-154)
- [130. موديول المبيعات وعروض الأسعار وخطط التقسيط وسندات القبض (StandardDialog & Enterprise Modals 100%)](#cap-155)
- [131. موديول التصنيع والإنتاج ومراكز العمل وأوامر التفكيك (StandardDialog & CustomSelect 100%)](#cap-156)
- [162. معيار أمان القوائم المنسدلة وعزل سهم الدروب داون (Strict Dropdown Chevron & Safe-Padding Standard)](#cap-193)
- [163. دستور النوافذ المنبثقة الذهبي الموحد (The 10/10 Golden Modal Standard)](#cap-194)
- [166. ترقية أداء الملاحة والتنقل اللحظي بين التابات ومساحات العمل (Instant Navigation & Keep-Alive Zero-Re-render Architecture - 8 October 2026)](#cap-243)
- [115. معيار مساحات العمل المجمعة وتبسيط القوائم (Unified Workspaces & Sidebar Decluttering Standard)](#cap-290-1)
- [116. توحيد مساحات عمل المبيعات والتصنيع (Sales & Manufacturing Workspaces Consolidation)](#cap-290-3)

## السجل المنقول من الفهرس المركزي

الأرقام القديمة محفوظة كمرجع تاريخي وقد تتكرر؛ المعرّفات `cap-*` فريدة وثابتة. التكرار السابق لا يعني وجود ميزتين.

<a id="cap-008"></a>
<!-- migrated:cap-008:start -->
### قدرة: دستور منع التكرار الصارم في القوائم الجانبية ومساحات العمل (Zero Sidebar Duplication Invariant) — ✅ مفعّلة ومكتملة 100% (أكتوبر 2026)
- **محرك التطهير البنيوي التلقائي في الـ Shell (rontend/src/shared/layout/app-shell.tsx):**
  - استبعاد أي بند تنقل يظهر ضمن قائمة الاختصارات السريعة العلوية للنشاط (isiblePrimaryNavigationItems) تلقائياً من كافة المجموعات والتبويبات المنسدلة أسفله (deduplicatedSidebarGroups).
  - حظر التكرار البيني (Inter-Group Duplication) بحيث لا يظهر أي مسار أو رابط أكثر من مرة واحدة عبر كامل السايد بار.
  - إخفاء تلقائي للمجموعات الصفرية أو الفارغة بالكامل لمنع ترك رؤوس تبويبات مشوهة.
  - حوكمة التحديد اللحظي (ctiveSidebarGroupKey) لمنع إضاءة أو فتح مجموعات المبيعات أو المشاريع بشكل خاطئ عند الوقوف على اختصارات المحطات التشغيلية العلوية (مثل مبيعات الفان أو نقطة البيع أو المقايسة).
  - ضبط بنود الأنشطة والقطاعات (مبيعات الفان، المقاولات، التصنيع، الاستيراد، الخدمات) ليحتوي الجزء العلوي على المحطة التشغيلية السريعة الأساسية فقط بينما تحتوي التبويبات المنسدلة على البنود التكميلية دون أي تكرار.
- **الاختبارات الحاكمة:**
  - تغطية شاملة باختبارات الوحدة rontend/src/shared/layout/app-shell.spec.tsx بفحص خلو الـ DOM من أي تكرار للمفاتيح بنجاح 100%.


<!-- migrated:cap-008:end -->

<a id="cap-009"></a>
<!-- migrated:cap-009:start -->
### قدرة: دستور التابات والتمرير الأفقي الذكي بعجلة الماوس (Universal Horizontal Scroll Tabs Standard) — ✅ مفعّلة ومكتملة 100% (أكتوبر 2026)
- **القاعدة العامة التلقائية لكافة تابات وفلاتر المنظومة (`frontend/src/shared/utils/horizontal-scroll.ts`):**
  - التقاط حدث عجلة الماوس الرأسية (`WheelEvent`) تلقائياً عند تحويم المؤشر فوق أي شريط تابات أو تصنيفات أو شرائح فلاتر أفقية (`overflow-x: auto`).
  - تحويل حركة عجلة الماوس (`deltaY`) بسلاسة ولحظياً (0ms تأخير) إلى إزاحة أفقية (`scrollLeft`).
  - **التوافق التام مع بيئات RTL العربية:** تدوير العجلة لأسفل (Scroll Down) يتقدم للمزيد من العناصر يساراً، وتدوير العجلة لأعلى يعود لليمين نحو البداية.
  - **حظر حبس المؤشر (Zero Scroll-Trapping):** عند وصول شريط التابات لنهايته أو بدايته، يُسمح تلقائياً لسكرول الصفحة العمودي بالعمل بصورة طبيعية دون تجميد الصفحة.
  - **شريط تمرير ناعم ومؤسسي:** تطبيق كلاس `.horizontal-scroll-tabs` مع سكرول رفيع ناعم (`height: 5px`) بلون رمادي هادئ وأطراف مستديرة في `base.css` بدون التأثير على مساحة الصفحة.
  - **التفعيل العام:** دمج التهيئة المركزية `initUniversalHorizontalScroll()` في `frontend/src/main.tsx` لتغطي تلقائياً كافة شاشات المخزون، الأصناف، نقاط البيع، مساحات العمل، والإعدادات.
    - نمط الإيصال الإلكتروني الضريبي ETA (`taxComplianceMode`: اختياري ومعطل افتراضياً `disabled` لعدم إلزام صغار التجار والعطارين).
- **جودة الكود والحراس المعماريين:**
  - تغطية شاملة باختبارات الوحدة `template.spec.ts` و `payment-qr.spec.ts` بنجاح 100%.
  - اجتياز فحص حدود الطبقات البرمجية `qa:architecture` بنجاح تام (0 new violations).
  - اجتياز فحص الترجمة البرمجية الشامل `tsc -b` بنجاح (Exit code 0).


<!-- migrated:cap-009:end -->

<a id="cap-010"></a>
<!-- migrated:cap-010:start -->
### قدرة: منظومة الترجمة والتعريب والتحويل متعدد اللغات الآلي الذكي (Automated Universal Multi-Language Architecture & Instant Locale Generation Engine) — ✅ مفعّلة ومكتملة 100% (أكتوبر 2026)
- **سجل اللغات المركزي والمعياري وتخصيص الواجهة الفورية (`frontend/src/lib/languages.ts`):**
  - دعم التبديل اللحظي الكامل بين العربية (`ar` - RTL) والإنجليزية (`en` - LTR) كلغات واجهة مستخدم أساسية للمنظومة، مع حفظ قواميس اللغات التشغيلية الموسعة لشاشات المطابخ والعمالة المستقبلية.
  - دوال مساعدة معيارية لتحديد الاتجاه اللحظي (`isRtlLanguage`) وبيانات اللغة التعريفية (`getLanguageMeta`).
- **محرك الترجمة التلقائي الديناميكي المتقدم (`frontend/src/lib/auto-translator.ts`):**
  - قاموس تشغيلي موسع يضم أكثر من 3,020 مصطلحاً مؤسسياً معتمداً يغطي كافة شاشات وأزرار وجداول ومودالات المنظومة (`ui-dictionary.json`).
  - محرك التفكيك الذكي للمركبات اللغوية والبادئات (`COMPOUND_PREFIXES`): تفكيك وترجمة تركيبات (كود، اسم، رقم، تاريخ، سعر، تكلفة، قيمة، رصيد، إجمالي، صافي، نوع، حالة، سبب، تفاصيل، تقرير، سجل، قائمة، مركز، دليل).
  - معالجة حالات التحميل اللحظية والعمليات الجارية (`جارٍ / جاري` الحفظ، التحديث، الإرسال، التسجيل، المعالجة، التحميل، التسوية، الإنشاء، الحذف).
  - التعرف التلقائي على العملات والمبالغ المالية (`EGP`, `SAR`, `AED`, `USD`) والترقيم والأقواس والعلامات الترقيمية.
  - استثناء بيانات المستخدم الديناميكية وأسماء الأصناف العربية (`product-name`, `user-content`) للحفاظ على البيانات الأصلية دون تشويه.
- **معيار التيبوجرافي ونقاء الخطوط اللاتينية في الواجهة الإنجليزية:**
  - تطهير الواجهة من زغللة أو تشوه الخطوط اللاتينية من خلال اعتماد خط `Inter` العالمي الرصين كخط أساسي مع `Segoe UI` وتفعيل `-webkit-font-smoothing: antialiased` وحظر التسميك الوهمي (Faux-bolding) للأوزان الثقيلة.
- **ضبط تموضع الشعار والهيدر ثنائي الاتجاه:**
  - تموضع شعار Z المؤسسي في بيئة LTR أقصى اليسار يسبق اسم المنشأة ومحاذاة النصوص لليسار، وبقاؤه في بيئة RTL أقصى اليمين يسبق اسم المنشأة في اتجاه القراءة الطبيعي.
- **مبدل اللغات العالمي المؤسسي في الهيدر (`LanguageSwitcherMenu.tsx`):**
  - قائمة منسدلة عصرية وأنيقة ومدمجة بأيقونة الكرة الأرضية الرسمية (التزام صارم بسياسة 0 Emojis بدون أعلام كرتونية، مع استخدام شارات ISO الأنيقة).
  - تبديل فوري (0ms) للغة والاتجاه عبر المنظومة وتحديث `document.documentElement.lang` و `dir` ومزامنة `localStorage` وجلسة المستخدم في `useAuthStore`.
- **حماية الأداء وحجم الحزم (`PERFORMANCE_CONSTITUTION.md`):**
  - عزل القواميس في ملفات JSON خفيفة ونقية بدلاً من حزم الكتالوجات الضخمة الخام، مما يحافظ على سرعة الإقلاع الفائقة للمنظومة.


<!-- migrated:cap-010:end -->

<a id="cap-019"></a>
<!-- migrated:cap-019:start -->
### قدرة: دستور شاشات الموبايل المضغوطة وعزل نسخة الكمبيوتر وحظر أسهم الرجوع في الشاشات الرئيسية — ✅ مفعّلة ومحروسة (أكتوبر 2026)
- **حظر أسهم الرجوع في الشاشات الرئيسية:** الشريط العلوي الموحد `GlobalAppToolbar.tsx` يعتمد على محرك `isRootLandingRoute` لفحص صفحات الهبوط للقطاعات (`/`, `/dashboard`, `/maritime`, `/maritime-freight`, `/maritime/inquiries`, `/contracting`, `/contracting/projects`, `/pos`, `/van-sales`, `/inventory/van-sales`, `/manufacturing`, `/driver`, `/setup`, `/activate`) ويحجب سهم الرجوع تماماً عند التواجد فيها.
- **حارس تاريخ التصفح الفعلي:** لا يظهر زر الرجوع إلا إذا كان للمستخدم تاريخ تنقل داخل الجلسة (`window.history.length > 1 && window.history.state?.idx > 0`). الروابط المباشرة وإعادة تحميل الصفحة لا تُظهر زراً يخرج المستخدم أو يوجهه إلى لوحة تجزئة عامة.
- **عزل نسخة الكمبيوتر التام (Desktop Untouched):** كافة الاختصارات والتوزيعات الثنائية تطبق حصرياً على شاشات الموبايل (`<= 768px`). نسخة الكمبيوتر تحتفظ بكامل نصوصها وتوزيعها الواسع ذي الأعمدة الأربعة بلا أي اختزال.
- **الشبكة الثنائية لكروت المؤشرات والتبويبات:** تحويل كروت المؤشرات إلى شبكة متوازنة 2x2 (`.workspace-compact-kpi-grid`)، والتبويبات إلى شبكة ثنائية 2-column، مع زر تحديث مربع مدمج (`34px`, `flex-shrink: 0`) مانع للتآكل والقص (`Zero-Clipping`).
- **فئات المرافق الموحدة للنصوص المزدوجة:** `.desktop-only-inline` للكمبيوتر و `.mobile-only-inline` للموبايل في `mobile-layout.css`.
- **دستور النوافذ المنبثقة ونماذج المودال المدمجة:** حظر حشر أكثر من حقلين في سطر واحد على الموبايل في نماذج المودال (`CreateRfqModal`, `CreateInquiryModal`) وتحويل الشبكات الكثيفة إلى شبكة ثنائية متناسقة (`1fr 1fr`) مع حماية الترويسات من انكسار الأقواس واللغة الإنجليزية عبر `.desktop-only-inline`، مع الاحتفاظ الكامل بالتوزيع الواسع ذي الأعمدة المتعددة (3 و4 و6 أعمدة) والنصوص الكاملة على نسخة الكمبيوتر.
- **فلترة الفئات والأقاليم الملاحية المضغوطة (`CarrierSelectionGrid`):** زر الفئات الثلاثة مدمج في سطر واحد بنسبة 1/3 لكل فئة (`repeat(3, 1fr)`) على الموبايل بدلاً من 3 أسطر متراكمة، وشريط الأقاليم قابل للتمرير الأفقي بسلاسة (`nowrap; overflow-x: auto`) في سطر واحد بدلاً من التكدس في 5 أسطر، مع حماية حقل البحث من التداخل ومطابقة الكروت دون أي اقتطاع تعسفي.
- **دستور شاشات الإعدادات والسياسات على الموبايل (`MaritimeSettingsPage` & `MaritimePipelineSettingsTab`):** التبويبات الفرعية للإعدادات تندمج في شبكة ثنائية 2-column مع عناوين عربية رشيقة تمنع تدفق النصوص الإنجليزية خارج الأزرار، وتوزيع أزرار إجراءات الهيدر (فحص الأتمتة وحفظ الإعدادات) في شبكة ثنائية بكامل العرض لمنع تآكل زر الحفظ أو انقذافه خارج الشاشة، وحظر أسهم العدادات الافتراضية (Number Spinners) في بيئات RTL، وعزل كافة التسميات الإنجليزية بين قوسين تحت `.desktop-only-inline` لمنع انكسار الأقواس (BiDi wrap break)، وتثبيت مربعات الاختيار مع `flex-shrink: 0` و `flex: 1; min-width: 0` لكتلة النصوص لمنع تداخل الشيك بوكس مع أسطر الشرح.


<!-- migrated:cap-019:end -->

<a id="cap-065"></a>
<!-- migrated:cap-065:start -->
## 40. الهوية البصرية المؤسسية وتطهير الأيقونات الكرتونية (UI Enterprise Standardization & Zero Emoji Policy)
* **حالة الوحدة / المعيار:** 🟢 مكتمل 100% (تطهير شامل لكامل واجهات الـ Frontend بنسبة 0 إيموجي - Zero Emojis Across Entire System).
* **المسار المركزي للأيقونات المعتمدة:** `frontend/src/shared/components/icons/AppIcons.tsx` (يحتوي على 73 أيقونة بريميوم متوافقة وموثقة بالكامل 100% دون أي Missing Exports).
* **إحصائيات الإنجاز النهائي:**
  * **إجمالي عدد الإيموجيز الكرتونية المتبقية في كامل الواجهة الأمامية:** **0 إيموجي (صفر مطلق)**.
  * **إجمالي الملفات التي تم تطهيرها واعتمادها:** **أكثر من 100 ملف وشاشة ومكون**.
  * **توافق الاستيرادات والتصدير (Import/Export Integrity):** 100% نجاح، وتم توفير كافة الأيقونات الرسمية المطلوبة بما فيها `AwardIcon`, `TrendingUpIcon`, `TrendingDownIcon`, `ShieldAlertIcon`, `Maximize2Icon`, `Minimize2Icon`, وغيرها.
* **القواعد الإلزامية والدائمة (مرجع أساسي للمطورين والذكاء الاصطناعي):**
  1. **حظر الإيموجيز الكرتونية نهائياً وبشكل قاطع:** يمنع منعاً باتاً إضافة أو استخدام أي إيموجيز أو رموز كرتونية (مثل 📦, 🚚, 💰, ⚠️, ❌, ✅, ⭐, 🚀, 🔔, إلخ) في أي واجهة مستخدم أو مكون أو زر أو إشعار أو رسالة (سواء في الصفحات القديمة أو أي صفحات وميزات جديدة يتم إنشاؤها مستقبلاً).
  2. **الاستبدال الحصري بالأيقونات الرسمية:** عند الحاجة الوظيفية والملحة للأيقونة فقط، يتم استدعاؤها حصرياً كأيقونات SVG بريميوم موحدة من `@/shared/components/icons/AppIcons` (مثل `CheckIcon`, `XIcon`, `StarIcon`, `ClockIcon`, `PackageIcon`, `AlertTriangleIcon`, `BellIcon`, `LightbulbIcon`, `PrinterIcon`, `AwardIcon`, `TrendingUpIcon`, إلخ).
  3. **الاعتماد على النصوص والتصميم المؤسسي النظيف:** عند عدم وجود ضرورة وظيفية ملحة، يُكتفى بنصوص عربية صريحة وتصميم ERP مؤسسي راقٍ ومتناسق متوافق مع دستور النظام البصري لـ Z-Systems.
  4. **حظر إعادة الفحص:** جميع ملفات الواجهات في `frontend/src` أصبحت معتمدة ومطهرة تماماً بنسبة 100% ولا يجوز تكرار البحث فيها أو إضافة أي رموز غير قياسية إليها مستقبلاً.

---


<!-- migrated:cap-065:end -->

<a id="cap-066"></a>
<!-- migrated:cap-066:start -->
## 41. شاشات العرض الملحقة لنقاط البيع المتطابقة مع دستور النظام البصري (POS Auxiliary Screens: CFD, KDS & Digital Signage)
* **حالة الوحدة / الشاشات:** 🟢 مكتمل 100% ومطابق تماماً لدستور النظام البصري (Light Enterprise Theme).
* **مسارات الكود الأساسية:**
  * **شاشة العميل المتصلة بنقطة البيع (Customer Facing Display - CFD):** `frontend/src/features/pos/pages/CustomerFacingDisplayPage.tsx`, `frontend/src/styles/partials/pos-customer-display.css` (الرابط: `/pos/customer-display`)
  * **شاشة العروض الترويجية الرقمية بصالة العرض (Digital Signage):** `frontend/src/features/pos/pages/DigitalSignagePage.tsx` (الرابط: `/signage`)
  * **شاشة المطبخ التفاعلية (Kitchen Display System - KDS):** `frontend/src/features/pos/pages/KitchenDisplayPage.tsx` (الرابط: `/kds`)
* **التوافق البصري والوظيفي المعتمد:**
  1. **الأرضية والبطاقات (Enterprise Canvas & Cards):** أرضية النظام الفاتحة النقية (`#f8fafc` و `#f1f5f9`)، وبطاقات بيضاء ناصعة بريميوم (`#ffffff`)، وحدود ناعمة رقيقة (`1px solid #e2e8f0`)، وظلال مؤسسية هادئة ثلاثية الأبعاد.
  2. **الهوية الملكية الكحلية (`#170e5e`):** تطبيق اللون الكحلي الملكي للمنظومة على الأزرار الأساسية، شارات الـ LIVE، العناوين الحيوية، أيقونات الرأس، وأسعار العروض الترويجية وإجمالي الفواتير.
  3. **شاشة العميل التفاعلية (`/pos/customer-display`):** واجهة كشك متطورة (Smart Engagement Kiosk) تتضمن وضع انتظار ترحيبي فخم بشعار متدرج وعروض دوارة، كود QR تفاعلي للانضمام لبرنامج الولاء وتلقي الفاتورة عبر واتساب، شارات ثقة معتمدة (فاتورة إلكترونية ضريبية، ضمان واستبدال، سداد إلكتروني)، وشريط وسائل الدفع المقبولة (InstaPay، فيزا، ميزة، محافظ)، مع جدول أصناف مباشر وشريط إجمالي عملاق وشاشة احتفالية بنجاح السداد.
  4. **شاشة العروض الرقمية (`/signage`):** منصة ترويج بصالة العرض (Showroom Kiosk Layout) متطورة مع بطاقة عرض رئيسية غنية تتضمن معرض المنتج، شارات الضمان والجودة الأصلية، تسعير ضخم واضح، قائمة العروض المتجددة، بطاقات مزايا التسوق بالمعرض، وكود QR فوري للطلب من الهاتف، مع شريط إخباري متحرك ودرج إعدادات متناسق.
  5. **شاشة المطبخ (`/kds`):** لوحة عمليات مطبخ مؤسسية فاخرة (Executive KDS Command Center) مزودة بشريط مؤشرات أداء فوري (KPI Strip) لرصد الطلبات الواردة وقيد الطهي والجاهزة والمتأخرة، ووضع جاهزية المحطات الحي (Standby Live Monitors) عند عدم وجود طلبات، وتذاكر تفاعلية بخط علوي ملون حسب سرعة الإنجاز، ونظام جرس صوتي رقمي ثنائي النغمة.
  6. **صفر إيموجي (0 Emojis):** تطهير الشاشات 100% والاعتماد الحصري على أيقونات SVG الرسمية المعتمدة من `@/shared/components/icons/AppIcons`.
  7. **التبديل المستقل للغات شاشات العرض الملحقة (Isolated Multi-Language Screen Architecture):** تزويد كافة شاشات العرض الخارجية والمطابخ والعملاء والويتر والكشك ولوحة الاستلام (`KDS`, `CFD`, `Digital Signage`, `Waiter Station`, `Order Status Board`, `Self-Ordering Kiosk`) بزر تبديل لغات مستقل برأس الشاشة (`DisplayLanguageToggle`) وهوك متخصص (`useIsolatedDisplayLanguage`) يعزل تفضيل لغة الشاشة الخارجية في مفاتيح تخزين محلية خاصة بها مع عزل جلسة المتصفح (`zs_isolated_screen_lang`)، مما يتيح تشغيل شاشة العميل أو المطبخ باللغة الإنجليزية أو العربية دون التأثير نهائياً على لغة واجهة الكاشير الرئيسي أو النظام الإداري.

---


<!-- migrated:cap-066:end -->

<a id="cap-068"></a>
<!-- migrated:cap-068:start -->
## 43. مركز البوابات والخدمات الميدانية الموحد (Enterprise Portals & Field Services Launchpad)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Light Enterprise Theme).
* **روابط الوصول السريع:** `/hub` و `/portals` و `/apps` و `/launchpad`.
* **مسارات الكود الأساسية:**
  * **الفرونت إند:** `frontend/src/features/portals-hub/pages/PortalsHubPage.tsx`, `frontend/src/app/router/root-router.tsx`, `frontend/src/features/auth/pages/LoginPage.tsx`
* **الميزات والقدرات المفعلة:**
  1. **لوحة وصول مركزي موحدة (Single Entry Point / Launchpad):** دليل شامل يجمع كافة البوابات والتطبيقات المنفصلة في رابط واحد سهل الحفظ للموظفين والمناديب والطيارين دون الحاجة لحفظ الروابط المتفرقة.
  2. **تصنيف ذكي للخدمات (Smart Categories):** تقسيم الخدمات إلى 4 فئات رئيسية مع فلاتر تبويب سريعة:
     - بوابات الموظفين والخدمة الذاتية (بوابة الموظف الذاتية `/portal`، وبصمة الموبايل بالسيلفي والـ GPS `/punch`).
     - بوابات المناديب والمبيعات الميدانية (بوابة طياري التوصيل `/driver`، ومحطة فواتير سيارات التوزيع الفان كاشير `/van-sales`).
     - شاشات العمليات بصالة البيع والفرع (شاشة المطبخ KDS `/kds`، وشاشة العميل بنقطة البيع `/pos/customer-display`، وشاشة العروض الرقمية بالمعرض `/signage`، ومنيو الطاولة بالـ QR `/table/1`).
     - الإدارة والرقابة (رادار متابعة المالك المتنقل `/owner-companion`، وبوابة إدارة النظام المركزي `/login`).
  3. **محرك بحث فوري وتفاعلي (Live Instant Search):** فلترة فورية لكافة البطاقات بمجرد كتابة أي حرف أو كلمة مفتاحية (مثل: بصمة، طيار، رواتب، مطبخ، فان، كاشير، مالك).
  4. **ربط مباشر في شاشة الدخول الرئيسية (Login Integration):** زر وصول مباشر ومميز في صفحة تسجيل الدخول `/login` يرشد الموظفين والمناديب للدخول على بواباتهم دون الحاجة لحساب مستخدم إداري على الـ ERP.
  5. **تجاوب متكامل بين الشاشات المكتبية والجوال (Responsive Desktop Grid & Mobile-First Launchpad):**
     - **على الشاشات المكتبية (Desktop):** تطبيق معيار الـ 2-Column المتوازن من دستور النظام البصري (Z-Systems Visual Constitution) بعرض حاوية موحد مع الهيدر (1320px)، ترويسة أوامر فخمة ومحاذاة RTL دقيقة للنصوص، وشريط إجراءات سفلي متسع يمنع التفاف روابط المسارات الطويلة (مثل `/pos/customer-display`) نهائياً، مع عداد فوري لعدد البوابات في كل تبويب وزر مسح سريع للبحث.
     - **على شاشات الجوال (Mobile):** الحفاظ التام على التصميم المدمج بشبكة عمودين (2-col grid)، وعناوين مدمجة بسطرين، وشريط تبويبات مرن بسطر واحد مع تسميات مختصرة، وإخفاء مسار الرابط البرمجي لضمان أقصى راحة للمس بالإبهام وسرعة التصفح، مع الالتزام بصفر إيموجي والاعتماد الحصري على أيقونات `@/shared/components/icons/AppIcons`.

---


<!-- migrated:cap-068:end -->

<a id="cap-074"></a>
<!-- migrated:cap-074:start -->
## 49. التوحيد البصري المؤسسي الفاخر للقوائم الجانبية وكروت الإعدادات (Ultra-Clean Monochrome Enterprise Sidebar & Cards)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (Monochrome Enterprise & 0 Emojis & Light Enterprise Theme).
* **روابط الوصول السريع:** كافة شاشات المنظومة والقائمة الجانبية والإعدادات العامة `/settings/sales-inventory`.
* **مسارات الكود الأساسية:**
  * **الشل والقوائم:** `frontend/src/shared/layout/app-shell.tsx`, `frontend/src/styles/partials/layout.css`
  * **شاشة الإعدادات:** `frontend/src/features/settings/components/forms/tabs/SalesInventorySettingsTab.tsx`
* **الميزات والقدرات المفعلة:**
  1. **توحيد السايد بار المونوكروم الفاخر (Unified Monochrome Sidebar Navigation):** استبدال مصفوفة ألوان الباستيل وقوس قزح القديمة (`iconToneMap`) بنظام مونوكروم رمادي هادئ موحد لكافة أقسام وعناصر القائمة الجانبية (`#475569` مع خلفية ناعمة `#f8fafc` وإطار `#e2e8f0`)، مما ينقل مظهر النظام لمستوى المنصات العالمية الفاخرة (مثل Stripe و Linear).
  2. **التمييز البصري الذكي للقسم النشط (Royal Navy Brand Accent):** عند الوقوف في أي صفحة أو فتح أي مجموعة في السايد بار، تبرز الأيقونة تلقائياً باللون الكحلي الملكي الرسمي للنظام (`#170e5e`) مع خلفية مريحة للعين (`#eef2ff`)، ليظل التركيز واضحاً بدون أي بهرجة.
  3. **تطهير وتوحيد كروت الإعدادات (Zero-Noise Settings Cards):** توحيد كروت برنامج نقاط وولاء العملاء، وتنبيهات الصلاحية، والأصناف الراكدة، وماكينات نقاط البيع (POS Terminals) لتعتمد كلياً على `iconBadgeStyle` المونوكروم الموحد، وإلغاء خلفيات الباستيل والألوان المتضاربة، وتوحيد أزرار الاختيار السريع لتعتمد لون الكحلي الملكي الرسمي.
  4. **التطهير الشامل لأيقونات الذكاء الاصطناعي (AI Cliché Icon Eradication):** حذف واستبدال كافة أيقونات البريق (`SparklesIcon` / `IconSparkles`) وأيقونات الصواريخ (`RocketIcon`) من 21 شاشة ومكوناً في النظام (بما في ذلك الصيدلية، إدارة الحسابات، بوابات الدفع، وإعدادات الواتساب)، والاعتماد الحصري على نصوص واضحة وتصميم مؤسسي رصين.

---


<!-- migrated:cap-074:end -->

<a id="cap-089"></a>
<!-- migrated:cap-089:start -->
## 64. التقويم الهجري (أم القرى) المزدوج (Dual Hijri & Gregorian Calendar Engine)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Clean Enterprise SaaS).
* **معيار المقارنة الإقليمي:** متطلبات هيئة الزكاة والضريبة والجمارك السعودية (ZATCA) وتقويم أم القرى المعتمد في الخليج والشرق الأوسط.
* **روابط ومواقع الظهور:**
  * **الشريط العلوي للنظام (Global Header):** ويدجت التقويم المزدوج التفاعلي في الهيدر الرئيسي لكافة الشاشات.
  * **إعدادات الطباعة والفواتير:** خيار `printShowHijriDate` في تبويب إعدادات الطباعة.
  * **قوالب الفواتير والريسيت الحراري (POS & Tax Invoices):** إظهار التاريخ الهجري إلى جانب الميلادي في فواتير البيع والضريبة.
* **مسارات الكود الأساسية:**
  * **محرك التاريخ الهجري:** `frontend/src/lib/hijri.ts` (حساب فلكي دقيق وفق تقويم أم القرى الرسمي `ar-SA-u-ca-islamic-umalqura`، الشهور الهجرية العربية، أسماء الأيام، وتحويل الأرقام).
  * **المكون المرئي:** `frontend/src/shared/components/DualCalendarBadge.tsx`.
  * **التكامل في القوالب والشريط:** `frontend/src/shared/layout/GlobalAppToolbar.tsx`, `frontend/src/lib/pos-printing/template.ts`, `frontend/src/features/settings/components/forms/tabs/PrintingSettingsTab.tsx`.
* **الميزات والقدرات المفعلة:**
  1. **عرض متزامن لليوم والتاريخين (هجري وميلادي):** ويدجت أنيق يعرض التاريخين في سطر واحد مع نافذة تفاعلية منسدلة تحتوي على تفاصيل السنة المالية، أزرار نسخ التاريخ الهجري أو الميلادي أو كلاهما معاً.
  2. **خلو تام من الإيموجيز:** اعتماد حصري على أيقونات SVG القياسية وتصميم مؤسسي نظيف يتناسب مع هوية المنظومة.
  3. **الامتثال لمتطلبات الفوترة الخليجية:** طباعة التاريخ الهجري على إيصالات وفواتير الكاشير والضريبة لضمان التوافق التام مع متطلبات السوق السعودي والخليجي.

---


<!-- migrated:cap-089:end -->

<a id="cap-093"></a>
<!-- migrated:cap-093:start -->
## 68. دستور وتوحيد التيبوجرافي المؤسسي وأحجام الخطوط (Enterprise Typography Hierarchy)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Clean Enterprise SaaS).
* **مسارات الكود الأساسية:** `frontend/src/styles/partials/base.css`, `frontend/src/shared/components/page-header.tsx`, `d:\zn\GEMINI.md`.
* **الميزات والقدرات المفعلة:**
  1. **متغيرات CSS قياسية مركزية (Typography Tokens):** تعريف متغيرات ثابتة لأحجام الخطوط (`--font-page-title: 1.15rem`, `--font-section-title: 0.98rem`, `--font-body: 0.8125rem`, `--font-subtitle: 0.8125rem`, `--font-table-head: 0.78rem`, `--font-badge: 0.72rem`, `--font-micro: 0.6875rem`).
  2. **إعادة ضبط عناصر HTML الأساسية (Base HTML Scale Resets):** إلزام وسوم `h1`, `h2`, `h3`, `h4`, `p`, `small`, `th`, `td` بأوزان وأحجام منضبطة تمنع المتصفح من تكبير أي عنوان أو هيدر لجدول تلقائياً وتمنع التفاوت البصري بين الشاشات.
  3. **توثيق دستوري إلزامي:** تقييد السلم الهرمي في دستور النظام `GEMINI.md` كقاعدة إلزامية دائمة لكافة المطورين.

---


<!-- migrated:cap-093:end -->

<a id="cap-094"></a>
<!-- migrated:cap-094:start -->
## 69. نظام حفظ واسترجاع المسودات التلقائي عديم الحمل (Zero-Overhead Auto-Draft Persistence Engine)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Clean Enterprise SaaS).
* **معيار المقارنة الدولي:** Google Docs / Linear Autosave & Draft Protection Standard.
* **روابط وشاشات الوصول المشمولة:**
  1. إذن صرف المخزون الجديد (`/inventory/new-issue-order`).
  2. فاتورة / أمر المشتريات الجديدة (`/purchases/new`).
  3. أوامر البيع وحجز المخزون (`/sales/orders`).
  4. أوامر الشراء PO مع الموردين (`/purchases/orders`).
  5. عروض الأسعار للعملاء (`/sales/quotations`).
* **مسارات الكود الأساسية:**
  * **الخطاف العام (Universal Hook):** `frontend/src/shared/hooks/use-form-draft.ts`.
  * **مكون التنبيه المؤسسي (UI Banner):** `frontend/src/shared/components/DraftRestoredBanner.tsx`.
  * **صفحات التنفيذ:** `NewIssueOrderPage.tsx`, `useNewPurchaseOrderController.ts`, `SalesOrdersPage.tsx`, `PurchaseOrdersPage.tsx`, `QuotationsPage.tsx`.
* **الميزات والقدرات المفعلة:**
  1. **حماية المدخلات من الفقدان العرضي:** في حال قام المستخدم بإدخال عدة أصناف أو بيانات في إذن صرف أو فاتورة مشتريات أو أمر بيع، ثم انتقل بالخطأ إلى صفحة أخرى أو نقر على رابط في القائمة الجانبية أو أغلق المتصفح، تظل كافة البيانات المحررة والأصناف محفوظة في المتصفح محلياً دون فقدان أي بند.
  2. **صفر حمل على السيرفر وانعدام البطء (Zero CPU/Server Load):** يتم الحفظ داخل متصفح المستخدم (`localStorage`) عبر محرك تأخير ذكي (Debounce 400ms) مع مقارنة البصمة الحركية (`Snapshot Check`)، فلا يتم الحفظ إلا عند حدوث تغيير حقيقي، مع تفريغ فوري (`flushDraft`) قبل مغادرة الصفحة أو عند إغلاق التبويب (`beforeunload`).
  3. **تطهير وتفريغ تلقائي للمسودة:** يتم مسح المسودة تلقائياً وفورياً بمجرد تأكيد وحفظ العملية بنجاح أو عند قيام المستخدم بإلغاء المسودة أو تصفير النموذج لضمان نظافة التخزين وعدم بقاء مخلفات قديمة.
  4. **شريط استرجاع مؤسسي أنيق (DraftRestoredBanner):** إشعار بصري ناعم مطابق للدستور المؤسسي بدون إيموجيز يُنبه المستخدم بأنه تم استرجاع مدخلات المسودة السابقة تلقائياً مع زر مباشر لمسح المسودة والبدء من جديد بنقرة واحدة.

---


<!-- migrated:cap-094:end -->

<a id="cap-118"></a>
<!-- migrated:cap-118:start -->
## 86. تحصين حقول الإدخال الرقمية والكميات ودعم الأرقام العربية (Numeric Input Hardening & Eastern Arabic Digit Support)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Clean Enterprise SaaS).
* **المشكلات المعالجة:**
  1. **معالجة إعادة التهيئة عند كل ضربة مفتاح (Zero Re-render Overwrites):**
     - كان تمرير مصفوفة فارغة كقيمة افتراضية `existingItems = []` في بارامترات المكون يُنشئ مرجع مصفوفة جديد مع كل رندر، مما يدفع `useEffect` للعمل عند كل حرف يكتبه المستخدم وإعادة تعيين الحقل إلى القيمة الصفرية الأصلية وإلغاء ما كتبه.
     - تم تحصين المكون بمؤشر `hasInitializedRef` مع مرجع ثابت `EMPTY_ITEMS` لضمان تشغيل التهيئة مرة واحدة فقط عند فتح النافذة ومنع أي إعادة تعيين أثناء الكتابة.
  2. **دعم الأرقام العربية الشرقية (Eastern Arabic Numerals `٠-٩`):**
     - استبدال `type="number"` الذي يرفضه المتصفح عند الكتابة بلوحة مفاتيح عربية بـ `type="text"` مع `inputMode="decimal"` ودالة تطهير وتحويل تلقائي `cleanNumberInput` تحول الأرقام الشرقية والفارسية إلى أرقام قياسية وتدعم الفواصل العشرية.
  3. **تحسين تجربة إدخال الكميات الصفرية:**
     - عند فتح نافذة تعديل بند مستورد بكمية صفرية، تُترك الخانة فارغة مع `placeholder="0.00"` وتركيز تلقائي `autoFocus` وتحديد كامل النص `onFocus.select` ليتمكن المستخدم من كتابة الكمية فوراً دون الحاجة لمسح الصفر يدوياً.
* **الملفات المحدثة:**
  - `frontend/src/features/contracting/components/UniversalBoqItemModal.tsx` (تحصين التهيئة، cleanNumberInput، ترقية حقول الكمية والتسعير والهامش).

---


<!-- migrated:cap-118:end -->

<a id="cap-119"></a>
<!-- migrated:cap-119:start -->
## 87. القضاء التام على وميض ورعشة التبديل بين تابات المقاولات واستقرار الهيكل (Zero Tab Layout Flicker & Persistent Workspace Standard)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Clean Enterprise SaaS).
* **معيار المقارنة الدولي:** Persistent Layout Architecture & Instant In-Memory Route Transitions.
* **المشكلات المعالجة والتطويرات:**
  1. **القضاء على دورة الهدم وإعادة البناء (Eliminate Route Unmount & Shimmer Fallback):**
     - كان كل تبويب من تابات المقاولات الخمسة مسجلاً كمسار كسول مستقل (`createLazyRoute`) يغلف داخله نسخة جديدة من `ContractingLayout`. عند النقر على أي تبويب، كان المتصفح يهدم الهيكل بالكامل ويطلق شاشة الانتظار اللحظية (`RouteLoadingFallback` بارتفاع 60vh مع وميض رمادي `routeShimmer`) ثم يعيد تركيب الهيدر وبطاقات المؤشرات وشريط التابات من الصفر، مما يسبب "رزعة أو ريفريش خفيف" مزعج للعين.
     - تم توحيد بيئة المقاولات تحت مسار دائم ومستمر واحد `ContractingWorkspaceLazy` على مسارات `contracting` و `contracting/*`، بحيث يظل الهيكل العلوي (الهيدر، بطاقات الـ KPI الأربعة، شريط التابات، وشريط اختيار المشروع) ثابتاً في شجرة React بدون أي إلغاء تثبيت (Zero Unmount).
  2. **التبديل اللحظي لمحتوى التابات بالذاكرة (Instant In-Place Tab Switching):**
     - تم دمج الصفحات الفرعية الخمس للتابات (`ContractingProjectsPage`, `ContractingBoqPage`, `ContractingFinancialsPage`, `ContractingProcurementPage`, `ContractingFieldPage`) وتفعيل دالة التبديل الفوري `renderTabContent()` في جسم الصفحة اعتماداً على المسار الفرعي الفعلي للعنوان `currentSubPath`.
     - النقر على أي تبويب يقوم بتحديث الرابط وبدء رندر التبويب في أجزاء من الملي ثانية (0ms delay) بدون أي حركة أو وميض أو ريفريش في النصف العلوي للشاشة نهائياً.
  3. **فصل طلبات الشبكة الزائدة عن التنقل (Decouple Reload From Tab Navigation):**
     - في `ContractingContext.tsx`، كانت دالة `reloadProjects` تعتمد على معاملات المشروع `[selectedProjectId, projectParam]`، مما كان يدفعها لجلب قائمة المشاريع والمؤشرات من الباك إند عبر الشبكة وتعيين `loading = true` مع كل تنقل بين التابات.
     - تم فصل الدالة لتُحمّل المشاريع مرة واحدة فقط عند فتح الشاشة (`on mount`) أو عند طلب التحديث اليدوي الصريح، مما وفر استهلاك الشبكة ومنع أي اهتزاز في مؤشرات الأداء.
* **الملفات المحدثة:**
  - `frontend/src/features/contracting/routes.tsx` (توحيد المسارات تحت ContractingWorkspaceLazy الدائم).
  - `frontend/src/features/contracting/pages/ContractingLayout.tsx` (استيراد التابات والتبديل الموضعي renderTabContent وتطبيع المسارات).
  - `frontend/src/features/contracting/context/ContractingContext.tsx` (فصل reloadProjects ومنع إعادة الجلب الشبكي عند التبديل).

---


<!-- migrated:cap-119:end -->

<a id="cap-121"></a>
<!-- migrated:cap-121:start -->
## 89. دستور الضبط المتوازي للنصوص والمواصفات الهندسية الطويلة (Strict Multi-line Text Justification Standard)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Clean Enterprise SaaS).
* **معيار المقارنة الدولي:** Editorial Typography & Institutional Contract Formatting Standard (Rule 12).
* **القدرات التشغيلية والمشكلات المعالجة:**
  1. **تأسيس القاعدة رقم 12 في دستور المنظومة (`GEMINI.md`):**
     - إلزامية تطبيق الضبط المتوازي الكامل للأسطر (`text-align: justify; text-justify: inter-word; text-align-last: start;`) على كافة النصوص والفقرات متعددة السطور، وبيانات الأعمال والمواصفات الهندسية، وبنود العقود، ويوميات الموقع.
  2. **القضاء التام على التعرج والتفاوت في الحواف (Zero Ragged Edges):**
     - في بيئة العرض العربية (RTL)، كانت نهايات الأسطر اليسرى تنتهي بأطوال وفراغات متفاوتة وعشوائية تسبب تشتتاً بصرياً.
     - تم توحيد ضبط الأسطر لتملأ العرض المتاح بدقة متناهية وتشكل كتلة مستقيمة متوازية الحواف على الجانبين (Block Alignment) مع ارتفاع سطر مريح `line-height: 1.6` يمنح النصوص مظهراً وثائقياً مؤسسياً متزناً يشبه كراسات الشروط وعقود الفيديك (FIDIC).
  3. **تأسيس كلاسات الـ CSS المركزية:**
     - إضافة كلاسات قياسية موحدة في `frontend/src/styles/partials/base.css` (`.text-justify`, `.prose-justified`, `.spec-description`) قابلة لإعادة الاستخدام في سائر شاشات وموديلات المنظومة.
  4. **التطبيق الشامل على شاشات المقاولات:**
     - جدول المقايسة الفعلي لمشاريع المقاولات (`ContractingBoqTab.tsx`).
     - بنك البنود المرجعي العام (`ContractingMasterBoqPage.tsx`).
     - جدول بنود عروض أسعار العملاء (`ClientQuotationModal.tsx`).
     - تحليل ربحية وتكاليف البنود (`BoqProfitabilityModal.tsx`).
     - بيان الأعمال المنفذة وملاحظات الموقع في اليوميات الميدانية (`ContractingDailyLogsTab.tsx`).
* **الملفات المحدثة:**
  - `d:/zn/GEMINI.md` (إضافة القاعدة الرسمية رقم 12).
  - `frontend/src/styles/partials/base.css` (تعريف الكلاسات القياسية `.text-justify`, `.spec-description`).
  - `frontend/src/features/contracting/components/ContractingBoqTab.tsx` (تطبيق الضبط المتوازي على بيان الأعمال والمواصفات).
  - `frontend/src/features/contracting/pages/ContractingMasterBoqPage.tsx` (تطبيق الضبط على مواصفات بنك البنود).
  - `frontend/src/features/contracting/components/ClientQuotationModal.tsx` (تطبيق الضبط على جدول عروض الأسعار).
  - `frontend/src/features/contracting/components/BoqProfitabilityModal.tsx` (تطبيق الضبط على بطاقة الربحية).
  - `frontend/src/features/contracting/components/ContractingDailyLogsTab.tsx` (تطبيق الضبط على الأعمال المنفذة باليوميات).

---


<!-- migrated:cap-121:end -->

<a id="cap-126"></a>
<!-- migrated:cap-126:start -->
## 91. معمارية القوائم المنسدلة الموحدة والكومبوبوكس المركزي (Centralized Universal Combobox & CustomSelect Standard)
* **حالة المعيار العام:** 🟢 معتمد ومكتمل 100%
* **ملفات التنفيذ الأساسية:** `frontend/src/styles/partials/combobox-system.css`, `frontend/src/shared/ui/custom-select.tsx`

| الميزة والمعيار | الحالة | نسبة الإنجاز | ملفات التنفيذ | الشرح وملاحظات العمل |
| :--- | :---: | :---: | :--- | :--- |
| **المكون العام الموحد (CustomSelect)** | 🟢 | 100% | `custom-select.tsx` | مكون React شامل للقوائم المنسدلة والكومبوبوكس بديل قطعي للـ native select التقليدي. يدعم البحث اللحظي، تطبيع الحروف العربية والإنجليزية (`matchesArabic`)، التنقل بلوحة المفاتيح (الأسهم، Enter، Escape، Tab)، الشارات التوضيحية (`hint`)، والأيقونات. |
| **نظام التنسيق المركزي (combobox-system.css)** | 🟢 | 100% | `combobox-system.css` | مصدر الحقيقة الأوحد لمتغيرات وتنسيقات القوائم المنسدلة (`--combobox-*`)، وظلال القوائم العائمة (`box-shadow`)، وحسابات السكرول بار الانسيابي فائق النحافة (`slim-scrollbar: 5px`)، والتأثيرات الحركية، وعزل طبقات الـ Z-Index لمنع تداخل القوائم مع البطاقات المجاورة. |
| **حظر عناصر select التقليدية** | 🟢 | 100% | `GEMINI.md` (قاعدة 13) | فرض استخدام `CustomSelect` و `combobox-system.css` في كافة الشاشات والنوافذ المنبثقة وحظر عناصر HTML البدائية لمنع تشوه الواجهات وضمان المظهر المؤسسي البريميوم (Enterprise SaaS). |

---


<!-- migrated:cap-126:end -->

<a id="cap-128"></a>
<!-- migrated:cap-128:start -->
## 93. دستور بيئات العمل التفاعلية ومنع وميض وتصفير العدادات (Workspace Keep-Alive & Anti-Flicker Architecture)
* **حالة الوحدة العامة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري والمعماري (Zero-Flicker, Keep-Alive State & Instant Memory Cache).
* **مسارات الكود الأساسية:**
  - توجيه المسارات الموحد: `frontend/src/features/maritime-freight/routes.tsx`, `frontend/src/features/contracting/routes.tsx`
  - تخطيط بيئة العمل الحية بالذاكرة: `frontend/src/features/maritime-freight/pages/MaritimeLayout.tsx`, `frontend/src/features/contracting/pages/ContractingLayout.tsx`
  - كاش الذاكرة والـ Session Storage: `frontend/src/features/maritime-freight/context/MaritimeContext.tsx`
  - التوثيق والدستور: `GEMINI.md` (البند 15)، `AGENTS.md` (البند 5)
* **القدرات التشغيلية والمشكلات المعالجة:**
  1. **القضاء التام على وميض وتصفير أرقام وشارات التابات (Zero Badge Flicker):**
     - تم القضاء نهائياً على مشكلة إعادة تصفير العدادات (`Counts resetting to 0`) عند التنقل بين أقسام بيئة العمل (مثل استفسارات العملاء، طلبات التسعير RFQs، مقارنة عروض الخطوط، عروض الأسعار، أوامر التشغيل، وتتبع الحاويات).
  2. **معمارية المسار الموحد للموديول (Single Unified Route):**
     - منع تسجيل تابات الموديول كمسارات منفصلة تعيد هدم وبناء شجرة المكونات والـ Providers (`Unmount/Remount`)، والاعتماد حصرياً على مسار بيئة العمل الموحد (`workspace` و `workspace/*`).
  3. **تقنية التابات الحية بالذاكرة (Keep-Alive via CSS Display):**
     - الحفاظ على كائن كل صفحة حياً في شجرة الدوم وتبديل العرض عبر `style={{ display: isTabActive(tabId) ? 'block' : 'none' }}`، مما يوفر تنقلاً لحظياً وفورياً بزمن استجابة **0 مللي ثانية** مع الحفاظ على مدخلات النماذج غير المحفوظة وحالة التمرير.
  4. **كاش الذاكرة والتخزين اللحظي للعدادات (Memory & Session Hydration):**
     - بدء حالة الـ Context بقيم كاش الذاكرة والـ Session Storage (`zs_maritime_counts`) لتجنب ظهور الرقم صفر نهائياً حتى عند فتح الصفحة لأول مرة أو بعد التحديث (Reload).
  5. **التحديث الهادئ في الخلفية (Silent Background Revalidation):**
     - جلب العدادات في الخلفية وتحديثها بسلاسة دون تشويش على المستخدم أو إظهار شاشات انتظار وسيطة تقطع تدفق العمل.

---


<!-- migrated:cap-128:end -->

<a id="cap-129"></a>
<!-- migrated:cap-129:start -->
## 94. دستور العرض القياسي الموحد 1280px وحظر تذبذب العرض وضغط الجداول (Universal 1280px Layout & Zero-Jumping Standard)
* **حالة الوحدة العامة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري والمعماري (Universal 1280px Width, Zero Width-Jumping & Compressed Clean Cards).
* **مسارات الكود الأساسية:**
  - معيار الحاويات العام: `frontend/src/styles/partials/document-form-prototype.css` (`.document-prototype-column`)
  - تخطيط بيئات العمل: `frontend/src/features/contracting/pages/ContractingLayout.tsx`
  - التابات المحدثة والمضغوطة: `frontend/src/features/contracting/components/ContractingProjectsTab.tsx`, `ContractingBoqTab.tsx`, `ContractingFinancialsPage.tsx`, `ContractingProcurementPage.tsx`, `ContractingFieldPage.tsx`
  - التوثيق والدستور: `GEMINI.md` (البند 16)، `AGENTS.md` (البند 6)
* **القدرات التشغيلية والمشكلات المعالجة:**
  1. **تثبيت العرض القياسي الموحد (Universal 1280px Container):**
     - تم توحيد الحد الأقصى لعرض كافة الشاشات وبيئات العمل والتابات الداخلية في المنظومة ليكون دائماً **1280px** (`max-width: 1280px; width: min(100%, 1280px); margin: 0 auto;`).
  2. **القضاء النهائي على تذبذب وتغير عرض الصفحة عند التنقل بين التابات (Zero Width-Jumping):**
     - حل مشكلة تمدد الـ Grid الأب بسبب محتوى الجداول العريضة في بعض التابات، عبر تطبيق `grid-template-columns: minmax(0, 1fr);` مع `min-width: 0` لكافة الحاويات الفرعية والتابات، مما يمنع الجداول من دفع الحاوية الأب للتمدد ويحافظ على ثبات العرض بنسبة 100% عند التبديل بين التابات.
  3. **الضغط المؤسسي للجداول واحتواء البيانات داخل البطاقة (Zero Clipping Table Fit):**
     - ضغط واختصار عناوين أعمدة الجداول الكبرى (مثل سجل المشاريع) إلى مسميات موجزة وواضحة (مثل: `الكود`، `المشروع والموقع`، `العميل`، `المدير`، `التعاقد الأصلي`، `القيمة المعدلة`، `الدفعة المقدمة`، `الحالة`، `الصحة`، `الإجراءات`).
     - ضبط المسافات الأفقية للخلايا (`padding: 10px 8px`) وتحديد نسب توزيع الأعمدة عبر `<colgroup>` بدقة بالغة (إجمالي عرض ~1070px داخل بطاقة الـ 1280px)، واختصار أزرار الإجراءات السريعة إلى كبسولات مضغوطة أنيقة (`المقايسة`, `المستخلصات`, `تراخيص`) لضمان ظهور كافة البيانات وأزرار التحكم بالكامل داخل البطاقة مع انعدام أي اقتطاع (0px Clipping) أو حاجة للتمرير الأفقي غير المرغوب فيه.

---


<!-- migrated:cap-129:end -->

<a id="cap-130"></a>
<!-- migrated:cap-130:start -->
## 95. دستور وثبات أبعاد النوافذ المنبثقة التلقائي (Universal Anti-Ballooning & Anti-Shrink Modal Architecture)
* **حالة الوحدة العامة:** 🟢 مكتمل 100% ومدمج في البنية التحتية المركزية للمنظومة (Zero Layout Shift, Automatic Stable Sizing, Universal Anti-Ballooning & Anti-Shrinking Standard).
* **مسارات الكود الأساسية والبنية الجذرية:**
  - المكون الجذري الموحد: `frontend/src/shared/components/StandardDialog.tsx`
  - محرك غلاف النوافذ: `frontend/src/shared/components/dialog-shell.tsx`
  - التنسيقات المركزية الموحدة: `frontend/src/styles/partials/global-dialog-shell.css`
  - التوثيق الدستوري الإلزامي: `GEMINI.md` (البند 17)، `AGENTS.md` (البند 7)
* **القاعدة الهندسية المركزية (Universal Foundation Standard):**
  بدلاً من معالجة كل نافذة منبثقة يدوياً، تم نقل وتعميم القواعد الرياضية والهندسية لثبات الأبعاد إلى صلب المكون الجذري `StandardDialog` والتنسيق العام `global-dialog-shell.css` بحيث ترثها كافة بوب-أبات المنظومة تلقائياً:
  1. **الأبعاد المتزنة الافتراضية التلقائية (Default Pre-balanced Dimensions):**
     - تم ضبط القيمة الافتراضية لارتفاع أي بوب اب في النظام تلقائياً لتكون `minHeight = 'min(560px, 85vh)'` والعرض `min(840px, 95vw)` في الفريم الأول (Frame 0)، وممنوع نهائياً أن تفتح أي نافذة بحجم منخسف (100px) ثم تتضخم (Anti-Ballooning).
     - يمكن تجاوز هذه القيمة فقط للنوافذ التأكيدية الصغيرة المخصصة عبر `minHeight="auto"`.
  2. **تثبيت جسم النافذة ومساحة التنفس (`.standard-dialog-body`):**
     - فرض `flex: 1` و `minHeight: 280px` تلقائياً على جسم النافذة، مما يمنع انكماش النافذة لأسفل عند خلو البيانات أو قلة السطور (Anti-Shrinking).
  3. **دعم خاصية التحميل المركزية التلقائية (`loading` & `loadingText`):**
     - دعم خاصية `loading={boolean}` في المكون الأب `StandardDialog` مباشرة لعرض مؤشر تحميل مركزي متناسق مع تثبيت الأبعاد، دون حاجة المطور لكتابة سبينرات مكررة.
  4. **المعيار التلقائي لجداول النوافذ المنبثقة (Universal Modal Tables CSS):**
     - أي جدول يوضع داخل أي نافذة منبثقة يأخذ تلقائياً في الـ CSS العام:
       - تثبيت رأس الجدول `position: sticky; top: 0; z-index: 2; background: #f8fafc;`
       - حد أقصى للتمرير الداخلي في حاويات الجداول مع `overflow-y: auto`.
  5. **جاهزية واستقرار كافة نوافذ المقايسة والمقاولات (`/contracting/boq`):**
     - تطهير كافة نوافذ المقايسة: حصر الخامات MRP، تسعير البنود AutoPricing، عرض سعر العميل المالي الرسمي، تجميد خط الأساس Baseline Lock، حصر كميات الكاد Takeoffs، تجهيز الموقع Mobilization، تتبع المعدات، دليل الموردين، واستيراد الإكسيل بنسبة 100% ودون أدنى رعشة بصرية.

---


<!-- migrated:cap-130:end -->

<a id="cap-133"></a>
<!-- migrated:cap-133:start -->
## 98. منظومة إشعارات التوست المؤسسية ودرع اعتراض الـ Alerts الخام (Universal Toast Framework & Global Alert Shield)
* **حالة الوحدة العامة:** 🟢 مكتمل 100% ومدمج في جذر التطبيق المركزي (Zero Native Alerts, Thread-Safe, Global Browser Alert Interceptor & High-End Enterprise Toasts).
* **مسارات الكود الأساسية:**
  - محرك التوست والتنبيهات الموحد: `frontend/src/shared/components/system-alert.tsx`
  - التنسيقات المركزية: `frontend/src/styles/partials/global-dialog-shell.css`
  - مزود الجذر: `frontend/src/app/providers.tsx`
  - التوثيق الدستوري: `GEMINI.md` (البند 18)، `AGENTS.md` (البند 8).
* **المشكلة المعمارية المعالجة (The Native Browser Alert Anti-Pattern):**
  - ظهور نوافذ المتصفح الرمادية البدائية `localhost:5173 says` التي تجمد خيط الواجهة (UI Freezing) وتقطع عمل المستخدم وتكسر التناسق المؤسسي، مع وجود أكثر من 70 استدعاء لـ `alert()` متفرقة في شاشات المبيعات، الحسابات، الشحن، والمخازن.
* **الحلول والترقيات المنفذة:**
  1. **درع الاعتراض العام التلقائي (Global Alert Interceptor Shield):**
     - تم تفعيل معترض تلقائي في `SystemAlertProvider` يقوم باعتراض أي استدعاء قديم أو غير مقصود لدالة `window.alert(...)` في أي موديول في المنظومة بالكامل فورياً، وتحويله تلقائياً دون أي تجميد للشاشة إلى إشعار Toast أنيق.
     - فاحص ذكي للنصوص (Smart Heuristic Analyzer) يحدد تلقائياً نوع التوست (أحمر للخطأ عند وجود كلمات مثل "فشل/تعذر/خطأ"، أخضر للنجاح عند وجود كلمات مثل "تم/بنجاح/حفظ"، برتقالي للتحذير عند وجود "يرجى/تنبيه"، وكحلي للمعلومات العامة).
  2. **منظومة التوست الموحدة للمطورين (`toast` API):**
     - توفير واجهة برمجية فائقة البساطة وسريعة الاستدعاء:
       - `toast.success('رسالة النجاح', 'عنوان اختياري')`
       - `toast.error('رسالة الخطأ')`
       - `toast.warning('تنبيه للمستخدم')`
       - `toast.info('معلومة عامة')`
  3. **الهوية البصرية المتوافقة مع الدستور:**
     - ظهور التوست في أعلى منتصف الشاشة (`top: 24px`) بتصميم مؤسسي نظيف بخلفية بيضاء نقية وظلال ناعمة وإطار ملون هادئ وأيقونات SVG رسمية من `@/shared/components/icons/AppIcons`، واختفاء تلقائي بانسيابية بعد 3.5 إلى 5 ثوانٍ، مع زر إغلاق فوري (X).
  4. **تطهير شامل لملفات الشحن واللوجستيات:**
     - استبدال كافة استدعاءات `alert` في شاشات الملاحية (`MaritimeMatrixPage`, `MaritimeInquiriesPage`, `MaritimeQuotationsPage`, `MaritimeMasterDataTab`, `JobDetailsModal`, `PublicCarrierQuotePage`) بالـ `toast` الصريح بنسبة 100%.

---


<!-- migrated:cap-133:end -->

<a id="cap-134"></a>
<!-- migrated:cap-134:start -->
## 99. معيار أزرار التحديث التفاعلية الحية وتزامن البيانات (Interactive Live Refresh Standard)
* **حالة الوحدة العامة:** 🟢 مكتمل 100% ومفعل في بيئات العمل (Interactive Spin Animation, Multi-layer Data Invalidation & Toast Confirmation).
* **مسارات الكود الأساسية:**
  - موديول الشحن الملاحي: `MaritimeLayout.tsx`, `MaritimeContext.tsx`, `MaritimeMatrixPage.tsx`, `MaritimeInquiriesPage.tsx`, `MaritimeQuotationsPage.tsx`, `MaritimeRfqsPage.tsx`, `MaritimeJobsPage.tsx`, `MaritimeContainersPage.tsx`.
  - موديول المقاولات: `ContractingLayout.tsx`.
  - موديول المشتريات: `PurchaseOrdersPage.tsx`.
  - موديول المبيعات: `SalesOrdersPage.tsx`.
  - موديول الاستيراد والشحنات: `ShipmentsManager.tsx`.
* **المشكلة المعالجة (The Phantom Refresh Button Anti-Pattern):**
  - وجود زر "تحديث" في هيدر الصفحات بدون أي تفاعل بصري (لا يدور، ولا يتغير نصه، ولا يظهر أي إشعار توست)، مما يعطي انطباعاً زائفاً للمستخدم بأنه "معطل ولا يعمل".
  - الاكتفاء بتحديث عدادات الكروت العلوية في الخلفية دون إعادة جلب بيانات الجداول المعروضة في التبويب النشط.
* **الحلول والترقيات المنفذة:**
  1. **التغذية البصرية اللحظية (Immediate Visual Feedback):**
     - عند النقر على "تحديث"، تبدأ أيقونة `RefreshCwIcon` بالدوران الانسيابي فائق السرعة عبر CSS Animation (`animation: spin 0.7s linear infinite`).
     - تحول نص الزر مؤقتاً إلى `جارٍ التحديث...` مع تعطيل النقر المتكرر (`cursor: wait` و `disabled={isRefreshing}`).
  2. **إعادة جلب عميقة وشاملة (Deep Cascade Revalidation):**
     - إدخال مفتاح التحديث اللحظي (`refreshKey`) في سياق العمل (`MaritimeContext`)؛ فور انتهاء التحديث يتم رفع قيمة المفتاح مما يطلق تلقائياً طلبات إعادة الجلب لكافة جداول التبويبات النشطة (عروض الأسعار، طلبات التسعير، أوامر التشغيل، الحاويات).
  3. **إشعار التأكيد السريع بالتوست (Success Toast Confirmation):**
     - بمجرد اكتمال الجلب، تظهر رسالة توست خضراء راقية (`toast.success('تم تحديث البيانات والمؤشرات بنجاح')`) تؤكد للمستخدم اكتمال التحديث وتختفي بعد ثانيتين ونصف.

---


<!-- migrated:cap-134:end -->

<a id="cap-135"></a>
<!-- migrated:cap-135:start -->
## 100. منظومة نوافذ التأكيد التفاعلية المؤسسية وتطهير المتصفح من confirm البدائية (Universal Promise-based systemConfirm & Zero Native Confirm Standard)
* **حالة الوحدة العامة:** 🟢 مكتمل 100% ومدمج في جذر التطبيق المركزي (Promise-based Async Confirmation Modal, Thread-Safe, RTL, 0 Emojis & High-End Royal Navy Z-Systems Identity).
* **مسارات الكود الأساسية:**
  - محرك النوافذ والتأكيدات المركزي: `frontend/src/shared/components/system-alert.tsx`
  - شاشة عروض أسعار الشحن: `frontend/src/features/maritime-freight/pages/MaritimeQuotationsPage.tsx`
  - نافذة تفاصيل أمر التشغيل الملاحي وإذن التسليم: `frontend/src/features/maritime-freight/components/JobDetailsModal.tsx`
  - تبويب الدليل القياسي للشحن وحذف الشركاء: `frontend/src/features/maritime-freight/components/MaritimeMasterDataTab.tsx`
  - التوثيق الدستوري: `GEMINI.md` (البند 18)، `AGENTS.md` (البند 8).
* **المشكلة المعمارية المعالجة (The Native confirm() Anti-Pattern):**
  - عند قيام المستخدم بالنقر على زر "تحويل لأمر تشغيل" أو "اعتماد إذن التسليم الملاحي D/O" أو "حذف شريك ملاحي"، كان يظهر مربع حوار المتصفح الرمادي البدائي `localhost:5173 says: هل ترغب في تعميد عرض السعر... [OK] [Cancel]`.
  - هذا السلوك يكسر التجربة المؤسسية للـ Enterprise SaaS ويتعارض مع روح وهوية المنظومة المعتمدة.
* **الحلول والترقيات المنفذة:**
  1. **محرك التأكيد غير المتزامن المعتمد على الـ Promise (`systemConfirm` API):**
     - تم بناء وتصدير دالة `systemConfirm(options: ConfirmOptions | string): Promise<boolean>` من `@/shared/components/system-alert`.
     - الدالة تقبل إما نصاً بسيطاً أو كائناً يحتوي على:
       - `title`: عنوان النافذة التوضيحي (مثال: 'تعميد عرض السعر وأمر التشغيل').
       - `message`: نص رسالة التأكيد الواضحة والمحاذاة بدقة.
       - `confirmText`: نص زر الإجراء الأساسي (مثال: 'تأكيد التحويل وأمر التشغيل').
       - `cancelText`: نص زر التراجع (مثال: 'تراجع').
       - `variant`: النمط البصري (`primary` الملكي الكحلي `#170e5e` أو `danger` القرمزي `#dc2626`).
     - ترجع الدالة `Promise<boolean>` يتم حله فور نقر المستخدم على "تأكيد" (`true`) أو "إلغاء" (`false`) دون تجميد المتصفح.
  2. **الهوية البصرية المؤسسية الفاخرة (Executive Z-Systems Modal Standard):**
     - النافذة تعتمد حصرياً على `DialogShell` النظيف بخلفية بيضاء نقية وإطار ناعم وظلال مدروسة بعناية (`width="min(520px, 94vw)"`).
     - **حاوية الأيقونة التنفيذية (Executive Icon Container):** إطار مربع مستدير الحواف (`56x56px` مع `borderRadius: 16px`) بتدرج لوني ناعم وظلال خفيفة وإطار مزدوج، وأيقونات رسمية موحدة من `@/shared/components/icons/AppIcons` (0 Emojis).
     - **كبسولة الكود المرجعي (Monospace Pill Badge):** إبراز رقم العرض أو أمر التشغيل أو كود الشريك تلقائياً في شارة كود مستقلة بلون كحلي بارز (`fontFamily: monospace`) لتمييز الكود فورياً.
     - **بطاقة الأثر التشغيلي (Operational Impact Sub-card):** صندوق معلومات خفيف ومؤسسي (`#f8fafc`) يوضح للمستخدم بشكل نقاط واضحة النتائج المترتبة على قراره (مثل: فتح ملف شحنة رسمي، تحويل حالة العرض إلى معتمد، بدء مراحل تتبع DCSA).
     - **توازن وفخامة أزرار التحكم:** زر التراجع الثانوي بحدود هادئة (`#cbd5e1` بارتفاع `42px`)، وزر التأكيد الأساسي الكحلي الملكي (`#170e5e`) بظل ناعم ثلاثي الأبعاد يعطي وقاراً وهيبة للمنظومة.
  3. **تطهير شامل لملفات الشحن الملاحي:**
     - استبدال كافة استدعاءات `confirm(...)` و `window.confirm(...)` في `MaritimeQuotationsPage.tsx`, `JobDetailsModal.tsx`, و `MaritimeMasterDataTab.tsx` بمحرك `await systemConfirm(...)` المطور.
  4. **درع الحماية الشامل واعتراض الـ confirm البدائي (Dual Global Persistence & Zero-Native Shield):**
     - ربط محرك `systemConfirm` بكائن `window.__ZS_GLOBAL_CONFIRM__` لضمان صموده أمام أي إعادة تحميل لحظي (Vite HMR) أثناء التطوير دون أن يتصفر إلى `null`.
     - استئصال كود الـ Fallback الذي كان يستدعي `window.confirm` البدائية نهائياً.
     - اعتراض استدعاءات `window.confirm(...)` على مستوى كائن المتصفح العالمي ومنع ظهور المربع الرمادي الخام للمتصفح تحت أي ظرف، وتحويله تلقائياً للنافذة المؤسسية أو التوست الفوري.
  5. **إزالة زر استعادة الدليل الافتراضي الخطير (Dangerous Reset Button Elimination):**
     - تم حذف زر "استعادة الدليل القياسي" من الشريط العلوي لشاشة الخطوط والوكلاء نهائياً لمنع أي نقرات عشوائية تعيد توليد الخطوط الافتراضية فوق التعديلات المخصصة للمنشأة، حيث يتم توليد الدليل الافتراضي تلقائياً عند أول تشغيل للمنشأة في الباك إند فقط.

---


<!-- migrated:cap-135:end -->

<a id="cap-136"></a>
<!-- migrated:cap-136:start -->
## 101. معيار المحاذاة العمودية الصارمة لأزرار الإجراءات وشارات الجداول (Strict Column Alignment & Action Grid Slots Standard)
* **حالة الوحدة العامة:** 🟢 مكتمل 100% ومفعل في شاشات المنظومة (Fixed Table Layout, Colgroup Geometry, 3-Column Action Grid & Center-aligned Badges).
* **مسارات الكود الأساسية:**
  - جدول عروض أسعار الشحن: `frontend/src/features/maritime-freight/components/MaritimeQuotationsTab.tsx`
* **المشكلة البصرية المعالجة (The Floating Action Button Anti-Pattern):**
  - عند اختلاف حالات السجلات (مثل تحول عرض سعر إلى أمر تشغيل)، كانت الأزرار غير المتاحة تختفي دون حجز مساحتها، مما يتسبب مع `justify-content: center` في طفو زر "واتساب" المتبقي في منتصف الخلية، وتذبذب مواقع الأزرار بين السطور وعدم محاذاتها رأسياً تحت بعضها، مما يكسر الاتساق البصري للجدول.
* **الحلول والترقيات المنفذة:**
  1. **هندسة الجدول الثابت وتوزيع الأعمدة (`tableLayout: fixed` & `<colgroup>`):**
     - فرض أبعاد صارمة لكل عمود في الجدول (`الحالة`: 130px، `الإجراءات`: 275px) مع محاذاة موحدة للرؤوس والخلايا.
  2. **نظام خانات الإجراءات الشبكي الثابت (3-Column Action Grid Slots):**
     - تحويل حاوية الأزرار إلى شبكة منضبطة بأعمدة ثابتة: `gridTemplateColumns: '115px 64px 64px'` مع فجوة متناسقة `6px`.
     - **الخانة 1 (115px):** مخصصة دائماً للإجراء التشغيلي الرئيسي (زر "تحويل لأمر تشغيل" الكحلي في المسودات، أو زر "عرض أمر التشغيل" البنفسجي عند التعميد لنقل المستخدم فوراً لملف الشحنة عبر `navigate`).
     - **الخانة 2 (64px):** مخصصة دائماً لزر "واتساب" الأخضر في نفس الموضع الأفقي بالضبط لكل السطور.
     - **الخانة 3 (64px):** مخصصة لزر "اعتماد" في المسودات، مع حجز نفس العرض فارغاً (Placeholder) في العروض المعتمدة لمنع أي زحزحة للأزرار المجاورة.
  3. **محاذاة شارات الحالة في المنتصف تماماً:**
     - توسيط شارات الحالة ("مسودة"، "تحول لأمر تشغيل"، "مرسل للعميل") رأسياً وأفقياً تحت عنوان العمود دون أي انحراف جانبي.
  4. **السنترة الأفقية والرأسية الشاملة لكافة أعمدة الجدول (Full Horizontal & Vertical Centering):**
      - ضبط محاذاة كافة رؤوس الأعمدة (`th`) وخلايا البيانات (`td`) لتكون في المنتصف تماماً أفقياً ورأسياً (`textAlign: 'center'`, `verticalAlign: 'middle'`).
      - شمل ذلك: كود ورقم العرض، اسم العميل وهاتفه، التكلفة الأساسية، الهامش الربحي (مع تطهير الكسور الزائدة ليظهر `100%` بدلاً من `100.0000%`)، السعر النهائي، الحالة، والإجراءات.

---


<!-- migrated:cap-136:end -->

<a id="cap-146"></a>
<!-- migrated:cap-146:start -->
## 111. اعتماد دستور البطاقات المقسمة القياسي للنوافذ وتعميمه على موديول المقاولات (Standard Sectional Card Modal Architecture)
* **حالة الوحدة العامة:** 🟢 مكتمل 100% ومعتمد كمرجع تصميمي ذهبي (Golden Reference) رسمي لكافة نوافذ المنظومة.
* **الملفات المحدثة:**
  - `frontend/src/shared/components/StandardModalExample.tsx`: النموذج المرجعي القياسي العام (Golden Reference) للنوافذ المنبثقة في المنظومة.
  - `frontend/src/features/contracting/components/UniversalBoqItemModal.tsx`: نافذة بنود المقايسة وبنك البنود المرجعي.
  - `frontend/src/features/contracting/components/CreateProjectModal.tsx`: نافذة تأسيس مشروع وعقد مقاولة جديد.
  - `frontend/src/features/contracting/components/CreateIpcInvoiceModal.tsx`: نافذة إعداد مستخلص جاري للأعمال (IPC).
  - `frontend/src/features/contracting/components/CreateSubcontractModal.tsx`: نافذة إسناد وتوثيق عقود مقاولي الباطن.
  - `frontend/src/features/contracting/components/CreateMaterialRequisitionModal.tsx`: نافذة إذن صرف وتخصيص المواد والخامات.
  - `frontend/src/features/contracting/components/CreateDailyLogModal.tsx`: نافذة تقارير الموقع ويوميات التنفيذ الميدانية.
  - `frontend/src/features/contracting/components/CreateChangeOrderModal.tsx`: نافذة إصدار أوامر التغيير والملاحق التعاقدية.
  - `frontend/src/features/contracting/components/CreateRfiModal.tsx`: نافذة طلبات الاستفسار الهندسي الميداني (RFI).
  - `frontend/src/features/contracting/components/CreateScheduleTaskModal.tsx`: نافذة إضافة مهمة بالجدول الزمني ومراحل التنفيذ.
* **المعايير والترقيات الهندسية المنفذة:**
  1. **دستور البطاقات المقسمة المنطقية (Sectional Card Architecture):**
     - تنظيم كافة الحقول والمدخلات في بطاقات عمل مستقلة ومرقمة تسلسلياً (`1. ...`, `2. ...`, `3. ...`) تفصل كل مجموعة وظيفية عن الأخرى وتمنع التشتت البصري.
     - كل بطاقة تبدأ بشريط ترويسة يحتوي على أيقونة SVG بريميوم من `@/shared/components/icons/AppIcons` مع عنوان عريض باللون الكحلي الملكي (`#170e5e`، وزن 700، حجم `0.84rem`).
     - خلفية البطاقات محايدة ونظيفة ومريحة للعين (`background: #f8fafc`، حدود خفيفة `1px solid #e2e8f0`، وحواف دائرية `8px`)، مع إبقاء الألوان الوظيفية الخاصة (مثل الأخضر المالي) فقط للشاشات التي تتطلب إبرازاً حسابياً مخصصاً واستبعادها من المرجع العام لتظل كروت إدخال قياسية.
  2. **معيار الحقول المدمجة فائق الانسيابية (Compact Enterprise Fields):**
     - ضبط ارتفاع الحقول والمدخلات على `33px`، حشو داخلي `0 10px`، حجم خط `0.8125rem`، وعنوان الحقل `0.74rem` بوزن `600` ولون `#334155`.
     - حقول التكست أريا بارتفاع مدمج مرن (`minHeight: 48px` إلى `52px`) مع دعم الاتجاه التلقائي `dir="auto"`.
  3. **تطهير نوافذ المقاولات من قوائم الـ select التقليدية:**
     - استبدال عناصر الـ HTML `<select>` في نافذة المهام والجدول الزمني `CreateScheduleTaskModal` بنظام الكومبوبوكس القياسي الموحد `CustomSelect`.
  4. **عزل التذييل وضمان تناسق الأزرار (StandardDialogFooter Integration):**
     - توحيد تمرير أزرار الحفظ والإلغاء عبر خاصية `footerActions` بمكون `StandardDialog` لضمان ثبات التذييل ومنع أي تكرار أو ازدواجية في الحشو والحدود السفلية.

---


<!-- migrated:cap-146:end -->

<a id="cap-154"></a>
<!-- migrated:cap-154:start -->
## 129. موديول الحسابات العامة والشجرة المالية وإدارة الضرائب والشيكات (StandardDialog Modals & Enterprise Architecture 100%)
* **حالة الموديول العامة:** 🟢 مكتمل 100% (Enterprise Production Ready - 0 Native Alerts & 0 Traditional Selects & 0 Emojis)
* **المسار في الكود:** `frontend/src/features/accounting`
* **وصف الترقية والتطهير الشامل:**
  تمت مراجعة وترقية كافة النوافذ المنبثقة (Modals & Dialogs) في موديول الحسابات العامة وشجرة الحسابات ومراكز التكلفة وإدارة الشيكات (PDC) والأصول الثابتة وضريبة الخصم والإضافة والسنوات المالية بالكامل لتتوافق بنسبة 100% مع معايير الدستور البصري والمعماري:
  1. **التحويل القياسي إلى `StandardDialog` و `StandardDialogFooter`:**
     - استبدال كافة هياكل الـ `DialogShell` أو الـ Popups المنفردة بمكون `StandardDialog` البريميوم الموحد مع الترويسة القياسية وتدرج العناوين الكحلية والوصف التوضيحي.
     - اعتماد `StandardDialogFooter` مع الأزرار المؤسسية (الزر الأساسي الكحلي الملكي `#170e5e` وزر الإلغاء الرمادي).
  2. **الهندسة البصرية بالبطاقات الرمادية المؤسسية (`#f8fafc`):**
     - إعادة هيكلة وتوزيع الحقول داخل بطاقات رمادية محددة بحدود ناعمة (`border: 1px solid #e2e8f0`) مع عناوين فرعية كحلية وشبكات إدخال متوازنة هندسياً تمنع التكدس البصري.
  3. **الاستبدال الحصري لـ `<select>` بمكون `CustomSelect` القياسي:**
     - استبدال جميع القوائم المنسدلة التقليدية بـ `CustomSelect` مع دعم البحث اللحظي والتطبيع التلقائي للحروف العربية والإنجليزية وخيارات التلميح والشارات.
  4. **سياسة 0 Emojis و 0 Native Alerts التامة:**
     - إزالة أي إيموجيز نهائياً واستبدالها بأيقونات SVG البريميوم الرسمية من `@/shared/components/icons/AppIcons`.
     - اعتماد نظام التنبيهات المؤسسي Toast و ActionConfirmDialog بالكامل.
* **قائمة النوافذ والشاشات التي تم تطهيرها وترقيتها (18 نافذة منبثقة):**
  1. `ManualJournalEntryDialog.tsx`: نافذة قيود اليومية اليدوية (3 بطاقات رمادية منظمة + CustomSelect لكافة الحسابات ومراكز التكلفة).
  2. `PdcChequeActionModal.tsx`: معالج إجراءات الشيكات البنكية (إيداع، تحصيل، صرف، ارتداد، تظهير) مع بطاقة بيانات الشيك وبطاقة الارتداد واستبدال سبب الارتداد بـ CustomSelect.
  3. `PdcChequeCreateModal.tsx`: إنشاء وتحرير الشيكات وأوراق القبض والدفع ببطاقتين متناسقتين و CustomSelect للعملات.
  4. `PdcChequeVoucherModal.tsx`: سند استلام/تسليم شيك بنكي مع خيارات الطباعة الرسمية في الـ Footer.
  5. `BankFeeAdjustmentModal.tsx`: تسوية العمولات والمصروفات البنكية الفورية مع CustomSelect لحساب المصروفات.
  6. `CreateBankStatementModal.tsx`: رفع ومعالجة كشوف الحساب البنكية مع الإحصائيات الفورية.
  7. `CostCenterFormModal.tsx`: إضافة وتعديل مراكز التكلفة ببطاقتين و CustomSelect للأبعاد والمراكز الأب.
  8. `CostCenterReportModal.tsx`: كشف حركات ومطابقة مركز التكلفة مع بطاقات الإجماليات والفلاتر القياسية.
  9. `CreateFiscalYearModal.tsx`: إنشاء سنة مالية جديدة ببطاقتين منفصلتين للفترة والبيانات الأساسية.
  10. `FiscalYearCloseWizardModal.tsx`: معالج إقفال السنة المالية الذكي عبر 3 خطوات متدرجة.
  11. `ReopenFiscalYearModal.tsx`: إعادة فتح السنة المالية مع بطاقة التنبيه الرقابي والمبرر الإداري.
  12. `AddFixedAssetModal.tsx`: إضافة أصل ثابت ببطاقتين و CustomSelect للتصنيف وطريقة الإهلاك التناقصي/المستقيم.
  13. `DepreciateModals.tsx`: نافذة إهلاك الأصل المنفرد والإهلاك الشامل لكافة الأصول النشطة.
  14. `CreateWhtModal.tsx`: تسجيل معاملة خصم وتحصيل (نموذج 41 ضرائب) مع CustomSelect وبطاقة الحسبة الضريبية التفاعلية.
  15. `ExtractWhtModal.tsx`: استيراد آلي لضرائب الخصم من فواتير المشتريات مع CustomSelect للنسبة والنوع.
  16. `PrintWhtModal.tsx`: إقرار وتصدير نموذج 41 ضرائب مع أزرار التحكم في StandardDialogFooter.
  17. `AccountingAccountForm.tsx`: نموذج إضافة وتعديل حسابات الدليل المحاسبي (شجرة الحسابات) ببطاقتين و CustomSelect للنوع والرصيد الطبيعي مربوط بـ Controller.
  18. `AccountingOpeningBalancesSection.tsx`: نافذة تأكيد ترحيل الأرصدة الافتتاحية للمنشأة بـ StandardDialog وتنبيه رقابي مالي محكم.
* **فحص الجودة والسلامة البرمجية:**
  - فحص `npx tsc --noEmit` للفرونت إند: **Code 0 (Zero Errors)**.
  - فحص `npx tsc --noEmit` للباك إند: **Code 0 (Zero Errors)**.

---


<!-- migrated:cap-154:end -->

<a id="cap-155"></a>
<!-- migrated:cap-155:start -->
## 130. موديول المبيعات وعروض الأسعار وخطط التقسيط وسندات القبض (StandardDialog & Enterprise Modals 100%)
* **حالة الموديول العامة:** 🟢 مكتمل 100% (Enterprise Production Ready - 0 Native Alerts & 0 Traditional Selects & 0 Emojis)
* **المسار في الكود:** `frontend/src/features/sales`
* **وصف الترقية والتطهير الشامل:**
  تمت مراجعة وترقية كافة النوافذ المنبثقة (Modals & Dialogs) في موديول المبيعات وأوامر البيع والتقسيط وسندات القبض وتعديل الفواتير وعروض الأسعار بالكامل لتتوافق بنسبة 100% مع معايير الدستور البصري والمعماري:
  1. **القضاء التام على هياكل `DialogShell` القديمة:**
     - استبدال كافة استدعاءات `DialogShell` (0 DialogShell متبقية في موديول المبيعات) بمكون `StandardDialog` البريميوم الموحد مع الترويسة القياسية والشارات وتدرج العناوين الكحلية.
     - ربط التذييل المعياري الموحد `StandardDialogFooter` مع تثبيت أزرار الحفظ والإلغاء وتفادي تآكل الأطراف.
  2. **الهندسة البصرية بالبطاقات الرمادية المؤسسية (`#f8fafc`):**
     - إعادة هيكلة وتوزيع الحقول داخل بطاقات رمادية محددة بحدود ناعمة (`border: 1px solid #e2e8f0`) مع عناوين فرعية كحلية وأيقونات رسمية موحدة.
  3. **الاستبدال الحصري لـ `<select>` بمكون `CustomSelect` القياسي:**
     - استبدال القوائم المنسدلة التقليدية (قنوات الدفع، اختيار العملاء، طرق سداد الأقساط) بمكون `CustomSelect` مع دعم البحث اللحظي والتطبيع التلقائي وشارات التوضيح.
  4. **سياسة 0 Emojis و 0 Native Alerts التامة:**
     - إزالة أي استدعاءات لـ `window.alert` و `window.confirm` واستبدالها حصرياً بـ `await systemConfirm` ومنظومة التنبيهات المؤسسية `toast.success` و `toast.error`.
* **قائمة النوافذ والشاشات التي تم تطهيرها وترقيتها (7 نوافذ منبثقة رئيسية):**
  1. `CreateSalesOrderModal.tsx`: إنشاء أمر بيع جديد (StandardDialog + إزالة alert واستبدالها بـ toast.error).
  2. `SalesOrderDetailsModal.tsx`: تفاصيل أمر البيع وتوفر المخزون (StandardDialog + استبدال confirm و alert المباشرة بـ systemConfirm و toast عند توليد MTO).
  3. `CreateInstallmentPlanModal.tsx`: إنشاء خطة تقسيط للمبيعات ببطاقتين رماديتين منظمتين + CustomSelect للعميل وتذييل StandardDialogFooter.
  4. `InstallmentModalsManager.tsx`: إدارة 3 نوافذ منبثقة للأقساط (تحصيل القسط بـ CustomSelect لطرق الدفع، إيصال الاستلام وسند القبض، وجدول أقساط العقد التفصيلي).
  5. `SaleEditDialog.tsx`: تعديل الفاتورة والتدقيق الرقابي بـ StandardDialog + CustomSelect لنوع وقناة الدفع وبطاقتين متناسقتين.
  6. `quotations/CreateQuotationModal.tsx`: إنشاء عرض السعر بـ StandardDialog وبطاقتين رماديتين للعميل والأصناف والأسعار.
  7. `SalesWorkspace.tsx`: نافذة تفاصيل الفاتورة داخل مساحة العمل المعيارية بـ StandardDialog.
* **فحص الجودة والسلامة البرمجية:**
  - فحص `npx tsc --noEmit` للفرونت إند: **Code 0 (Zero Errors)**.

---


<!-- migrated:cap-155:end -->

<a id="cap-156"></a>
<!-- migrated:cap-156:start -->
## 131. موديول التصنيع والإنتاج ومراكز العمل وأوامر التفكيك (StandardDialog & CustomSelect 100%)
* **حالة الموديول العامة:** 🟢 مكتمل 100% (Enterprise Production Ready - 0 Native Alerts & 0 Traditional Selects & 0 Emojis)
* **المسار في الكود:** `frontend/src/features/manufacturing`
* **وصف الترقية والتطهير الشامل:**
  تمت مراجعة وترقية كافة النوافذ المنبثقة (Modals & Dialogs) في موديول التصنيع والإنتاج وأوامر التشغيل ومراكز العمل وأوامر التفكيك بالكامل لتتوافق بنسبة 100% مع معايير الدستور البصري والمعماري:
  1. **التحويل القياسي إلى `StandardDialog` و `StandardDialogFooter`:**
     - استبدال كافة استدعاءات `DialogShell` القديمة في مجلد التصنيع (0 DialogShell متبقية في مجلد التصنيع) بالهيكل القياسي الموحد `StandardDialog`.
     - اعتماد `StandardDialogFooter` مع دعم مؤشرات التحميل وأزرار الإلغاء والحفظ المتناسقة.
  2. **الهندسة البصرية بالبطاقات الرمادية المؤسسية (`#f8fafc`):**
     - تقسيم النوافذ إلى بطاقات رمادية منظمة بأيقونات SVG كحلية رسمية، وتنظيم بيانات الإنتاج ومراكز العمل واستهلاك الخامات بصرياً.
  3. **الاستبدال الحصري لـ `<select>` بمكون `CustomSelect` القياسي:**
     - ترقية القوائم المنسدلة (اختيار مركز العمل، شجرة المنتج BOM، الحالة التشغيلية للمركز) إلى المكون المركزي الموحد `CustomSelect`.
  4. **صفرية التنبيهات والإيموجيز:**
     - استبدال التنبيهات المباشرة بمنظومة الإشعارات الموحدة `toast` مع خلو تام من أي إيموجيز.
* **قائمة النوافذ والشاشات التي تم تطهيرها وترقيتها (3 نوافذ منبثقة):**
  1. `CompleteWorkOrderModal.tsx`: إنهاء أمر الإنتاج وتسليم المنتج التام (StandardDialog + بطاقة تنبيهية + CustomSelect لمراكز العمل + StandardDialogFooter).
  2. `UnbuildOrdersModal.tsx`: إنشاء أوامر تفكيك المنتجات واسترجاع الخامات (StandardDialog + CustomSelect لشجرة المنتج BOM + toast.error للإشعارات).
  3. `WorkCenterModal.tsx`: إضافة وتعديل مراكز العمل والطاقة الإنتاجية والتكلفة بالساعة (StandardDialog + بطاقتين رماديتين + CustomSelect للحالة التشغيلية).
* **فحص الجودة والسلامة البرمجية:**
  - فحص `npx tsc --noEmit` للفرونت إند: **Code 0 (Zero Errors)**.

---


<!-- migrated:cap-156:end -->

<a id="cap-193"></a>
<!-- migrated:cap-193:start -->
## 162. معيار أمان القوائم المنسدلة وعزل سهم الدروب داون (Strict Dropdown Chevron & Safe-Padding Standard)
* **حالة الوحدة العامة:** 🟢 مكتمل 100% (Production Standard).
* **المسارات والملفات المنفذة:**
  - `frontend/src/shared/ui/custom-select.tsx`:
    - ضبط مسافة الأمان العازلة للسهم في واجهات RTL إلى `padding-left: 36px` مع `padding-right: 12px` (و `30px` في حال وجود أيقونة).
    - إضافة حماية النص الطويل بالاختصار النقطي: `text-overflow: ellipsis; white-space: nowrap; overflow: hidden;`.
    - تثبيت موقع السهم عند `left: 8px` مع `zIndex: 2` لضمان وجود مسافة أمان لا تقل عن `10px` بين آخر حرف والسهم، ومنع تداخل النصوص والأسهم نهائياً عبر أكثر من 150 شاشة ومودال.
  - `frontend/src/styles/partials/combobox-system.css`:
    - تعميم معيار مسافة الأمان `padding-left: 36px !important;` على عناصر `select:not([multiple])` و `.custom-select-wrapper input` و `.custom-select-trigger` و `.enterprise-compact-modal .custom-select-trigger`.
  - `AGENTS.md` (بند 16) و `GEMINI.md` (بند 27):
    - توثيق المعيار كقاعدة معمارية دستورية ملزمة لحظر تداخل النصوص مع الأسهم وحظر عكس قيم الـ Padding في واجهات RTL.
* **فحص الجودة والسلامة البرمجية:**
  - فحص TypeScript: `npx tsc --noEmit` نظيف بنسبة 100% (Exit code 0).

---


<!-- migrated:cap-193:end -->

<a id="cap-194"></a>
<!-- migrated:cap-194:start -->
## 163. دستور النوافذ المنبثقة الذهبي الموحد (The 10/10 Golden Modal Standard)
* **حالة الوحدة العامة:** 🟢 مكتمل ومطبق 100% (Production Ready).
* **المسارات والملفات المنفذة:**
  - `frontend/src/styles/partials/global-dialog-shell.css`:
    - تعميم القواعد المركزية لـ `.enterprise-compact-modal` و `.dialog-shell.dialog-compact`:
      - التنفس البصري: `gap: 5px !important;` للـ field، وخط التسميات `0.78rem` (12.5px) بوزن `600` ولون `#475569`.
      - الارتفاع الموحد: `height: 35px !important;` للمدخلات والقوائم المنسدلة والكومبوبوكس مع حشو `0 12px`.
      - سعة الملاحظات: `textarea` بارتفاع أدنى `60px !important;` و `line-height: 1.5 !important;`.
      - الأقسام فائقة النعومة: خلفية `#fbfcfd` مع حد `#edf2f7` وحواف `10px`.
  - `frontend/src/features/crm/components/CrmDealCreateModal.tsx`:
    - النموذج المرجعي الحي المعتمد (10/10 Gold Standard).
  - `frontend/src/shared/components/StandardModalExample.tsx`:
    - النموذج المرجعي التوثيقي المحدث لكافة المطورين والوكلاء.
  - `AGENTS.md` (بند 17) و `GEMINI.md` (بند 28):
    - توثيق المعيار دستورياً.
* **فحص الجودة والسلامة البرمجية:**
  - فحص TypeScript: `npx tsc --noEmit` نظيف بنسبة 100% (Exit code 0).

---


<!-- migrated:cap-194:end -->

<a id="cap-243"></a>
<!-- migrated:cap-243:start -->
## 166. ترقية أداء الملاحة والتنقل اللحظي بين التابات ومساحات العمل (Instant Navigation & Keep-Alive Zero-Re-render Architecture - 8 October 2026)
- **الحالة:** مكتملة بنسبة 100% ومطبقة عبر كامل منظومة الشحن والمقاولات وشل النظام.
- **التفاصيل التشغيلية:**
  1. **معمارية تجميد التابات الخاملة (Keep-Alive Zero-Re-render Invariant):**
     - تم استحداث مكون `KeepAliveTabPane` المعتمد على المقارنة المخصصة بـ `React.memo`.
     - التابات الخاملة (`!prev.isActive && !next.isActive`) يتم تجميدها بالكامل في الذاكرة دون تنفيذ أي دورة إعادة رسم أو معالجة Virtual DOM عند تنقل المستخدم بين باقي التابات.
     - تم القضاء على استهلاك 200ms - 500ms من خيط المعالجة الرئيسي، وأصبح التنقل بين التابات لحظياً (0ms - 15ms).
  2. **التحميل الكسول الصارم للتابات (Strict Lazy Tab Mounting via `visitedTabs`):**
     - تم منع إنشاء مكونات التابات غير المزارة في الـ DOM؛ لا يتم استدعاء التاب أو إطلاق استعلاماته الشبكية إلا عند النقر عليه أو الاقتراب منه لأول مرة.
     - بمجرد زيارته، يُحفظ في الذاكرة بأسلوب Keep-Alive لمنع إعادة التحميل أو الهدم الفجائي.
  3. **نقطة نهاية العدادات المجمعة الخفيفة (Fast Aggregated Counts Endpoint):**
     - تم إنشاء مسار `/api/maritime-freight/counts` في الباك إند يقوم بحساب كافة أعداد واستفسارات وعروض وأوامر الشحن والحاويات والبيانات المرجعية في استعلامات SQL تجميعية فائقة السرعة تُنفذ في ~2ms.
     - تم استبدال سحب 7 جداول كاملة عبر الشبكة بطلب JSON واحد خفيف الحجم (~50 بايت)، مما حرر مسبح اتصالات المتصفح (Connection Pool) من طوابير الانتظار الشبكية.
  4. **التحميل المسبق عند تحويم المؤشر (Hover Pre-fetching):**
     - تم تزويد أزرار التابات وأشرطة مراحل العمل (`onMouseEnter` / `onFocus`) بدوال التحميل المسبق التلقائي، لتجهيز المكون في أجزاء من الثانية قبل اكتمال نقرة الفأرة.
     - تم إضافة مسارات الشحن والمقاولات (`maritime`, `maritime-freight`, `contracting`) إلى خوارزمية التحميل المسبق الخامل `route-prefetch.ts`.
- **الملفات المعدلة:**
  - `backend/src/modules/maritime-freight/maritime-freight.controller.ts`
  - `backend/src/modules/maritime-freight/maritime-freight.service.ts`
  - `frontend/src/features/maritime-freight/api/maritime-freight.api.ts`
  - `frontend/src/features/maritime-freight/context/MaritimeContext.tsx`
  - `frontend/src/features/maritime-freight/pages/MaritimeLayout.tsx`
  - `frontend/src/features/contracting/pages/ContractingLayout.tsx`
  - `frontend/src/features/contracting/components/ProjectLifecycleStepper.tsx`
  - `frontend/src/app/router/route-prefetch.ts`

---


<!-- migrated:cap-243:end -->

<a id="cap-290-1"></a>
<!-- migrated:cap-290-1:start -->
### 115. معيار مساحات العمل المجمعة وتبسيط القوائم (Unified Workspaces & Sidebar Decluttering Standard)
* **الحالة:** مكتمل بنسبة 100% ومعتمد في كافة شاشات وموديولات المنظومة.
* **الأثر والمبرر التشغيلي:**
  - استجابةً لمقترحات عملاء المنظومة، تم القضاء على تشتت الشاشات وتضخم القائمة الجانبية (Sidebar Clutter) عبر تبني فلسفة مساحات العمل الشاملة (All-in-One Workspaces) التي تتيح تنفيذ كافة الإجراءات من نفس السياق دون تنقل عشوائي.
* **الموديولات المحدثة والمنفذة:**
  1. **المخازن والأصناف (Inventory & Warehouses):**
     - إضافة أزرار الإجراءات الفورية من داخل شاشة تفاصيل المخزن (`WarehouseDetailsPage`): `[بدء جرد المخزن]` وتوليد جلسة جرد مسبقة التحديد، `[إذن صرف / تحويل]` بتعبئة المخزن المصدر تلقائياً عبر بارامترات الرابط، `[تكويد صنف جديد]`، و`[تعيين أصناف للمخزن]`.
     - توفير زر `[كارت وحركة الصنف]` داخل كل سطر صنف في تفاصيل المخزن وجدول الأصناف العام لفتح `ProductCardModal` مباشرة واستعراض الحركات والأرصدة دون مغادرة الشاشة.
  2. **الموارد البشرية (HR):**
     - دمج مخالصات نهاية الخدمة (`/hr/settlements`) في الشريط التبويبي الداخلي للموارد البشرية (`HrSectionNav`).
     - اختزال عناصر القائمة الجانبية لقسم HR إلى عنصر رئيسي موحد ونظيف `['hr']` يتضمن الوصول لكافة الأقسام والمخالصات والرواتب.
  3. **الخزينة والمالية المجمعة (Treasury & Cash Hub):**
     - إنشاء شريط التبويبات القياسي السريع `TreasuryNavTabs` الذي يربط 4 مسارات: الخزينة والنقدية (`/treasury`)، حافظة الشيكات (`/accounting/cheques`)، التسويات البنكية (`/accounting/bank-reconciliation`)، والمصروفات (`/expenses`).
     - تقليص عناصر مجموعة المحاسبة والمالية في القائمة الجانبية من أكثر من 9 بنود إلى 6 بنود أساسية خفيفة.
  4. **المشتريات والتوريد (Purchases Hub):**
     - إنشاء شريط التبويبات السريع الموحد `PurchasesNavTabs` الذي يربط: فواتير المشتريات (`/purchases`)، أوامر الشراء (`/purchases/orders`)، عروض الأسعار RFQ (`/purchases/rfqs`)، ومقترح إعادة الطلب الذكي (`/purchases/reorder`).
     - اختزال مجموعة المشتريات بالقائمة الجانبية عبر كافة البروفايلات إلى بندين محكمين: `['purchases', 'suppliers']`.
  5. **العملاء والـ CRM (Customers & CRM Integration):**
     - ربط شاشة سجل العملاء (`/customers`) بمسار الصفقات والمتابعات البيعية (`/crm`) والعكس بنقرة واحدة مباشرة من ترويسة الصفحة.
* **الملفات المنفذة والمعدلة:**
  - `frontend/src/features/inventory/pages/WarehouseDetailsPage.tsx`
  - `frontend/src/features/inventory/pages/WarehousesGridPage.tsx`
  - `frontend/src/features/inventory/components/InventoryWorkspace.tsx`
  - `frontend/src/features/inventory/components/issue-order/useNewIssueOrderController.ts`
  - `frontend/src/features/products/components/ProductsTableCard.tsx`
  - `frontend/src/features/hr/components/HrSectionNav.tsx`
  - `frontend/src/features/hr/pages/HrEndOfServicePage.tsx`
  - `frontend/src/features/hr/routes.tsx`
  - `frontend/src/features/treasury/components/TreasuryNavTabs.tsx`
  - `frontend/src/features/treasury/pages/TreasuryPage.tsx`
  - `frontend/src/features/treasury/pages/ExpensesPage.tsx`
  - `frontend/src/features/accounting/pages/PdcChequesPage.tsx`
  - `frontend/src/features/accounting/pages/BankReconciliationPage.tsx`
  - `frontend/src/features/accounting/pages/AccountingCostCentersPage.tsx`
  - `frontend/src/features/treasury/routes.tsx`
  - `frontend/src/features/purchases/components/PurchasesNavTabs.tsx`
  - `frontend/src/features/purchases/components/PurchasesWorkspace.tsx`
  - `frontend/src/features/purchases/pages/PurchaseOrdersPage.tsx`
  - `frontend/src/features/purchases/pages/PurchaseRfqsPage.tsx`
  - `frontend/src/features/purchases/pages/SmartReorderPage.tsx`
  - `frontend/src/features/purchases/routes.tsx`
  - `frontend/src/features/customers/pages/CustomersPage.tsx`
  - `frontend/src/features/crm/pages/CrmPipelinePage.tsx`
  - `frontend/src/shared/layout/app-shell.tsx`


<!-- migrated:cap-290-1:end -->

<a id="cap-290-3"></a>
<!-- migrated:cap-290-3:start -->
### 116. توحيد مساحات عمل المبيعات والتصنيع (Sales & Manufacturing Workspaces Consolidation)
* **الحالة:** مكتمل بنسبة 100%
* **الأثر والمبرر التشغيلي:**
  1. **المبيعات وعروض الأسعار (Sales & Quotations Interconnection):**
     - ربط شاشة فواتير المبيعات (`SalesWorkspaceHeader`) بزر مباشر لـ `[عروض الأسعار]` (`/quotations`).
     - ربط شاشة عروض الأسعار (`QuotationsPage`) بزر مباشر لـ `[سجل فواتير المبيعات]` (`/sales`).
     - تسهيل تنقل مسؤول المبيعات بنقرة واحدة بين إصدار الفواتير وعروض الأسعار والمرتجعات ونقاط البيع.
  2. **شريط تبويبات التصنيع الموحد (Manufacturing Nav Tabs):**
     - إنشاء المكون الموحد `ManufacturingNavTabs` وإدراجه في القالب المشترك لكافة صفحات التصنيع `ManufacturingLayout`.
     - ربط 5 شاشات تشغيلية في موديول التصنيع بشريط تبويبات علوي فوري: `[أوامر الإنتاج]`، `[قوائم المواد BOM]`، `[المكونات والخامات]`، `[مراكز العمل والماكينات]`، و`[إعدادات التصنيع]`.
* **الملفات المنفذة والمعدلة:**
  - `frontend/src/features/sales/components/SalesWorkspaceHeader.tsx`
  - `frontend/src/features/sales/pages/QuotationsPage.tsx`
  - `frontend/src/features/manufacturing/components/ManufacturingNavTabs.tsx`
  - `frontend/src/features/manufacturing/components/ManufacturingLayout.tsx`
  - `frontend/src/features/manufacturing/routes.tsx`

---


<!-- migrated:cap-290-3:end -->
