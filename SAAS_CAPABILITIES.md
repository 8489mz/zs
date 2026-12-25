# قدرات إدارة المنصة والاشتراكات

[فهرس النظام](SYSTEM_CAPABILITIES.md) · [الخريطة المعمارية](SYSTEM_BLUEPRINT.md) · [قواعد التوثيق](docs/capabilities/README.md)

## النطاق وملكية التوثيق

هذا هو ملف تفاصيل **إدارة المنصة والاشتراكات** المعتمد للتحديثات القادمة. مسارات الملكية: `backend/src/modules/public/`، `backend/src/modules/saas-admin/`، `backend/src/modules/tenant-subscription/`

**حالة الدليل:** أُعيد تنظيم الوثائق في 25 أكتوبر 2026؛ لم تُعد اختبارات التشغيل في عملية النقل. نسب الجاهزية والتواريخ داخل السجلات المنقولة ادعاءات تاريخية بنطاقها، وليست اعتماداً جديداً. تحقق من الكود والاختبار والـcommit قبل اعتماد أي حالة.

**مجالات مرتبطة:** [الهوية والأمان وعزل الشركات](PLATFORM_CAPABILITIES.md) · [الإعدادات والأنشطة والباقات](SETTINGS_CAPABILITIES.md)

## التحديثات الحالية

<a id="saas-seasonal-theme-remote-config-20261222"></a>
### التحكم المركزي بالثيمات الموسمية عبر الساس (22 ديسمبر 2026)
- **السلوك الحالي والحدود:** إضافة نقطة عامة مخزّنة في الكاش (`GET /api/public/seasonal-theme` ونسخة `/api/v1/...`) ونقطتي إدارة محميتين بـ `SuperAdminRoleGuard` (`GET/PUT /api/saas-admin/seasonal-theme`) لتفعيل وتوقيت الثيمات الموسمية الخمسة مع تهنئة اختيارية دون بناء إصدار جديد، مع عزل صارم متوافق مع `TenantGuard` بوضع `assert` (`settings.tenant_id = platformTenantId`).
- **التفاصيل الكاملة ومصادر التنفيذ والاختبارات:** [قدرات الواجهة والتنقل والتوطين — نظام الثيمات الموسمية الفاخرة وشاشة الفتح الموحدة](UI_CAPABILITIES.md#ui-seasonal-executive-themes-20261222).

<a id="saas-trial-accounting-foundation-seed"></a>
### تهيئة شجرة الحسابات تلقائياً عند إنشاء النسخ التجريبية (2 December 2026)
- **السلوك الحالي والحدود:** زرع شجرة الحسابات القياسية و`accounting_settings` تلقائياً داخل معاملة إنشاء النسخة التجريبية (`TrialTenantProvisioningService.createTrialTenant`) عبر المنفذ المشترك `TenantAccountingFoundationPort` دون انتظار فتح شاشة المحاسبة أولاً.
- **التفاصيل الكاملة ومصادر التنفيذ والاختبارات:** [قدرات الإعدادات والأنشطة والباقات — التهيئة التلقائية لشجرة الحسابات](SETTINGS_CAPABILITIES.md#settings-import-fresh-tenant-chart-seed).

عند تعديل قدرة، حدّث وصفها في مكانها أو أضف سجلاً بمعرّف ثابت: السلوك والحدود، مصادر الكود، الاختبارات ونتائجها الفعلية، تاريخ التحقق والـcommit. اربط المجالات المتأثرة دون نسخ تفاصيلها.

<a id="saas-tenant-delete-fk-indexes-and-order"></a>
### تحصين حذف النسخ الكبرى في الساس ضد Timeout المفاتيح الأجنبية (2026-11-29)
- **السلوك الحالي والحدود:** عند حذف نسخة كبيرة من لوحة إدارة النسخ (`POST /api/saas-admin/tenants/:id/delete`) كان PostgreSQL يتوقف بخطأ `57014 statement_timeout` بسبب مسح $O(N^2)$ على المفاتيح الأجنبية الذاتية غير المفهرسة في `journal_entries` (`reversal_of_entry_id`, `reversed_by_entry_id`) ومفاتيح `products` غير المفهرسة وترتيب الحذف غير الطوبولوجي. أُصلح بأربع طبقات متكاملة: (1) فهارس جزئية/محددة في هجرة `2040000000348_tenant_purge_fk_indexes.ts`، (2) ترتيب طوبولوجي للجداول (الأبناء قبل الآباء) عبر `orderTablesForTenantDelete` مع تفريغ الأعمدة الذاتية القابلة للـ `NULL` قبل حذف جدولها، (3) رفع `SET LOCAL statement_timeout = '180000'` داخل معاملة الحذف الموثّقة فقط دون المساس بمهلة الـ 15 ثانية للطلبات العادية، (4) مواءمة مهلة الواجهة `TENANT_LIFECYCLE_TIMEOUT_MS = 180_000` في `saas-admin.api.ts` (`deleteTenant` و`wipeTenantData` و`seedTenantDemo`) ومهلة Nginx (`proxy_read_timeout 180s` / `proxy_send_timeout 180s`) لمنع إجهاض المتصفح للطلب (`HTTP 499`) عند الثانية 30 أثناء التزام الخادم.
- **مصدر التنفيذ:** `backend/src/database/migrations/2040000000348_tenant_purge_fk_indexes.ts`، `backend/src/modules/saas-admin/saas-admin/tenant-delete-order.helper.ts`، `backend/src/modules/saas-admin/saas-admin/saas-admin-lifecycle.ts`، `frontend/src/features/saas-admin/api/saas-admin.api.ts`، `deploy/nginx/zsystemai-subdomains.conf`، `deploy/nginx/oracle-site.conf`.
- **التحقق:** `backend/test/critical/tenant-delete-fk-order-and-indexes.spec.ts` (نجح على PGlite) + `ci-full` Run `#46245849795` و`Deploy` Run `#46249027744` (`c296794c3`) + تحقق حيّ على إنتاج Oracle Cloud VPS بحذف النسخة الكبرى `hesham` (`14,870` قيد، `57,978` سطر قيد، `12,140` صنف) بالكامل في ~47 ثانية (`0` صفوف متبقية). الثابت: `INV-TENANT-DELETE-FK-INDEXES-AND-TOPOLOGICAL-ORDER`.

<a id="saas-plan-tiers-checkout-alignment"></a>
### مواءمة باقات النطاقات `BAND*_L*` وحوكمة تفعيل الموديولات من لوحة الساس (2026-11-17)
- **السلوك الحالي والحدود:** ربط `PricingCatalogService.levelIdForLegacyPlanCode` و`TenantSubscriptionService.getMySubscription` و`SaasAdminService` و`TenantSubscriptionPage` و`TenantWelcomeShareModal` و`CreateTrialTenantModal` بمحرك توحيد الباقات، بالإضافة إلى توسيع `UpdateTenantPlanModal` و`syncTenantModuleSettingsForPlan` لتغطية `vanSales` و`services` و`weightedBarcode` و`combo` و`crm`، مع إطفاء `vanSalesModuleEnabled = false` تلقائياً في الأنشطة غير المتخصصة وتنفيذ أي استثناءات `-excluded` فوراً وتمكين السوبر أدمن من تعديل الموديولات أثناء التصفح كمالك (`isPlatformImpersonation`).
- **المجال المالك للتفاصيل والاختبارات:** [قدرات الإعدادات والأنشطة والباقات — توحيد توافق الباقات وحصر إدارة الموديولات في الساس](SETTINGS_CAPABILITIES.md#settings-apps-store-plan-compatibility).
- **مصدر التنفيذ:** `backend/src/modules/saas-admin/saas-admin.service.ts`، `backend/src/core/auth/services/session.service.ts`، `backend/src/modules/tenant-subscription/pricing/pricing-catalog.service.ts`، `backend/src/modules/tenant-subscription/tenant-subscription.service.ts`، `frontend/src/features/saas-admin/components/UpdateTenantPlanModal.tsx`، `frontend/src/features/settings/api/tenant-subscription.api.ts`، `frontend/src/features/settings/pages/TenantSubscriptionPage.tsx`، `frontend/src/features/saas-admin/components/TenantWelcomeShareModal.tsx`، `frontend/src/features/saas-admin/components/CreateTrialTenantModal.tsx`.


<a id="saas-tenant-feature-overrides"></a>
### تجاوزات الميزات لكل منشأة من السوبر أدمن (2026-11-17)
- **السلوك الحالي والحدود:** يستطيع السوبر أدمن منح أو إخفاء أي ميزة لمنشأة معينة فوق إعدادات النمط الافتراضية (أول استخدام: نقطة البيع والدرج على `wholesale_van`)، عبر جدول `tenant_feature_overrides` (صف واحد لكل منشأة+ميزة، `granted` صحيح/خطأ، مع سبب ومدقق). المنح يفتح كل المستويات (حارس الصلاحيات `hasFeature`، `resolvePillarScopedFeatures`، إعدادات المنشأة، القائمة الجانبية، حارس المسارات `isRouteAllowedInVertical`)؛ الإخفاء يغلقها بإحكام حتى مع وجود الصلاحية. المنح يبقى بعد حفظ الإعدادات وتغيير النشاط ومزامنة الباقة؛ عند منح نقطة البيع يُكتب `posModuleEnabled=true` و`requireCashierShiftForSales=true`، ومبيعات نقطة البيع تخصم من مخزون فرع المستودع لا مخزون الفان، ونقد الدرج لا يختلط بنقد تسوية الرحلة. كل تغيير يُسجَّل بحدث تدقيق `SAAS_TENANT_FEATURE_OVERRIDE`. الإعدادات الافتراضية عند التهيئة لم تتغير.
- **مصدر التنفيذ:** `backend/src/database/migrations/2040000000336_tenant_feature_overrides.ts`، `backend/src/core/auth/services/plan-feature.service.ts`، `backend/src/core/tenant/industry-profiles.ts`، `backend/src/modules/settings/settings.service.ts`، `backend/src/modules/saas-admin/saas-admin.service.ts`، `backend/src/modules/sales/services/create-sale.service.ts`، `backend/src/modules/cash-drawer/cash-drawer.controller.ts`، `frontend/src/features/saas-admin/components/UpdateTenantPlanModal.tsx`.
- **الانحدار المكتوب:** `backend/test/critical/van-general-feature-overrides.spec.ts` (10 حالات، شُغِّل بـ `ts-node` العادي: نجاح، خروج 0) + `backend/test/critical/architecture-guard.spec.ts` (خروج 0). `INV-VAN-GENERAL-FEATURE-OVERRIDES`.

<a id="saas-sandbox-cloud-failclosed-p0a"></a>
### حصر محاكاة تجديد الاشتراك خارج Cloud SaaS — تدقيق مصدر الكود 25 أكتوبر 2026
- السلوك الحالي: إتمام دفع تجريبي يولّد اشتراكًا حقيقيًا، لذلك يُرفض في Cloud SaaS حتى لو غابت مفاتيح بوابات الدفع، ويُسمح به فقط في الوضع المحلي الصريح دون بوابة حقيقية. لا يتحول فشل XPay/Paymob/Stripe إلى نجاح افتراضي.
- الملفات المالكة: `tenant-subscription.controller.ts`، `gateways/payment-manager.service.ts`، `gateways/subscription-sandbox-policy.ts`، ملفات XPay/Paymob/Stripe.
- الانحدار المكتوب: `backend/test/critical/subscription-sandbox-boundary.spec.ts`. لا تعني هذه الحالة التحقق التنفيذي من بوابات الدفع الحقيقية، أو سلامة كل Webhook على الإنتاج.

**الدليل:** [محضر P0-A](docs/reviews/PLATFORM_CORE_SECURITY_P0A_20261025.md). أضيفت اختبارات انحدار فقط، **لم تُشغّل**؛ لا يوجد اعتماد تشغيل أو UAT لهذه التغييرات. لا يُستنتج إغلاق نطاق Platform Core بالكامل.

<a id="saas-paymob-query-hmac-p0a"></a>
### Paymob signed callback ingress — P0-A 2026-10-25
`tenant-subscription.controller.ts` forwards a Paymob callback's `?hmac=` value to the existing cryptographic verifier, without accepting unsigned payments. `p0a-cloud-header-paymob-webhook.spec.ts` was authored **but not executed**, and live payment settlement remains unverified. [Evidence](docs/reviews/PLATFORM_CORE_SECURITY_P0A_20261025.md).

## فهرس الأقسام المنقولة

- [15. إدارة المنصة والساس وتعدد المستأجرين (SaaS Admin & Multi-Tenancy)](#cap-041)
- [47. إدارة دورة حياة بيانات المشتركين وتصفير المنشآت من الساس (SaaS Tenant Demo Seeding & Factory Reset)](#cap-072)
- [157. منصة SaaS السحابية وحوكمة المشتركين وعزل المنصة المركزية وحراسة الباقات (Phase 11: Cloud SaaS Platform, Multi-Tenant Governance & Plan Enforcement)](#cap-189)
- [176. حوكمة حذف النسخ التجريبية والمستأجرين واستثناء التدقيق الجنائي أثناء التطهير الكامل (SaaS Tenant Purge Governance & Tamper Audit Exemption Invariant)](#cap-210)
- [205. دستور العزل التام لباقات وأسعار الاشتراكات السحابية حسب النشاط (Subscription Vertical Scope & Dynamic Catalog Resolution)](#cap-246)

## السجل المنقول من الفهرس المركزي

الأرقام القديمة محفوظة كمرجع تاريخي وقد تتكرر؛ المعرّفات `cap-*` فريدة وثابتة. التكرار السابق لا يعني وجود ميزتين.

<a id="cap-041"></a>
<!-- migrated:cap-041:start -->
## 15. إدارة المنصة والساس وتعدد المستأجرين (SaaS Admin & Multi-Tenancy)
* **حالة الوحدة العامة:** 🟢 مكتمل 100% · **مُدقَّق بالعمق (البند 3 — سبتمبر 2026):** قراءة كاملة سطراً بسطر لـ`saas-admin` و`tenant-subscription` و`activation`، أُصلحت خلالها **9 ثغرات** أبرزها تراكم فترات الاشتراك عند إعادة إرسال إشعار الدفع، وكلمة مرور لوحة المطوّرين المنشورة في الكود، واجتياز مسار في رفع ملفات التشخيص. التفاصيل في `ARCHITECTURE_INVARIANTS.md` §5-ب (المرحلة 14). **بنود مفتوحة مرتبطة:** O32 (تخفيض الباقة لا يُطفئ الموديولات)، O34 (انتحال الشخصية بلا أثر تدقيق مميَّز)، O37 (ترقية ذاتية عبر مسار المحاكاة)
* **مسارات الكود:** `backend/src/modules/saas-admin`, `backend/src/modules/tenant-subscription`, `frontend/src/features/saas-admin`
* **الجداول في قاعدة البيانات:** `tenants`, `tenant_subscriptions`, `subscription_plans`, `platform_users`

| الميزة التفصيلية | الحالة | نسبة الإنجاز | ملفات التنفيذ الأساسية | الشرح وملاحظات العمل |
| :--- | :---: | :---: | :--- | :--- |
| **عزل بيانات المستأجرين الصارم (Strict Tenant Isolation)** | 🟢 | 100% | `tenant-boundary.ts`, `Database.ts` | كل استعلام في النظام مقيد بالـ `tenant_id` لمنع أي تسريب بين العملاء نهائياً. |
| **هندسة الباقات الأربعة المعتمدة (4-Tier SaaS Matrix)** | 🟢 | 100% | `saas-admin.service.ts`, `plan-feature.service.ts`, `TenantSubscriptionPage.tsx`, `DeveloperActivationPanel.tsx`, `2040000000035_align_plans_matrix_and_modular_tiers.ts` | هيكل تسعير واشتراكات متدرج ومحكم بدقة: <br>1. **الأساسية (Basic):** 4 ميزات فقط (المبيعات ونقاط البيع POS، المنتجات والأصناف، ورديات العمل والكاشير، وصندوق الكاشير والخزينة والمصروفات). <br>2. **الاحترافية (Pro):** 7 ميزات (ما سبق في الأساسية + إدارة المشتريات والموردين، المخزون المتقدم والجرد، والتقارير المتقدمة وسجل النشاط). <br>3. **المتكاملة (Ultimate ERP):** 21 ميزة (ما سبق في الاحترافية + شجرة الحسابات، الأصول الثابتة، التقسيط، الفاتورة الإلكترونية، الإقرار الضريبي، الموارد البشرية، المناديب، نقاط الولاء، الصيانة وسيريال IMEI، الملابس، المطاعم، التصنيع، الاستيراد، والصيدليات - **بدون المتجر الإلكتروني**). <br>4. **التجارة الشاملة (Omnichannel Enterprise):** 22 ميزة بالكامل (كافة ميزات المتكاملة + المتجر الإلكتروني وطلبات الأونلاين وبوابات الدفع الإلكتروني Paymob/XPay/Stripe). |
| **إدارة الموديولات المفعلة ونظام القفل والترقية (Modular Toggles & Paywall)** | 🟢 | 100% | `ModulesSettingsTab.tsx`, `settings.schema.ts`, `feature-gate.tsx` | شاشة إدارة موديولات المنشأة؛ الميزات المشمولة في باقة العميل يملك حرية تفعيلها أو إيقافها، والميزات غير المشمولة تظهر مقفولة 🔒 مع بادج الباقة المطلوبة ونافذة منبثقة تفاعلية لطلب الترقية الفورية. |
| **التكيف الديناميكي للقائمة الجانبية (Dynamic Sidebar Filtering)** | 🟢 | 100% | `app-shell.tsx`, `access.ts` | تكييف القائمة الجانبية تلقائياً بحيث تختفي أي صفحة (مثل التقسيط، المتجر، الأصول الثابتة، الإقرار الضريبي، مناديب التوصيل، قسم الموبايل، الصيدلية، الاستيراد، التصنيع) فور تعطيلها في الإعدادات أو عدم شمولها في باقة العميل لمنع الازدحام، مع تحويل مسمى المالية إلى «الخزينة والمصروفات» تلقائياً في باقات التجزئة. |
| **الخطط والاشتراكات وفترات السماح (Subscriptions & Plans)** | 🟢 | 100% | `saas-admin.service.ts`, `SaasPlansPage.tsx` | باقات شهرية وسنوية، تجديد تلقائي، وإيقاف الصلاحيات بعد انتهاء فترة السماح. |
| **محاكاة منصة الساس وحوكمة المستأجرين الشاملة (SaaS Platform & Multi-Tenant Master Simulation Suite)** | 🟢 | 100% | `saas-platform-master-simulation.ts`, `saas-admin.service.ts`, `session.service.ts`, `audit.service.ts` | محاكاة واختبار E2E شامل تم تدقيقه واجتيازه بالكامل (13 مرحلة متعاقبة بنسبة نجاح 100% بدون أي محاكيات وهمية): (1) الحظر الثنائي لمسؤولي المنصة، (2) حماية المستأجر المركزي `zs` من التعطيل أو الحذف، (3) حظر الكلمات المحجوزة للـ Slug، (4) إنشاء النسخ التجريبية وتشفير Bcrypt للمالك، (5) تمديد فترة التجربة وسجلات التدقيق، (6) الإيقاف الإداري وتجميد الجلسات، (7) تفعيل الباقات المدفوعة، (8) تسجيل السداد وتجديد الاشتراك، (9) بروتوكول انتحال الشخصية الآمن وحوكمة O34 لتوثيق هوية المشغّل بدقة، (10) التبديل الديناميكي لميزات الباقة ومزامنة إعدادات الموديولات، (11) فك قفل المالك واستعادة كلمة المرور المشفرة، (12) إنهاء الاشتراكات، (13) الحذف الذري الشامل للنسخة وتطهير عزل البيانات 100%. |
| **النسخة المحمولة والمكتبية وأداة الطوارئ والصيانة (Windows Desktop & Portable with ZMT Emergency Tool)** | 🟢 | 100% | `portable/`, `scripts/zmt.cjs`, `scripts/zmt-core.cjs`, `scripts/zmt.ps1`, `zmt.bat` | تشغيل النظام كنسخة ديسكتوب وأوفلاين محمولة مع محرك بوستجرس محلي، وتضمين أداة ZMT للطوارئ بنقرة واحدة: (1) صيانة قاعدة البيانات لهذه النسخة فقط بعد التحقق من هوية العنقود وبيانات الاعتماد المحلية، مع تنظيف السجلات المؤقتة المنتهية وVACUUM ANALYZE وإعادة بناء الفهارس وفحص نتيجة كل خطوة، (2) استرجاع طارئ للإصدار السابق من نسخة `runtime/backups/pre-update-*` كاملة فقط، مع استعادة الكود وقاعدة البيانات معاً وحفظ لقطة للحالة الحالية قبل الاستبدال والتحقق من فتح قاعدة البيانات، (3) قفل إجباري لعمليات نسخة التثبيت نفسها عند التعليق مع إيقاف PostgreSQL بأمان والتحقق من الإغلاق وعرض إعادة التشغيل، (4) خروج؛ وEnter الافتراضي هو الخروج لا تنفيذ إجراء خطير. |

---


<!-- migrated:cap-041:end -->

<a id="cap-072"></a>
<!-- migrated:cap-072:start -->
## 47. إدارة دورة حياة بيانات المشتركين وتصفير المنشآت من الساس (SaaS Tenant Demo Seeding & Factory Reset)
* **حالة الوحدة:** 🟢 مكتمل 100% ومطابق لدستور النظام البصري (0 Emojis & Light Enterprise Theme & Strict Multi-Tenant Isolation).
* **روابط الوصول السريع:** `/saas-admin/tenants` (حصرياً لسوبر أدمن المنصة المركزية `isPlatformAdmin`).
* **مسارات الكود الأساسية:**
  * **الباك إند (Backend):** `backend/src/modules/saas-admin/saas-admin.controller.ts`, `backend/src/modules/saas-admin/saas-admin.service.ts`, `backend/src/modules/settings/services/settings-demo-data.service.ts`
  * **الفرونت إند (Frontend):** `frontend/src/features/saas-admin/api/saas-admin.api.ts`, `frontend/src/features/saas-admin/components/TenantActionHubModal.tsx`, `frontend/src/features/saas-admin/components/SeedTenantDemoModal.tsx`, `frontend/src/features/saas-admin/components/WipeTenantDataModal.tsx`, `frontend/src/features/saas-admin/pages/SaasTenantsPage.tsx`
* **الميزات والقدرات المفعلة:**
  1. **حقن باقات الأنشطة التجريبية للمشترك عن بُعد (Remote Tenant Demo Seeding):** تمكين السوبر أدمن من لوحة تحكم المشتركين المركزية من اختيار أي نشاط تجاري (سوبرماركت، ملابس وأزياء، كافيه ومطعم، إلكترونيات، صيدلية) وحقن بياناته مباشرة في حساب أي مشترك مع خيار الاستبدال التلقائي دون الحاجة لتسجيل الدخول بحساب العميل.
  2. **تصفير قاعدة بيانات المنشأة كلياً (Tenant Factory Reset to Zero):** تمكين السوبر أدمن بضغطة زر عندما يقرر العميل الاستقرار والبدء الفعلي للتشغيل من مسح وتصفير قاعدة بيانات المشترك بالكامل (كافة المنتجات، المخازن، الفواتير، المبيعات، المشتريات، الديون، القيود المحاسبية، الجلسات، والطلبات) لتعود منشأة جديدة تماماً برصيد صفري نظيف، ليدخل العميل بياناته الحقيقية.
  3. **الحفاظ الصارم على هوية المالك والاشتراك (Owner Identity & Subscription Preservation):** استثناء وحماية الحساب الإداري الأساسي لمالك المنشأة وفرعه الرئيسي واشتراكه السحابي تلقائياً من المسح أثناء التصفير، مع تطهير أي مستخدمين أو كاشيرات فرعية تم إنشاؤها عبر الباقات التجريبية.
  4. **الحماية المشددة وتأكيد كلمة مرور السوبر أدمن (Super Admin Password Verification):** اشتراط إدخال كلمة مرور السوبر أدمن الشخصية للتحقق الأمني قبل تنفيذ أي عملية تصفير لمنع أي خطأ بشري غير مقصود، مع أخذ نسخة احتياطية Snapshot فورية لقاعدة بيانات المنشأة قبل التصفير.
  5. **عزل صارم وحظر الوصول للمشتركين (Strict Multi-Tenant Isolation):** عزل تام لمسارات الـ API (`/api/saas-admin/tenants/:id/seed-demo` و `/api/saas-admin/tenants/:id/wipe-data`) بحراسة مزدوجة تشترط `SuperAdminRoleGuard` وهوية المنصة المركزية `isPlatformAdmin`، وحظر كامل لظهور أزرار التصفير أو معالجات المطورين لدى أي مشترك عادي.

---


<!-- migrated:cap-072:end -->

<a id="cap-189"></a>
<!-- migrated:cap-189:start -->
## 157. منصة SaaS السحابية وحوكمة المشتركين وعزل المنصة المركزية وحراسة الباقات (Phase 11: Cloud SaaS Platform, Multi-Tenant Governance & Plan Enforcement)
* **حالة الموديول العامة:** 🟢 مكتمل ومحكم 100% (Phase 11 Production-Ready & Invariant-Audited).
* **المعايير الهندسية والتشغيلية المعتمدة:** Rule 8 Strict Multi-Tenant Isolation / Double-Check Platform Isolation (`role === 'super_admin' && isPlatformTenant`) / Constitutional Invariant `PLATFORM_TENANT_ID` Immunity / Plan Quota Guards (Users & Branches) / Immediate Tenant Cache Invalidation / Unified Audit Event Codes (`AUDIT_EVENT_CODES.SAAS_*`) / 0 Emojis Policy.
* **المسارات في الكود:**
  - `backend/src/core/audit/audit.service.ts`:
    - إضافة 14 كود حدث ثابت لإدارة المشتركين السحابيين (`SAAS_TENANT_TRIAL_CREATED`, `SAAS_TENANT_ACTIVATED`, `SAAS_TENANT_SUSPENDED`, `SAAS_TENANT_EXPIRED`, `SAAS_TENANT_TRIAL_EXTENDED`, `SAAS_TENANT_DELETED`, `SAAS_TENANT_PLAN_UPDATED`, `SAAS_TENANT_SLUG_UPDATED`, `SAAS_TENANT_PASSWORD_RESET`, `SAAS_TENANT_OWNER_UNLOCKED`, `SAAS_SUBSCRIPTION_RENEWED`, `SAAS_PAYMENT_RECORDED`, `SAAS_IMPERSONATION_STARTED`, `SAAS_IMPERSONATION_ENDED`).
  - `backend/src/modules/saas-admin/saas-admin.service.ts`:
    1. استيراد واستخدام `AUDIT_EVENT_CODES` في كافة عمليات تسجيل التدقيق بدلاً من النصوص الوصفية العشوائية لتمكين الكشف الآلي من قراءتها.
    2. تحصين دالتي `updateTenantPlan` و `updateTenantSlug` بفرض فحص العزل المزدوج الصارم `this.assertPlatformAccess(auth)` لمنع أي مستخدم محلي برتبة `super_admin` من التلاعب بالباقات والمعرفات.
    3. فرض حماية دستورية لمنصة الإدارة المركزية `assertNotPlatformTenantTarget(id)` لمنع حذف أو تعطيل أو تعديل باقة منصة `zs`.
    4. تفعيل إبطال كاش المستأجر فورياً `this.authCache.invalidateTenant(id)` عند حذف المستأجر أو تعديل باقته أو معرّفه (Slug) لضمان عدم استمرار الجلسات المفتوحة.
  - `backend/src/modules/users/users.service.ts`:
    - حراسة حد المستخدمين الأقصى (`max_users`) بربطه مباشرة بجدول `saas_plans` من خلال اشتراك المستأجر النشط في `tenant_subscriptions`، وحظر إنشاء أي مستخدم يتجاوز السقف المحدد في الباقة.
  - `backend/src/modules/settings/settings.service.ts`:
    - تحصين دالة إنشاء الفروع `createBranch` بفرض فحص العزل المزدوج `isPlatformAdmin`، وربط سقف الفروع بالحد الأقصى الفعلي للباقة (`activeSub.max_branches` من `saas_plans`) ومنع التجاوز بصمت.
  - `backend/test/critical/phase11-saas-platform.spec.ts`:
    - إنشاء جناح اختبارات تدقيقي يغطي 6 سيناريوهات حتمية: العزل المزدوج وحظر السوبر أدمن المستأجر، حصانة منصة `zs` ضد الحذف والتعديل، تطهير والتحقق من معرفات المشتركين (slugs)، حراسة سقف المستخدمين والفروع للباقات، دورة حياة الاشتراكات وفترات السماح، وتكامل أكواد التدقيق SAAS_* والترقيم الموحد للسندات.
* **فحص الجودة والسلامة البرمجية:**
  - جناح الاختبارات الحاسم `npm run test:critical` (30 جناح اختبار): **اجتياز بنسبة 100% بنجاح تام (Exit code 0)**.
* **تدقيق مسار الاستدعاء الفعلي وإصلاحات الفوترة السحابية (تدقيق لاحق):**
  - `tenant-subscription.controller.ts`: مسار `POST /sandbox-checkout/complete` كان بلا مصادقة ويقبل `tenantId`/`planId`/`amount` من جسم الطلب مباشرة → ترقية باقة مجانية لأي مستأجر دون دفع فعلي. أُصلح بإضافة `SessionAuthGuard`، واشتقاق `tenantId` حصراً من الجلسة الموثّقة، وحارس `assertSandboxGatewayUsable()` يعطّل المحاكاة كلياً عند تفعيل أي مفتاح بوابة دفع حقيقي (XPay/Paymob/Stripe).
  - `xpay.gateway.ts` / `paymob.gateway.ts` / `stripe.gateway.ts` (`verifyAndParseWebhook`): كان التحقق التشفيري "فشلاً آمناً معكوساً" (`isValid = true` افتراضياً عند غياب سر التحقق من البيئة)؛ Stripe لم يكن يتحقق من التوقيع إطلاقاً. أُصلح بجعل الفشل آمناً (`isValid = false` افتراضياً)، وتحقق Stripe الحقيقي بصيغة `t=...,v1=...` على الجسم الخام (`req.rawBody`، مُلتقط الآن في `main.ts`) مع حماية ضد إعادة التشغيل (نافذة 300 ثانية)، ومقارنات `timingSafeEqual` في الجميع.
  - راجع `ARCHITECTURE_INVARIANTS.md` القسم 3 (F11, F12) والقسم 5-ب ("منصة SaaS والفوترة السحابية") والقسم 8 (O11, O12) للتفصيل الكامل وما تبقى مفتوحاً (جناح اختبار مخصص لم يُكتب بعد).


<!-- migrated:cap-189:end -->

<a id="cap-210"></a>
<!-- migrated:cap-210:start -->
## 176. حوكمة حذف النسخ التجريبية والمستأجرين واستثناء التدقيق الجنائي أثناء التطهير الكامل (SaaS Tenant Purge Governance & Tamper Audit Exemption Invariant)
* **حالة الوحدة / المعيار:** 🟢 مكتملة ومحمية بنسبة 100% (28 سبتمبر 2026).
* **المشكلة المعالجة:**
  - عند محاولة حذف نسخة تجريبية أو مستأجر من لوحة إدارة المشتركين (/saas-admin/tenants) عبر الـ SuperAdmin، كانت العملية تفشل بخطأ 500 (Internal Server Error) وتظهر رسالة "حدث خطأ داخلي في الخادم".
  - **السبب الجذري:** جدول سجلات التدقيق الجنائي الرقمي المانع للتلاعب (	amper_audit_logs) يحتوي على تريجر غير قابل للكسر (	rg_tamper_audit_immutable / n_tamper_audit_prevent_tamper) يرفع استثناءً غير مشروط (P0001: سجلات التدقيق الجنائي غير قابلة للتعديل أو الحذف نهائياً). عند حذف النسخة، يقوم محرك الحذف بتصفية كافة الجداول التي تحتوي على عمود 	enant_id، فكان يحاول الحذف من جدول 	amper_audit_logs فيصطدم بالتريجر وتنهار المعاملة المالية. بالإضافة إلى أن حذف الجداول المالية الأخرى (كالخزينة والحسابات والمبيعات) كان يُطلق تريجرات AFTER DELETE التي تحاول إدراج سجلات تدقيق جديدة للنسخة أثناء حذفها!
* **الحوكمة والمعالجة الهندسية المنفذة:**
  1. **هجرة قاعدة البيانات (2040000000161_allow_tenant_purge_in_tamper_audit.ts):**
     - تحديث دالة n_tamper_audit_prevent_tamper(): السماح بالحذف حصرياً وفقط إذا كانت الجلسة الحالية قد فعّلت راية التطهير المؤسسي على مستوى المعاملة (current_setting('app.allow_tenant_purge', true) = 'on'). وفيما عدا ذلك، يظل التريجر يمنع منعاً باتاً أي حذف أو تعديل لحماية النزاهة المالية والتدقيق الجنائي للشركات النشطة.
     - تحديث دالة n_tamper_evident_audit_trigger(): عند تفعيل راية التطهير pp.allow_tenant_purge = 'on'، يتجاوز التريجر تسجيل أي سجلات تدقيق جديدة فوراً عند حذف العمليات والقيود، مما يمنع توليد سجلات تدقيق لنسخة محذوفة.
  2. **محرك الخدمة السحابية (saas-admin.service.ts):**
     - تفعيل الراية محلياً داخل معاملة الحذف حصرياً: SET LOCAL app.allow_tenant_purge = 'on' لضمان اقتصارها على المعاملة المفتوحة لحذف المستأجر دون التأثير على بقية العمليات.
     - إضافة حماية دفاعية تمنع انهيار عملية الحذف في حال وجود أي نسخة قديمة من التريجر else if (table === 'tamper_audit_logs' && code === 'P0001').
     - عزل وتوثيق الحذف عبر سجلات تدقيق المنصة المركزية udit_logs برمز الحدث AUDIT_EVENT_CODES.SAAS_TENANT_DELETED.
* **الملفات المتصلة:**
  - ackend/src/database/migrations/2040000000161_allow_tenant_purge_in_tamper_audit.ts
  - ackend/src/modules/saas-admin/saas-admin.service.ts
  - ackend/test/critical/phase11-saas-platform.spec.ts
* **التحقق:**
  - تشغيل الهجرة بنجاح على قاعدة البيانات المحلية واختبار تفعيل وإلغاء تفعيل الراية (SET LOCAL app.allow_tenant_purge = 'on').
  - اختبار الوحدة الحرج: ackend/test/critical/phase11-saas-platform.spec.ts (7/7 اختبارات ناجحة).

---


<!-- migrated:cap-210:end -->

<a id="cap-246"></a>
<!-- migrated:cap-246:start -->
## 205. دستور العزل التام لباقات وأسعار الاشتراكات السحابية حسب النشاط (Subscription Vertical Scope & Dynamic Catalog Resolution)

- **الحالة:** مكتمل ومعتمد 100% (Completed & Verified).
- **نسبة الإنجاز:** 100%.
- **الوصف التشغيلي:**
  1. **التوافق التام بين نشاط المنشأة وكتالوج الأسعار (PRICE-S1 / PRICE-S3):**
     - القضاء التام على السقوط على أسعار محلات التجزئة العامة (`retail`) عند تشغيل المنظومة في قطاع الشحن واللوجستيات (`maritime`) أو المقاولات (`contracting`).
     - تحديث محرك حل التسعير `readPricingScope` في `tenant-subscription.service.ts` لفحص الأعلام التشغيلية المباشرة في جدول الإعدادات (`maritimeFreightModuleEnabled`, `contractingModuleEnabled`, إلخ) كأولوية قصوى حاكمة تعكس الواقع الفعلي للمنشأة، بدلاً من الاقتصار على قراءة حقل `businessIndustry` العام أو الاعتماد على القيمة الافتراضية لقاعدة البيانات `retail_general`.
  2. **دعم تلميح النطاق والربط اللحظي بين الواجهة والخادم:**
     - دعم تمرير تلميح النطاق `?vertical=` من واجهة المستخدم في مسار `GET /api/tenant-subscription/pricing`.
     - تحديث `resolveCurrentVertical` في الواجهة لتقديم فحص الأعلام التشغيلية المفعلة للموديولات المؤسسية الكبرى (`maritimeFreightModuleEnabled`, `contractingModuleEnabled`) قبل السقوط في القيمة الافتراضية `retail_general`.
     - تمرير إعدادات المنشأة الحية `settings` إلى مكون `CurrentSubscriptionHeroCard` لضمان مطابقة بطاقة الاشتراك وعرض «المكاتب والمقرات» في الشحن بدلاً من «الفروع».
  3. **عرض باقات الشحن واللوجستيات الحقيقية حصرياً:**
     - عند فتح صفحة الاشتراك في مود الشحن يتم عرض: **«نظام الشحن والتخليص والخدمات اللوجستية»** بمستوياته الثلاثة المعتمدة:
       - **مكتب (L1):** 45,000 ج.م/سنة (5 مستخدمين، 60 حاوية/شهر، أساس الشحن وأوامر التشغيل وبوالص B/L وغرامات الدموراج).
       - **شركة (L2):** 95,000 ج.م/سنة (12 مستخدم، حاويات غير محدودة، مصفوفة مقارنة الخطوط والترسية وتدقيق فواتير الناقل).
       - **مؤسسة (L3):** 180,000 ج.م/سنة (35 مستخدم، تعدد الشركات، الموارد البشرية، الفاتورة الإلكترونية والمحاسبة المالية).
     - منع ظهور أي ميزات كاشير، باركود، أو نقاط بيع في مود الشحن.
- **الملفات المعدلة:**
  - `backend/src/modules/tenant-subscription/tenant-subscription.service.ts`
  - `backend/src/modules/tenant-subscription/tenant-subscription.controller.ts`
  - `backend/src/modules/settings/settings.service.ts`
  - `backend/test/critical/subscription-read-only.spec.ts`
  - `frontend/src/shared/verticals/vertical-scope.ts`
  - `frontend/src/shared/verticals/vertical-scope.spec.ts`
  - `frontend/src/features/settings/api/tenant-subscription.api.ts`
  - `frontend/src/features/settings/pages/TenantSubscriptionPage.tsx`
  - `frontend/src/features/settings/pages/SettingsSectionContent.tsx`
  - `frontend/src/features/settings/components/subscription/CurrentSubscriptionHeroCard.tsx`
- **الاختبارات:** اجتياز 100% لكافة الاختبارات في `subscription-read-only.spec.ts` و `vertical-scope.spec.ts`.

---


<!-- migrated:cap-246:end -->

## Core Pack 4 Axis 3 — SaaS entitlement coverage (2026-12-19)

- Every controller class is classified in `backend/src/core/tenant/controller-feature-matrix.ts` (feature gate or core-base); plan features fail closed without a plan after migration `2040000000369_saas_entitlement_backfill` backfills live tenants and grandfather grants for newly gated codes only.
- Non-session surfaces (storefront, owner alerts, WhatsApp, portals) assert tenant operational status and feature entitlement in-service; desktop/platform exempt, van settlement never blocked.
- User/branch/location quotas run inside the caller transaction under a tenant-row lock, including user reactivation; grandfather inventory grants do not lift location/branch caps.
- Suspend/expire delete sessions and invalidate tenant caches; tenant deletion cleans manufacturing child rows and disk purchase attachments post-commit; trial SMTP-failure cleanup removes accounting foundation rows atomically.
- Transfer manifests cannot grant plan/extra features without explicit super-admin/activation opt-in.
- Evidence: `saas-entitlement-coverage.spec.ts`, `tenant-quota-concurrency.spec.ts`, `tenant-lifecycle-cleanup.spec.ts` (targeted run 2026-12-19, all passed; integrator owns commit/CI).

## Tenant action safety redesign (2026-12-21)

- Hub grouped: subscription/billing (merged renew/plan/payment, payments & receipts, trial extension only for trial tenants), account/support (details, reset password + WhatsApp beside it, suspend/reactivate with reason, unlock only when locked, export .zsbak), collapsed red danger zone (demo seed trial-empty only, import replacement, slug, factory reset, archive).
- Archive replaces immediate delete in UI and on the legacy delete route: super-admin password + exact slug, mandatory .zsbak snapshot first, tenant suspended, sessions killed, 30-day retention recorded in the existing settings table under the `tenantArchiveRetention` key (archivedAt/purgeAfter/backupFile; no migration — the last migration is 0372); purge engine refuses before retention expires. Limitation: final purge after retention is server/CLI only, no UI button by design.
- Backend locks: factory reset refused on active tenants + slug confirmation; demo seed trial-only and refused with real sales/journals; slug edit locked on active tenants; import over existing tenant writes mandatory pre-import snapshot; reset password forces change at first login.
- Implementation: `saas-admin-lifecycle.ts` (archive), `tenant-snapshot.helper.ts`, `saas-admin-transfer.ts` (export/import snapshot), `settings-demo-data-tenant.ts` (demo/factory locks), `saas-admin-plan-mutations.ts` (slug lock), routes `POST tenants/:id/archive`, `GET tenants/:id/export-package`.
- Evidence: `backend/test/critical/saas-tenant-action-safety.spec.ts` (wired in critical-specs.json + serial tail), backend tsc clean 2026-12-21; commit/CI recorded by integrator.

## Prompt 1 session/permission security (2026-12-22)

- Sessions list returns hashed public ids plus isCurrent, never the raw cookie-valued session id; revocation by public id only. Nonexistent tenant and unknown tenant status are refused at login/session resolution (desktop/platform exempt). must_change_password is enforced on all API paths except change-password, auth/me and logout, with no dismiss endpoint or skip button. MFA disable/recovery regeneration consume last_used_step; MFA and change-password paths are under auth-burst rate limiting. Empty required-permissions fails closed; admin/accounting super-admin bypass is platform-tenant only. User rank/peer guard covers role change, permission downgrade, disable and unlock (single and bulk sync); last active manager is protected; non-manager user list is picker-only; username/phone profile change needs the current password in one transaction. Idempotency review queue/status/payload are manager-or-owner only, fingerprint covers query and user, transient 5xx releases the reservation for retry.
- Evidence: `prompt1-sessions-idempotency.spec.ts`, `prompt1-users-auth-guards.spec.ts` (local targeted runs 2026-12-22 passed; commit/CI recorded by integrator).

## Remembered company pair on login (2026-12-23)

- The login screen's remembered company code and name are one pair written only through `frontend/src/lib/remembered-company.ts` (login, employee portal, mobile punch). Changing the code without its name clears the name; a `?c=` link code differing from the stored code clears the stored name before display; an explicit company code matching no tenant returns the specific `COMPANY_CODE_NOT_FOUND` Arabic error from `session.service.ts` instead of a generic credentials failure. Evidence: `frontend/src/lib/remembered-company.spec.ts`, `backend/test/critical/login-remembered-company-pair.spec.ts` (written 2026-12-23, CI is the judge; not run locally per owner order).

## Tenant creation error visible (2026-12-25)

- A refused trial-tenant creation shows the server reason in an alert inside the create modal (shared friendly API error mapper), cleared on retry/close; never a silent return to idle. Evidence: `CreateTrialTenantModal.spec.tsx` (RED no alert, GREEN after).

## Archived tenant picker + immediate permanent delete (2026-12-25)

- Archived tenants (suspended + retention record) never appear in the login tenant picker; if one live tenant remains the login proceeds into it directly. The SaaS list exposes `archived/archivedAt/purgeAfter`; an archived tenant's hub shows «حذف نهائي» instead of archive, opening a strong-confirmation modal (exact slug + typed «حذف نهائي» + super-admin password) that purges immediately through `POST /tenants/:id/purge`; the server re-checks all three and refuses non-archived tenants. Evidence: `saas-tenant-action-safety.spec.ts`, `prompt3-login-candidate-scope.spec.ts`, `TenantActionHubModal.spec.tsx`.
